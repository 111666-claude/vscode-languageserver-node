/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import {
	parseProtocolVersion, compareProtocolVersions, satisfiesVersionRange, resolveProtocolVersion,
	getCapabilityPath, hasCapabilityPath, normalizeCapabilityRequirement, capabilityRequirementSatisfied,
	intersectCapabilityPaths, NegotiationRegistry, GateReason, RouteKind, SubscriptionLedger,
	MigrationCoordinator, MigrationState, MigrationOutcome, UnsafeMigrationError,
	type FeatureRoute, type MigrationPathController, type VersionedMigrationInput
} from '../negotiation';suite('Protocol version negotiation', () => {

	test('parses major.minor and major.minor.patch versions', () => {
		const v318 = parseProtocolVersion('3.18')!;
		assert.strictEqual(v318.major, 3);
		assert.strictEqual(v318.minor, 18);
		assert.strictEqual(v318.patch, 0);
		assert.strictEqual(parseProtocolVersion('v4.2.1')?.major, 4);
		assert.strictEqual(parseProtocolVersion('v4.2.1')?.patch, 1);
		assert.strictEqual(parseProtocolVersion('3.18.6')?.minor, 18);
		assert.strictEqual(parseProtocolVersion('3.18-rc.1')?.prerelease, 'rc.1');
	});

	test('rejects non version strings', () => {
		assert.strictEqual(parseProtocolVersion(undefined), undefined);
		assert.strictEqual(parseProtocolVersion(null), undefined);
		assert.strictEqual(parseProtocolVersion(''), undefined);
		assert.strictEqual(parseProtocolVersion('latest'), undefined);
		assert.strictEqual(parseProtocolVersion('3'), undefined);
		assert.strictEqual(parseProtocolVersion('3.18.0.1'), undefined);
	});

	test('compares versions numerically', () => {
		assert.ok(compareProtocolVersions('3.18.0', '3.17.9') > 0);
		assert.ok(compareProtocolVersions('3.19', '3.18.99') > 0);
		assert.ok(compareProtocolVersions('4.0.0', '3.99.99') > 0);
		assert.strictEqual(compareProtocolVersions('3.18', '3.18.0'), 0);
		assert.ok(compareProtocolVersions('3.18.0-rc', '3.18.0') < 0);
	});

	test('version ranges are inclusive bounds', () => {
		const range = { min: '3.6.0', max: '3.18.99' };
		assert.strictEqual(satisfiesVersionRange('3.6.0', range), true);
		assert.strictEqual(satisfiesVersionRange('3.18.6', range), true);
		assert.strictEqual(satisfiesVersionRange('3.5.9', range), false);
		assert.strictEqual(satisfiesVersionRange('3.19.0', range), false);
		assert.strictEqual(satisfiesVersionRange('garbage', range), false);
		assert.strictEqual(satisfiesVersionRange('3.18.6', undefined), true);
	});

	test('missing version defaults to the baseline without degradation', () => {
		const resolved = resolveProtocolVersion(undefined);
		assert.strictEqual(resolved.status, 'defaulted');
		assert.strictEqual(resolved.degraded, false);
		assert.strictEqual(resolved.effective.raw, '3.18.0');
	});

	test('unknown version explicitly degrades to the legacy fallback', () => {
		const resolved = resolveProtocolVersion('weird-version');
		assert.strictEqual(resolved.status, 'unknown-degraded');
		assert.strictEqual(resolved.degraded, true);
		assert.strictEqual(resolved.effective.raw, '3.0.0');
		assert.ok(resolved.reason !== undefined && resolved.reason.includes('Unknown protocol version'));
	});

	test('future version outside an explicit supported window degrades explicitly', () => {
		const strictPolicy = { baseline: '3.18.0', fallback: '3.0.0', supported: { min: '3.0.0', max: '3.18.99' } };
		const resolved = resolveProtocolVersion('4.0.0', strictPolicy);
		assert.strictEqual(resolved.status, 'unsupported-degraded');
		assert.strictEqual(resolved.degraded, true);
		assert.strictEqual(resolved.effective.major, 3);
		assert.strictEqual(resolved.effective.minor, 0);
	});

	test('known in-window version is negotiated as declared', () => {
		const resolved = resolveProtocolVersion('3.18.6');
		assert.strictEqual(resolved.status, 'negotiated');
		assert.strictEqual(resolved.degraded, false);
		assert.strictEqual(resolved.effective.raw, '3.18.6');
	});
});

