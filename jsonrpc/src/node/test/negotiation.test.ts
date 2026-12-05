/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import { Duplex } from 'stream';

import {
	createMessageConnection, NegotiationRegistry, SubscriptionLedger, NegotiatedNotificationRouter,
	RouteKind, type MessageConnection, type NotificationBlockedEvent, type FeatureRoute
} from '../main';

class TestStream extends Duplex {
	_write(chunk: string, _encoding: string, done: () => void) {
		this.emit('data', chunk);
		done();
	}

	_read(_size: number) {
	}
}

interface Pair {
	server: MessageConnection;
	client: MessageConnection;
	up: TestStream;
	down: TestStream;
}

function createPair(serverOptions?: Parameters<typeof createMessageConnection>[3]): Pair {
	const up = new TestStream();
	const down = new TestStream();
	const server = createMessageConnection(up, down, undefined, serverOptions);
	const client = createMessageConnection(down, up);
	server.listen();
	client.listen();
	return { server, client, up, down };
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
	method: 'custom/negotiatedNotification',
	name: 'Upgraded notification',
	kind: RouteKind.Custom,
	minVersion: '3.19.0',
	requireClientCapabilities: ['experimental.upgraded']
};

suite('Negotiation gate on a live JSON-RPC connection', () => {

	test('a notification outside the negotiated intersection is blocked and diagnosable', async () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		const blockedEvents: NotificationBlockedEvent[] = [];
		const pair = createPair({ negotiation: registry });
		pair.server.onNotificationBlocked((event) => blockedEvents.push(event));

		let delivered = 0;
		pair.server.onNotification(upgradedRoute.method, () => {
			delivered++;
		});

		// Old generation: version 3.18 without the new capability.
		registry.commit({ declaredVersion: '3.18.6', clientCapabilities: {} });
		await pair.client.sendNotification(upgradedRoute.method, { hello: 'old' });
		await tick(20);
		assert.strictEqual(delivered, 0, 'handler must not run for an unnegotiated path');
		assert.strictEqual(blockedEvents.length, 1, 'connection emits a blocked diagnostic');
		assert.strictEqual(blockedEvents[0].decision.reason, 'version-below-minimum');
		assert.strictEqual(registry.getBlockedRecords().length, 1);

		// New generation: version and capability intersection satisfied.
		registry.commit({ declaredVersion: '3.19.2', clientCapabilities: { experimental: { upgraded: true } } });
		await pair.client.sendNotification(upgradedRoute.method, { hello: 'new' });
		await waitUntil(() => delivered === 1);
		assert.strictEqual(blockedEvents.length, 1, 'admitted notification is not reported as blocked');

		pair.server.dispose();
		pair.client.dispose();
	});

	test('an unknown degraded version blocks the new route with the degradation reason', async () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		const pair = createPair({ negotiation: registry });
		const reasons: string[] = [];
		pair.server.onNotificationBlocked((event) => reasons.push(event.decision.reason));
		let delivered = 0;
		pair.server.onNotification(upgradedRoute.method, () => { delivered++; });

		registry.commit({ declaredVersion: 'unknown-future', clientCapabilities: { experimental: { upgraded: true } } });
		await pair.client.sendNotification(upgradedRoute.method, {});
		await tick(20);
		assert.strictEqual(delivered, 0);
		assert.deepStrictEqual(reasons, ['unknown-version-degraded']);

		pair.server.dispose();
		pair.client.dispose();
	});

	test('ungoverned and ordinary custom notifications keep routing', async () => {
		const registry = new NegotiationRegistry();
		const pair = createPair({ negotiation: registry });
		let customCount = 0;
		let standardCount = 0;
		pair.server.onNotification('custom/plain', () => { customCount++; });
		pair.server.onNotification('workspace/didChangeConfiguration', () => { standardCount++; });

		// No snapshot committed yet and no routes registered: historical behaviour.
		await pair.client.sendNotification('custom/plain', { a: 1 });
		await pair.client.sendNotification('workspace/didChangeConfiguration', { settings: {} });
		await waitUntil(() => customCount === 1 && standardCount === 1);

		// Even with a committed strict snapshot, uncatalogued methods are untouched.
		registry.commit({ declaredVersion: '3.18.0', clientCapabilities: {} });
		await pair.client.sendNotification('custom/plain', { a: 2 });
		await waitUntil(() => customCount === 2);

		pair.server.dispose();
		pair.client.dispose();
	});

	test('the gate can be swapped at runtime without restarting the connection', async () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		const pair = createPair({ negotiation: registry });
		assert.strictEqual(pair.server.getNotificationGate(), registry);

		let delivered = 0;
		pair.server.onNotification(upgradedRoute.method, () => { delivered++; });
		registry.commit({ declaredVersion: '3.18.0' });
		await pair.client.sendNotification(upgradedRoute.method, {});
		await tick(20);
		assert.strictEqual(delivered, 0);

		// Runtime rollback of the gate to unrestricted routing.
		pair.server.setNotificationGate(undefined);
		assert.strictEqual(pair.server.getNotificationGate(), undefined);
		await pair.client.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => delivered === 1);

		// Re-installing a gate takes effect again.
		pair.server.setNotificationGate(registry);
		await pair.client.sendNotification(upgradedRoute.method, {});
		await tick(20);
		assert.strictEqual(delivered, 1, 'the reinstalled gate blocks again');

		pair.server.dispose();
		pair.client.dispose();
	});
});

