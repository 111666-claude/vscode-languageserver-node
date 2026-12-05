/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import {
	LspNegotiation, createLspNegotiation, LSP_CORE_NOTIFICATION_ROUTES, LSP_CAPABILITY_GATED_ROUTES,
	LSP_PROTOCOL_BASELINE_VERSION, DEFAULT_LSP_VERSION_POLICY, declaredProtocolVersionFromInitialize,
	NegotiationRegistry, GateReason, RouteKind, type InitializeParams, type InitializeResult
} from '../main';

suite('LSP negotiation catalog and initialize snapshot', () => {

	test('the core catalog covers the standard 3.x notification surface', () => {
		const methods = LSP_CORE_NOTIFICATION_ROUTES.map((route) => route.method);
		for (const expected of [
			'initialized', 'exit', '$/progress', '$/setTrace',
			'textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose', 'textDocument/didSave',
			'workspace/didChangeConfiguration', 'workspace/didChangeWatchedFiles',
			'workspace/didChangeWorkspaceFolders', 'workspace/didCreateFiles', 'workspace/didDeleteFiles'
		]) {
			assert.ok(methods.includes(expected), `catalog contains ${expected}`);
		}
		// Every core route has a usable version gate and is a known kind.
		for (const route of LSP_CORE_NOTIFICATION_ROUTES) {
			assert.ok(route.minVersion !== undefined, `${route.method} declares a minimum version`);
			assert.ok(route.kind === RouteKind.Standard || route.kind === RouteKind.Internal);
		}
		assert.strictEqual(LSP_PROTOCOL_BASELINE_VERSION, '3.18.0');
		assert.strictEqual(DEFAULT_LSP_VERSION_POLICY.fallback, '3.0.0');
	});

	test('the strict catalog declares capability gates for conditional notifications', () => {
		const byMethod = new Map(LSP_CAPABILITY_GATED_ROUTES.map((route) => [route.method, route]));
		const folders = byMethod.get('workspace/didChangeWorkspaceFolders')!;
		assert.deepStrictEqual(folders.requireClientCapabilities, ['workspace.workspaceFolders']);
		const files = byMethod.get('workspace/didCreateFiles')!;
		assert.deepStrictEqual(files.requireClientCapabilities, ['workspace.fileOperations']);
	});

	test('declaredProtocolVersionFromInitialize reads the forward-compatible extension', () => {
		const params = { capabilities: {}, protocolVersion: '3.19.0' } as unknown as InitializeParams;
		assert.strictEqual(declaredProtocolVersionFromInitialize(params), '3.19.0');
		const result = { capabilities: {}, protocolVersion: '3.20.0' } as unknown as InitializeResult;
		assert.strictEqual(declaredProtocolVersionFromInitialize({ capabilities: {} } as InitializeParams, result), '3.20.0');
		assert.strictEqual(declaredProtocolVersionFromInitialize({ capabilities: {} } as InitializeParams), undefined);
		assert.strictEqual(declaredProtocolVersionFromInitialize(null, null), undefined);
	});

	test('default LSP negotiation defaults a missing version to the baseline', () => {
		const negotiation = createLspNegotiation();
		const snapshot = negotiation.commitInitialize({ capabilities: {} } as InitializeParams, { capabilities: {} } as InitializeResult);
		assert.strictEqual(snapshot.version.raw, LSP_PROTOCOL_BASELINE_VERSION);
		assert.strictEqual(snapshot.versionStatus, 'defaulted');
		assert.strictEqual(snapshot.degraded, false);
		assert.deepStrictEqual(snapshot.clientCapabilities, {});
		assert.deepStrictEqual(snapshot.serverCapabilities, {});
		assert.ok(negotiation instanceof LspNegotiation);
		assert.ok(negotiation instanceof NegotiationRegistry);
	});

	test('a version beyond the supported LSP window enters explicit legacy degradation', () => {
		const negotiation = new LspNegotiation();
		const snapshot = negotiation.commitInitialize(
			{ capabilities: {}, protocolVersion: '4.0.0' } as unknown as InitializeParams,
			{ capabilities: {} } as InitializeResult
		);
		assert.strictEqual(snapshot.versionStatus, 'unsupported-degraded');
		assert.strictEqual(snapshot.degraded, true);
		assert.strictEqual(snapshot.version.raw, '3.0.0');
	});

	test('core 3.x notifications route for a normal baseline initialize', () => {
		const negotiation = createLspNegotiation();
		negotiation.commitInitialize(
			{ capabilities: { workspace: {} } } as unknown as InitializeParams,
			{ capabilities: {} } as InitializeResult
		);
		const decision = negotiation.evaluateMethod('textDocument/didOpen');
		assert.strictEqual(decision.allow, true);
		assert.strictEqual(decision.reason, GateReason.Routed);
		const folders = negotiation.evaluateMethod('workspace/didChangeWorkspaceFolders');
		// 3.18 baseline satisfies the 3.6 minimum.
		assert.strictEqual(folders.allow, true);
	});

	test('strict capability gates block and admit based on the initialize capabilities', () => {
		const strict = new LspNegotiation({ capabilityGates: true });
		strict.commitInitialize(
			{ capabilities: {} } as unknown as InitializeParams,
			{ capabilities: {} } as InitializeResult
		);
		const blocked = strict.evaluateMethod('workspace/didChangeWorkspaceFolders');
		assert.strictEqual(blocked.allow, false);
		assert.strictEqual(blocked.reason, GateReason.ClientCapabilityMissing);
		assert.deepStrictEqual(blocked.missingCapabilityPaths, ['workspace.workspaceFolders']);

		const ready = new LspNegotiation({ capabilityGates: true });
		ready.commitInitialize(
			{ capabilities: { workspace: { workspaceFolders: { dynamicRegistration: true } } } } as unknown as InitializeParams,
			{ capabilities: {} } as InitializeResult
		);
		const admitted = ready.evaluateMethod('workspace/didChangeWorkspaceFolders');
		assert.strictEqual(admitted.allow, true);
	});

	test('custom routes supplied to the session participate in the same negotiation', () => {
		const negotiation = new LspNegotiation({
			routes: [{
				method: 'acme/refresh',
				kind: RouteKind.Custom,
				minVersion: '3.19.0',
				requireClientCapabilities: ['acme.refresh']
			}],
			versionPolicy: { baseline: '3.19.0', fallback: '3.0.0', supported: { min: '3.0.0' } }
		});
		negotiation.commitInitialize(
			{ capabilities: { acme: { refresh: true } }, protocolVersion: '3.19.0' } as unknown as InitializeParams,
			{ capabilities: {} } as InitializeResult
		);
		const decision = negotiation.evaluateMethod('acme/refresh');
		assert.strictEqual(decision.allow, true);
	});

	test('blocked LSP notifications are recorded for diagnosis', () => {
		const negotiation = new LspNegotiation({ capabilityGates: true });
		const blocked: string[] = [];
		negotiation.onBlocked((record) => blocked.push(record.method));
		negotiation.commitInitialize({ capabilities: {} } as InitializeParams, { capabilities: {} } as InitializeResult);
		negotiation.evaluateMethod('workspace/didCreateFiles');
		assert.deepStrictEqual(blocked, ['workspace/didCreateFiles']);
		assert.strictEqual(negotiation.getBlockedRecords().length, 1);
		negotiation.dispose();
	});
});