suite('Capability intersection', () => {

	test('reads dotted paths and interprets presence', () => {
		const caps = { workspace: { workspaceFolders: {} }, textDocument: { synchronization: { dynamicRegistration: true } }, emptyObject: {} as Record<string, never>, flag: false, zero: 0, emptyArray: [] as unknown[] };
		assert.deepStrictEqual(getCapabilityPath(caps, 'workspace.workspaceFolders'), {});
		assert.strictEqual(getCapabilityPath(caps, 'workspace.missing'), undefined);
		assert.strictEqual(hasCapabilityPath(caps, 'workspace.workspaceFolders'), true, 'an empty capability object still declares support');
		assert.strictEqual(hasCapabilityPath(caps, 'textDocument.synchronization.dynamicRegistration'), true);
		assert.strictEqual(hasCapabilityPath(caps, 'emptyObject'), true);
		assert.strictEqual(hasCapabilityPath(caps, 'emptyArray'), false);
		assert.strictEqual(hasCapabilityPath(caps, 'flag'), false);
		assert.strictEqual(hasCapabilityPath(caps, 'zero'), false);
		assert.strictEqual(hasCapabilityPath(undefined, 'a.b'), false);
	});

	test('normalizes requirement shapes and evaluates all/any modes', () => {
		assert.deepStrictEqual(normalizeCapabilityRequirement('a.b'), { paths: ['a.b'], mode: 'all' });
		assert.deepStrictEqual(normalizeCapabilityRequirement(['a', 'b']), { paths: ['a', 'b'], mode: 'all' });
		assert.strictEqual(normalizeCapabilityRequirement(undefined), undefined);

		const caps = { a: { x: 1 }, b: true };
		assert.strictEqual(capabilityRequirementSatisfied(normalizeCapabilityRequirement(['a', 'b'])!, caps), true);
		assert.strictEqual(capabilityRequirementSatisfied(normalizeCapabilityRequirement(['a', 'missing'])!, caps), false);
		assert.strictEqual(
			capabilityRequirementSatisfied({ paths: ['missing', 'a'], mode: 'any' }, caps),
			true
		);
		assert.strictEqual(
			capabilityRequirementSatisfied({ paths: ['missing', 'also-missing'], mode: 'any' }, caps),
			false
		);
	});

	test('intersectCapabilityPaths returns paths supported on both sides', () => {
		const client = { workspace: { watchedFiles: {} } };
		const server = { workspace: { watchedFiles: { watchers: [] }, folders: {} } };
		assert.deepStrictEqual(intersectCapabilityPaths(client, server, ['workspace.watchedFiles', 'workspace.folders']), ['workspace.watchedFiles']);
	});
});

