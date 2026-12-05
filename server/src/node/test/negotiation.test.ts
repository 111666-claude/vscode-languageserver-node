/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import { Duplex } from 'stream';

import {
	createConnection, InitializeRequest, InitializeParams, InitializeResult, DidChangeConfigurationNotification,
	LspNegotiation, NegotiationRegistry, NegotiatedNotificationRouter, RouteKind,
	type Connection, type FeatureRoute
} from '../main';

class TestStream extends Duplex {
	_write(chunk: string, _encoding: string, done: () => void) {
		this.emit('data', chunk);
		done();
	}

	_read(_size: number) {
	}
}

function createPair(options?: unknown): { serverConnection: Connection; clientConnection: Connection } {
	const up = new TestStream();
	const down = new TestStream();
	const serverConnection = createConnection(up, down, options as any);
	const clientConnection = createConnection(down, up);
	serverConnection.listen();
	clientConnection.listen();
	return { serverConnection, clientConnection };
}

function tick(ms: number = 5): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeout: number = 1000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeout) {
			throw new Error('Timed out waiting for condition');
		}
		await tick(5);
	}
}

const upgradedRoute: FeatureRoute = {
	method: 'custom/serverNegotiated',
	name: 'Server negotiated custom notification',
	kind: RouteKind.Custom,
	minVersion: '3.19.0',
	requireClientCapabilities: ['experimental.serverUpgrade']
};

suite('Server negotiation integration', () => {

	test('the default server connection arms the LSP negotiation and commits it from initialize', async () => {
		const { serverConnection, clientConnection } = createPair();

		const gate = serverConnection.getNotificationGate() as LspNegotiation | undefined;
		assert.ok(gate instanceof LspNegotiation, 'the LSP negotiation gate is installed by default');

		let initializeHandlerRan = false;
		serverConnection.onInitialize((): InitializeResult => {
			initializeHandlerRan = true;
			return { capabilities: {} };
		});

		let configurationChanges = 0;
		serverConnection.onDidChangeConfiguration(() => {
			configurationChanges++;
		});

		const initParams: InitializeParams = {
			processId: null,
			rootUri: null,
			capabilities: { workspace: { configuration: true } },
			workspaceFolders: null
		};
		const result = await clientConnection.sendRequest(InitializeRequest.type, initParams);
		assert.ok(result && result.capabilities !== undefined);
		assert.strictEqual(initializeHandlerRan, true);

		const snapshot = gate!.currentSnapshot;
		assert.ok(snapshot !== undefined, 'initialize commits the negotiation snapshot');
		assert.strictEqual(snapshot!.version.raw, '3.18.0', 'a peer without the extension defaults to the baseline');
		assert.deepStrictEqual(snapshot!.clientCapabilities, initParams.capabilities);

		// A core LSP 3.x notification remains routable after the negotiation commit.
		await clientConnection.sendNotification(DidChangeConfigurationNotification.type, { settings: { x: 1 } });
		await waitUntil(() => configurationChanges === 1);

		serverConnection.dispose();
		clientConnection.dispose();
	});

	test('a caller supplied negotiation gate is respected and not replaced', async () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		const { serverConnection, clientConnection } = createPair({ negotiation: registry });

		assert.strictEqual(serverConnection.getNotificationGate(), registry, 'transport options gate flows through server createConnection');

		let delivered = 0;
		let blocked = 0;
		const serverBlocked: string[] = [];
		registry.onBlocked(() => { blocked++; });
		serverConnection.onNotificationBlocked((event) => serverBlocked.push(event.method));
		serverConnection.onNotification(upgradedRoute.method, () => { delivered++; });

		// Old combination: version below the route minimum and capability absent.
		registry.commit({ declaredVersion: '3.18.0', clientCapabilities: {} });
		await clientConnection.sendNotification(upgradedRoute.method, { n: 1 });
		await tick(20);
		assert.strictEqual(delivered, 0, 'unnegotiated path does not reach the handler');
		assert.strictEqual(blocked, 1, 'registry block remains diagnosable');
		assert.deepStrictEqual(serverBlocked, [upgradedRoute.method], 'server connection emits the blocked event');

		// Negotiated intersection: new version plus the required client capability.
		registry.commit({
			declaredVersion: '3.19.0',
			clientCapabilities: { experimental: { serverUpgrade: true } }
		});
		await clientConnection.sendNotification(upgradedRoute.method, { n: 2 });
		await waitUntil(() => delivered === 1);
		assert.strictEqual(blocked, 1);

		serverConnection.dispose();
		clientConnection.dispose();
	});

	test('the negotiated router provides explicit legacy degradation and idempotent reconnect migration', async () => {
		const { serverConnection, clientConnection } = createPair();
		const registry = new NegotiationRegistry();
		const router = new NegotiatedNotificationRouter(serverConnection, registry);

		const calls: string[] = [];
		router.register({
			key: 'server-migration',
			route: upgradedRoute,
			generation: 'session-1',
			handler: () => { calls.push('next'); },
			legacyHandler: () => { calls.push('legacy'); }
		});

		// Migration window: an old client is served by the retained legacy path.
		registry.commit({ declaredVersion: '3.18.0', clientCapabilities: {} });
		await clientConnection.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 1);
		assert.deepStrictEqual(calls, ['legacy']);

		// A new client in the same window uses the negotiated path.
		registry.commit({
			declaredVersion: '3.19.0',
			clientCapabilities: { experimental: { serverUpgrade: true } }
		});
		await clientConnection.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 2);
		assert.deepStrictEqual(calls, ['legacy', 'next']);

		// Reconnect migration rebinds the subscription once; no duplicate delivery.
		router.migrateGeneration('session-2');
		assert.strictEqual(router.subscriptionLedger.installCountOf('notification:server-migration'), 2);
		await clientConnection.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 3);
		assert.deepStrictEqual(calls, ['legacy', 'next', 'next']);

		router.dispose();
		serverConnection.dispose();
		clientConnection.dispose();
	});

	test('unknown protocol version enters explicit degradation through the default LSP gate', async () => {
		const { serverConnection, clientConnection } = createPair();
		const gate = serverConnection.getNotificationGate() as LspNegotiation;

		// The default catalog only governs version-gated core methods; drive the
		// internal session with an unknown version and inspect its resolution.
		const snapshot = gate.commitInitialize(
			{ capabilities: {}, protocolVersion: 'totally-unknown' } as unknown as InitializeParams,
			{ capabilities: {} }
		);
		assert.strictEqual(snapshot.degraded, true);
		assert.strictEqual(snapshot.versionStatus, 'unknown-degraded');

		// Core 3.0 methods still route on the degraded legacy generation.
		let initialized = 0;
		serverConnection.onNotification('initialized', () => { initialized++; });
		await clientConnection.sendNotification('initialized', {});
		await waitUntil(() => initialized === 1);

		serverConnection.dispose();
		clientConnection.dispose();
	});
});