suite('Subscription ledger across reconnect migration', () => {

	test('migrating a subscription rebinds the handler once and delivers exactly once', async () => {
		const pair = createPair();
		const ledger = new SubscriptionLedger();
		let installs = 0;
		let generation: string | number = 1;
		const received: number[] = [];
		let activeHandler: (params: any) => void = () => { received.push(1); };

		const install = () => {
			installs++;
			return pair.server.onNotification('custom/reconnectSubscription', (params) => activeHandler(params));
		};

		const handle = ledger.subscribe('notification:custom/reconnectSubscription', generation, install);
		await pair.client.sendNotification('custom/reconnectSubscription', { generation: 1 });
		await waitUntil(() => received.length === 1);
		assert.strictEqual(installs, 1);

		// Simulate a reconnect migration to generation 2 with a new handler.
		generation = 2;
		activeHandler = () => { received.push(2); };
		ledger.migrateGeneration(generation);
		assert.strictEqual(installs, 2, 'the subscription is reinstalled exactly once per migration');

		await pair.client.sendNotification('custom/reconnectSubscription', { generation: 2 });
		await waitUntil(() => received.length === 2);
		assert.deepStrictEqual(received, [1, 2], 'each notification reaches exactly one current handler');

		// A repeated migration to the same generation does not reinstall.
		ledger.migrateGeneration(2);
		assert.strictEqual(installs, 2);
		await pair.client.sendNotification('custom/reconnectSubscription', { generation: 2 });
		await waitUntil(() => received.length === 3);

		handle.dispose();
		ledger.dispose();
		pair.server.dispose();
		pair.client.dispose();
	});
});

suite('NegotiatedNotificationRouter dual-path degradation', () => {

	test('old/unknown negotiation routes to the legacy handler; new negotiation to the negotiated handler', async () => {
		const pair = createPair();
		const registry = new NegotiationRegistry();
		const router = new NegotiatedNotificationRouter(pair.server, registry);

		const calls: string[] = [];
		router.register({
			key: 'migration-feature',
			route: upgradedRoute,
			generation: 1,
			handler: () => { calls.push('next'); },
			legacyHandler: () => { calls.push('legacy'); }
		});

		// Old client/data generation: safe degradation to the retained legacy path.
		registry.commit({ declaredVersion: '3.18.0', clientCapabilities: {} });
		await pair.client.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 1);
		assert.deepStrictEqual(calls, ['legacy']);

		// New client generation with the full intersection: the new path.
		registry.commit({ declaredVersion: '3.19.0', clientCapabilities: { experimental: { upgraded: true } } });
		await pair.client.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 2);
		assert.deepStrictEqual(calls, ['legacy', 'next']);

		// Reconnect migration rebinds the logical subscription without duplicates.
		router.migrateGeneration(2);
		assert.strictEqual(router.subscriptionLedger.installCountOf('notification:migration-feature'), 2);
		registry.commit({ declaredVersion: '3.19.0', clientCapabilities: { experimental: { upgraded: true } } });
		await pair.client.sendNotification(upgradedRoute.method, {});
		await waitUntil(() => calls.length === 3);
		assert.deepStrictEqual(calls, ['legacy', 'next', 'next']);

		router.dispose();
		pair.server.dispose();
		pair.client.dispose();
	});
});