suite('NegotiationRegistry routing intersection', () => {

	const upgradedRoute: FeatureRoute = {
		method: 'custom/upgradedNotification',
		name: 'Upgraded custom notification',
		kind: RouteKind.Custom,
		minVersion: '3.19.0',
		requireClientCapabilities: ['experimental.upgraded']
	};

	test('ungoverned methods keep historical routing (including custom methods)', () => {
		const registry = new NegotiationRegistry();
		const decision = registry.evaluateMethod('custom/unknownThing');
		assert.strictEqual(decision.allow, true);
		assert.strictEqual(decision.reason, GateReason.Ungoverned);
	});

	test('routes are permissive before a snapshot is committed by default', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		const decision = registry.evaluateMethod(upgradedRoute.method);
		assert.strictEqual(decision.allow, true);
		assert.strictEqual(decision.reason, GateReason.AwaitingNegotiation);
	});

	test('strict pre-commit mode blocks routes without negotiation', () => {
		const registry = new NegotiationRegistry({ enforceBeforeCommit: true });
		registry.registerRoute(upgradedRoute);
		const decision = registry.evaluateMethod(upgradedRoute.method);
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.reason, GateReason.AwaitingNegotiation);
	});

	test('old protocol version is blocked by the version intersection', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		registry.commit({
			declaredVersion: '3.18.6',
			clientCapabilities: { experimental: { upgraded: true } }
		});
		const decision = registry.evaluateMethod(upgradedRoute.method);
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.outcome, 'blocked');
		assert.strictEqual(decision.reason, GateReason.VersionBelowMinimum);
	});

	test('unknown degraded version reports the degradation reason code', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		registry.commit({ declaredVersion: 'future-protocol-x', clientCapabilities: { experimental: { upgraded: true } } });
		const decision = registry.evaluateMethod(upgradedRoute.method);
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.reason, GateReason.UnknownVersionDegraded);
		assert.ok(decision.message?.includes('degrading'));
	});

	test('missing client capability blocks even with the right version', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute(upgradedRoute);
		registry.commit({ declaredVersion: '3.19.0', clientCapabilities: {} });
		const decision = registry.evaluateMethod(upgradedRoute.method);
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.reason, GateReason.ClientCapabilityMissing);
		assert.deepStrictEqual(decision.missingCapabilityPaths, ['experimental.upgraded']);
	});

	test('missing server capability blocks a server-gated route', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute({
			method: 'standard/gated',
			minVersion: '3.0.0',
			requireServerCapabilities: ['workspace.someFeature']
		});
		registry.commit({ declaredVersion: '3.18.0', clientCapabilities: {}, serverCapabilities: {} });
		const decision = registry.evaluateMethod('standard/gated');
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.reason, GateReason.ServerCapabilityMissing);
	});

	test('the full intersection (version + both capabilities) admits the route', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute({
			method: 'custom/fullyNegotiated',
			minVersion: '3.19.0',
			maxVersion: '3.19.9',
			requireClientCapabilities: ['experimental.upgraded'],
			requireServerCapabilities: ['experimental.upgradedServer']
		});
		registry.commit({
			declaredVersion: '3.19.2',
			clientCapabilities: { experimental: { upgraded: true } },
			serverCapabilities: { experimental: { upgradedServer: { supported: true } } }
		});
		const decision = registry.evaluateMethod('custom/fullyNegotiated');
		assert.strictEqual(decision.allow, true);
		assert.strictEqual(decision.reason, GateReason.Routed);
	});

	test('a version above the route maximum is blocked', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute({ method: 'custom/bounded', minVersion: '3.0.0', maxVersion: '3.18.99' });
		// An explicit non-degraded 4.0.0 snapshot exercises the max bound directly.
		registry.commitSnapshot({
			generation: undefined,
			version: parseProtocolVersion('4.0.0')!,
			versionStatus: 'negotiated',
			degraded: false,
			clientCapabilities: {},
			serverCapabilities: {},
			committedAt: Date.now()
		});
		const bounded = registry.evaluateMethod('custom/bounded');
		assert.strictEqual(bounded.allow, false);
		assert.strictEqual(bounded.reason, GateReason.VersionAboveMaximum);
	});

	test('a disabled route is blocked regardless of the snapshot', () => {
		const registry = new NegotiationRegistry();
		registry.registerRoute({ method: 'custom/off', enabled: false, minVersion: '3.0.0' });
		registry.commit({ declaredVersion: '3.18.0' });
		const decision = registry.evaluateMethod('custom/off');
		assert.strictEqual(decision.allow, false);
		assert.strictEqual(decision.reason, GateReason.Disabled);
	});

	test('blocked decisions are emitted as diagnosable records', () => {
		const registry = new NegotiationRegistry({ diagnosticsLimit: 10 });
		const blocked: string[] = [];
		registry.onBlocked((record) => blocked.push(record.method));
		registry.registerRoute(upgradedRoute);
		registry.commit({ declaredVersion: '3.18.0' });
		registry.evaluateMethod(upgradedRoute.method);
		registry.evaluateMethod(upgradedRoute.method);
		assert.deepStrictEqual(blocked, [upgradedRoute.method, upgradedRoute.method]);
		assert.strictEqual(registry.getBlockedRecords().length, 2);
		registry.clearDiagnostics();
		assert.strictEqual(registry.getBlockedRecords().length, 0);
	});

	test('route disposable removes the contract', () => {
		const registry = new NegotiationRegistry();
		const disposable = registry.registerRoute({ method: 'custom/temporary' });
		assert.ok(registry.hasRoute('custom/temporary'));
		disposable.dispose();
		assert.strictEqual(registry.hasRoute('custom/temporary'), false);
		assert.strictEqual(registry.evaluateMethod('custom/temporary').reason, GateReason.Ungoverned);
	});

	test('a missing concrete handler is reported as unhandled', () => {
		const registry = new NegotiationRegistry();
		const decision = registry.evaluateMethod('custom/x', { hasConcreteHandler: false, hasStarHandler: false });
		assert.strictEqual(decision.allow, true);
		assert.strictEqual(decision.outcome, 'unhandled');
		assert.strictEqual(decision.reason, GateReason.NoHandler);
	});
});

suite('SubscriptionLedger idempotent migration', () => {

	test('repeated subscription for the same generation installs once', () => {
		const ledger = new SubscriptionLedger();
		let installs = 0;
		let disposed = 0;
		const install = () => {
			installs++;
			return { dispose: () => { disposed++; } };
		};
		const h1 = ledger.subscribe('notification:custom/x', 1, install);
		const h2 = ledger.subscribe('notification:custom/x', 1, install);
		assert.strictEqual(installs, 1, 'install action runs exactly once');
		assert.strictEqual(ledger.size, 1);
		assert.strictEqual(h1.installCount, 1);
		assert.strictEqual(h2.installCount, 1);
		h1.dispose();
		assert.strictEqual(disposed, 0, 'shared binding stays alive while another handle references it');
		h2.dispose();
		assert.strictEqual(disposed, 1, 'binding disposed after the last handle');
		assert.strictEqual(ledger.isSubscribed('notification:custom/x'), false);
	});

	test('subscribing with a new generation rebinds exactly once', () => {
		const ledger = new SubscriptionLedger();
		const disposals: number[] = [];
		let installs = 0;
		const install = () => {
			installs++;
			const generationAtInstall = installs;
			return { dispose: () => { disposals.push(generationAtInstall); } };
		};
		const h = ledger.subscribe('notification:custom/x', 1, install);
		assert.strictEqual(installs, 1);
		ledger.subscribe('notification:custom/x', 2, install);
		assert.strictEqual(installs, 2, 'migration reinstalls once for the new generation');
		assert.deepStrictEqual(disposals, [1], 'previous binding was disposed');
		assert.strictEqual(ledger.generationOf('notification:custom/x'), 2);
		assert.strictEqual(h.installCount, 2);
		ledger.dispose();
		assert.deepStrictEqual(disposals, [1, 2], 'current binding disposed on ledger dispose');
	});

	test('migrateGeneration rebinds every subscription once', () => {
		const ledger = new SubscriptionLedger();
		let installsA = 0;
		let installsB = 0;
		ledger.subscribe('a', 1, () => { installsA++; return undefined; });
		ledger.subscribe('b', 1, () => { installsB++; return undefined; });
		ledger.migrateGeneration(2);
		ledger.migrateGeneration(2); // same generation is a no-op
		assert.strictEqual(installsA, 2);
		assert.strictEqual(installsB, 2);
		assert.deepStrictEqual([...ledger.keys].sort(), ['a', 'b']);
		ledger.dispose();
	});

	test('migration events are emitted for subscribe and rebind', () => {
		const ledger = new SubscriptionLedger();
		const events: string[] = [];
		ledger.onMigration((event) => events.push(`${event.type}:${event.key}:${event.generation}`));
		ledger.subscribe('k', 1, () => undefined);
		ledger.migrateGeneration(2);
		assert.ok(events.includes('subscribed:k:1'));
		assert.ok(events.includes('migrated:k:2'));
		ledger.dispose();
	});
});

suite('MigrationCoordinator staged commit and rollback', () => {

	interface TestState { readonly value: string }

	function createHarness(options?: {
		validate?: (payload: unknown, version: string | undefined) => { valid: boolean; issues: { message: string }[] };
		convert?: (payload: unknown, version: string | undefined) => TestState;
		nextAttach?: (state: TestState) => { dispose: () => void };
		legacyAttach?: () => { dispose: () => void };
	}) {
		const legacyAttaches: number[] = [];
		const legacyDisposals = { count: 0 };
		const nextAttaches: TestState[] = [];
		const nextDisposals = { count: 0 };
		const nextDetaches = { count: 0 };
		const legacyPath: MigrationPathController<void> = {
			id: 'legacy',
			attach: () => {
				legacyAttaches.push(1);
				if (options?.legacyAttach) {
					return options.legacyAttach();
				}
				return { dispose: () => { legacyDisposals.count++; } };
			},
			detach: () => { /* legacy stays */ }
		};
		const nextPath: MigrationPathController<TestState> = {
			id: 'next',
			attach: (state) => {
				nextAttaches.push(state);
				if (options?.nextAttach) {
					return options.nextAttach(state);
				}
				return { dispose: () => { nextDisposals.count++; } };
			},
			detach: () => { nextDetaches.count++; }
		};
		const coordinator = new MigrationCoordinator<TestState>({
			id: 'test-migration',
			supportedVersions: ['2.0.0'],
			defaultVersion: '1.0.0',
			validate: options?.validate ?? (() => ({ valid: true, issues: [] })),
			convert: options?.convert ?? ((payload) => ({ value: String(payload) })),
			legacyPath,
			nextPath
		});
		return {
			coordinator, legacyAttaches, legacyDisposals, nextAttaches, nextDisposals, nextDetaches
		};
	}

	test('legacy path is attached at construction and stays the default', () => {
		const h = createHarness();
		assert.strictEqual(h.legacyAttaches.length, 1);
		assert.strictEqual(h.coordinator.state, MigrationState.Idle);
		assert.strictEqual(h.coordinator.activePathId, 'legacy');
		h.coordinator.dispose();
		assert.strictEqual(h.legacyDisposals.count, 1);
	});

	test('unknown version enters explicit degradation without switching', async () => {
		const h = createHarness();
		const events: string[] = [];
		h.coordinator.onEvent((event) => events.push(event.type));
		const input: VersionedMigrationInput<string> = { version: '9.9.9', payload: 'new-data' };
		const result = await h.coordinator.stage(input);
		assert.strictEqual(result.outcome, MigrationOutcome.Degraded);
		assert.strictEqual(result.activePath, 'legacy');
		assert.strictEqual(h.coordinator.state, MigrationState.Degraded);
		assert.strictEqual(h.coordinator.activePathId, 'legacy');
		assert.strictEqual(h.nextAttaches.length, 0, 'next path never activated');
		assert.ok(events.includes('degraded'));
		h.coordinator.dispose();
	});

	test('validation failure is rejected and never stages', async () => {
		const h = createHarness({
			validate: () => ({ valid: false, issues: [{ path: 'name', message: 'name required' }] })
		});
		const result = await h.coordinator.stage({ version: '2.0.0', payload: {} });
		assert.strictEqual(result.outcome, MigrationOutcome.Invalid);
		assert.strictEqual(result.issues?.[0]?.message, 'name required');
		assert.strictEqual(h.coordinator.hasStagedCandidate, false);
		assert.strictEqual(h.nextAttaches.length, 0);
		h.coordinator.dispose();
	});

	test('unsafe conversion degrades explicitly to the legacy path', async () => {
		const h = createHarness({
			convert: () => { throw new UnsafeMigrationError('missing required mapping'); }
		});
		const result = await h.coordinator.stage({ version: '2.0.0', payload: { broken: true } });
		assert.strictEqual(result.outcome, MigrationOutcome.Degraded);
		assert.ok(result.reason?.includes('Safe conversion failed'));
		assert.strictEqual(h.coordinator.activePathId, 'legacy');
		h.coordinator.dispose();
	});

	test('valid staging does not switch the default path', async () => {
		const h = createHarness();
		const result = await h.coordinator.stage({ version: '2.0.0', payload: 'v2-data' });
		assert.strictEqual(result.outcome, MigrationOutcome.Staged);
		assert.strictEqual(result.staged?.value, 'v2-data');
		assert.strictEqual(h.coordinator.state, MigrationState.Staged);
		assert.strictEqual(h.coordinator.activePathId, 'legacy', 'default still on legacy before commit');
		assert.strictEqual(h.nextAttaches.length, 0);
		h.coordinator.dispose();
	});

	test('commit without staging is a no-op', () => {
		const h = createHarness();
		const result = h.coordinator.commit();
		assert.strictEqual(result.outcome, MigrationOutcome.Noop);
		assert.strictEqual(h.nextAttaches.length, 0);
		h.coordinator.dispose();
	});

	test('commit atomically switches the default to the next path', async () => {
		const h = createHarness();
		const events: string[] = [];
		h.coordinator.onEvent((event) => events.push(`${event.type}:${event.state}`));
		await h.coordinator.stage({ version: '2.0.0', payload: 'committed-data' });
		const commit = h.coordinator.commit();
		assert.strictEqual(commit.outcome, MigrationOutcome.Committed);
		assert.strictEqual(h.coordinator.activePathId, 'next');
		assert.strictEqual(h.coordinator.state, MigrationState.ActiveNext);
		assert.strictEqual(h.nextAttaches.length, 1);
		assert.deepStrictEqual(h.nextAttaches[0], { value: 'committed-data' });
		// The legacy path remains attached for coexistence.
		assert.strictEqual(h.legacyDisposals.count, 0);
		assert.ok(events.includes('committed:active-next'));
		h.coordinator.dispose();
		assert.strictEqual(h.nextDisposals.count, 1);
		assert.strictEqual(h.legacyDisposals.count, 1);
	});

	test('version classification supports old/new client coexistence', async () => {
		const h = createHarness();
		await h.coordinator.stage({ version: '2.0.0', payload: 'x' });
		h.coordinator.commit();
		assert.strictEqual(h.coordinator.selectPath('2.0.0'), 'next');
		assert.strictEqual(h.coordinator.selectPath('1.0.0'), 'legacy');
		assert.strictEqual(h.coordinator.selectPath('9.9.9'), 'legacy');
		assert.strictEqual(h.coordinator.selectPath(undefined), 'legacy');
		h.coordinator.dispose();
	});

	test('runtime rollback restores legacy behaviour without restart', async () => {
		const h = createHarness();
		await h.coordinator.stage({ version: '2.0.0', payload: 'x' });
		h.coordinator.commit();
		const rollback = h.coordinator.rollback('operator requested rollback');
		assert.strictEqual(rollback.outcome, MigrationOutcome.RolledBack);
		assert.strictEqual(h.coordinator.activePathId, 'legacy');
		assert.strictEqual(h.coordinator.state, MigrationState.RolledBack);
		assert.strictEqual(h.nextDisposals.count, 1, 'next binding released');
		assert.strictEqual(h.nextDetaches.count, 1);
		// Legacy binding was never disposed and keeps serving.
		assert.strictEqual(h.legacyDisposals.count, 0);
		assert.strictEqual(h.coordinator.selectPath('2.0.0'), 'legacy');
		// Rollback is idempotent.
		const again = h.coordinator.rollback();
		assert.strictEqual(again.outcome, MigrationOutcome.Noop);
		h.coordinator.dispose();
		assert.strictEqual(h.legacyDisposals.count, 1);
	});

	test('a failing next attach during commit degrades back to legacy', async () => {
		const h = createHarness({
			nextAttach: () => { throw new Error('new path failed to activate'); }
		});
		await h.coordinator.stage({ version: '2.0.0', payload: 'x' });
		const commit = h.coordinator.commit();
		assert.strictEqual(commit.outcome, MigrationOutcome.Degraded);
		assert.strictEqual(h.coordinator.activePathId, 'legacy');
		assert.strictEqual(h.coordinator.state, MigrationState.Degraded);
		// Legacy still usable.
		assert.strictEqual(h.legacyDisposals.count, 0);
		h.coordinator.dispose();
	});

	test('async validation and conversion are supported', async () => {
		const coordinator = new MigrationCoordinator<number>({
			id: 'async',
			supportedVersions: ['2.0.0'],
			validate: async () => ({ valid: true, issues: [] }),
			convert: async (payload) => Number(payload) + 1,
			legacyPath: { id: 'legacy', attach: () => undefined },
			nextPath: { id: 'next', attach: () => undefined }
		});
		const staged = await coordinator.stage({ version: '2.0.0', payload: 41 });
		assert.strictEqual(staged.staged, 42);
		assert.strictEqual(coordinator.commit().outcome, MigrationOutcome.Committed);
		coordinator.dispose();
	});
});
