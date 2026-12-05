/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { Emitter, type Event } from './events';
import { Disposable } from './disposable';
import type { NotificationMessage } from './messages';
import type { GenericNotificationHandler, Logger } from './connection';

/**
 * # Negotiated notification routing and migration
 *
 * A protocol upgrade only stays safe when three things are negotiated as a
 * single unit:
 *
 * 1. the protocol version both peers understand,
 * 2. the capabilities each side advertised, and
 * 3. the handler that is actually registered for a method.
 *
 * A notification is therefore routable only when its method has a registered
 * handler *and* the method's route contract (version window plus capability
 * requirements) is satisfied by the committed negotiation snapshot. Methods
 * that are not governed by a route keep the historical behaviour: a registered
 * handler receives them and an unregistered method reaches the connection's
 * `onUnhandledNotification` diagnostics. Custom notifications are always
 * handler-sufficient unless an explicit route gate is declared.
 *
 * The module is platform independent (it only uses the JSON-RPC event and
 * disposable primitives) and has no runtime dependency on Node.js or VS Code.
 */

/* --------------------------------------------------------------------------------------------
 * Protocol versions
 * ------------------------------------------------------------------------------------------ */

/**
 * A parsed semantic-ish protocol version. LSP versions are `major.minor`
 * (optionally with a patch), e.g. `3.18` or `3.18.6`.
 */
export interface ProtocolVersion {
	readonly raw: string;
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease?: string;
}

const VERSION_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+]([0-9A-Za-z.-]+))?$/;

/**
 * Parses a version string. Returns `undefined` for values that are not a
 * numeric `major.minor[.patch]` version (including `undefined`, `null` and
 * arbitrary labels).
 */
export function parseProtocolVersion(value: string | number | null | undefined): ProtocolVersion | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	const raw = String(value).trim();
	if (raw.length === 0) {
		return undefined;
	}
	const match = VERSION_RE.exec(raw);
	if (!match) {
		return undefined;
	}
	const prerelease = match[4] !== undefined ? match[4] : undefined;
	return {
		raw,
		major: Number.parseInt(match[1], 10),
		minor: Number.parseInt(match[2], 10),
		patch: match[3] !== undefined ? Number.parseInt(match[3], 10) : 0,
		prerelease
	};
}

/**
 * Compares two protocol versions. Returns a negative number when `a` is older
 * than `b`, zero when equal and a positive number when `a` is newer. Prerelease
 * labels are treated as older than the final release of the same numeric
 * version (a conservative ordering for protocol gates).
 */
export function compareProtocolVersions(a: ProtocolVersion | string, b: ProtocolVersion | string): number {
	const va = typeof a === 'string' ? parseProtocolVersion(a) : a;
	const vb = typeof b === 'string' ? parseProtocolVersion(b) : b;
	if (va === undefined || vb === undefined) {
		// Unparseable versions compare equal so callers fall back to explicit
		// degradation policy instead of guessing an ordering.
		return 0;
	}
	if (va.major !== vb.major) {
		return va.major - vb.major;
	}
	if (va.minor !== vb.minor) {
		return va.minor - vb.minor;
	}
	if (va.patch !== vb.patch) {
		return va.patch - vb.patch;
	}
	if (va.prerelease === undefined && vb.prerelease === undefined) {
		return 0;
	}
	if (va.prerelease === undefined) {
		return 1;
	}
	if (vb.prerelease === undefined) {
		return -1;
	}
	return va.prerelease < vb.prerelease ? -1 : va.prerelease > vb.prerelease ? 1 : 0;
}

/** Formats a parsed version back into its canonical `major.minor.patch` form. */
export function formatProtocolVersion(version: ProtocolVersion): string {
	let result = `${version.major}.${version.minor}`;
	if (version.patch !== 0 || version.raw.split('.').length >= 3) {
		result += `.${version.patch}`;
	}
	if (version.prerelease !== undefined) {
		result += `-${version.prerelease}`;
	}
	return result;
}

/** A closed-on-the-inside version window: `min <= version <= max`. */
export interface VersionRange {
	readonly min?: string;
	readonly max?: string;
}

/** Returns `true` when the version satisfies the optional bounds. Unparseable versions or bounds never satisfy a bound (fail closed). */
export function satisfiesVersionRange(version: ProtocolVersion | string | undefined, range: VersionRange | undefined): boolean {
	if (range === undefined) {
		return true;
	}
	const parsed = typeof version === 'string' ? parseProtocolVersion(version) : version;
	if (parsed === undefined) {
		return false;
	}
	if (range.min !== undefined) {
		const minimum = parseProtocolVersion(range.min);
		if (minimum === undefined || compareProtocolVersions(parsed, minimum) < 0) {
			return false;
		}
	}
	if (range.max !== undefined) {
		const maximum = parseProtocolVersion(range.max);
		if (maximum === undefined || compareProtocolVersions(parsed, maximum) > 0) {
			return false;
		}
	}
	return true;
}

/**
 * Policy used to resolve a peer-declared protocol version into the effective
 * version used for routing. The baseline is the protocol generation this
 * implementation speaks by default; the fallback is the conservative legacy
 * generation a peer is degraded to when its version is missing, unknown or
 * outside the supported window.
 */
export interface VersionNegotiationPolicy {
	/** Version assumed for a peer that omits a protocol version. */
	readonly baseline: string;
	/** Version used for explicit degradation of unknown/unsupported peers. */
	readonly fallback: string;
	/** Optional supported window; versions outside it degrade to `fallback`. */
	readonly supported?: VersionRange;
}

export type VersionResolutionStatus = 'negotiated' | 'defaulted' | 'unknown-degraded' | 'unsupported-degraded';

export interface ResolvedProtocolVersion {
	/** The raw declared version, if any. */
	readonly declared: string | undefined;
	/** The version actually used for route evaluation. */
	readonly effective: ProtocolVersion;
	/** How the effective version was chosen. */
	readonly status: VersionResolutionStatus;
	/** `true` when the peer was moved to the conservative legacy generation. */
	readonly degraded: boolean;
	/** Human readable explanation for diagnostics. */
	readonly reason?: string;
}

/**
 * Generic default policy for the transport-neutral engine: missing versions
 * default to the current baseline, unparseable versions degrade to the LSP
 * legacy baseline, and every parseable version at/above the legacy floor is
 * accepted as declared. Feature-specific version windows are expressed through
 * {@link FeatureRoute.minVersion}/{@link FeatureRoute.maxVersion}; products
 * with a fixed supported protocol window (such as the LSP layer) supply their
 * own `supported` range.
 */
const DEFAULT_VERSION_POLICY: VersionNegotiationPolicy = {
	baseline: '3.18.0',
	fallback: '3.0.0',
	supported: { min: '3.0.0' }
};

/**
 * Resolves a declared protocol version against a policy.
 *
 * - no declaration → the baseline generation (`defaulted`, not degraded);
 * - an unparseable or unknown version → explicit degradation to the fallback
 *   (`unknown-degraded`);
 * - a parseable version outside the supported window → degradation to the
 *   fallback (`unsupported-degraded`);
 * - otherwise the declared version is negotiated.
 */
export function resolveProtocolVersion(
	declared: string | number | null | undefined,
	policy: VersionNegotiationPolicy | undefined = DEFAULT_VERSION_POLICY
): ResolvedProtocolVersion {
	const effectivePolicy = policy ?? DEFAULT_VERSION_POLICY;
	const declaredRaw = declared === undefined || declared === null ? undefined : String(declared);
	if (declaredRaw === undefined || declaredRaw.trim().length === 0) {
		return {
			declared: undefined,
			effective: parseProtocolVersion(effectivePolicy.baseline)!,
			status: 'defaulted',
			degraded: false
		};
	}
	const parsed = parseProtocolVersion(declaredRaw);
	if (parsed === undefined) {
		return {
			declared: declaredRaw,
			effective: parseProtocolVersion(effectivePolicy.fallback)!,
			status: 'unknown-degraded',
			degraded: true,
			reason: `Unknown protocol version '${declaredRaw}' (could not parse major.minor); degrading to legacy ${effectivePolicy.fallback}.`
		};
	}
	if (effectivePolicy.supported !== undefined && !satisfiesVersionRange(parsed, effectivePolicy.supported)) {
		return {
			declared: declaredRaw,
			effective: parseProtocolVersion(effectivePolicy.fallback)!,
			status: 'unsupported-degraded',
			degraded: true,
			reason: `Protocol version '${declaredRaw}' is outside the supported window ` +
				`${effectivePolicy.supported.min ?? '*'}..${effectivePolicy.supported.max ?? '*'}; ` +
				`degrading to legacy ${effectivePolicy.fallback}.`
		};
	}
	return {
		declared: declaredRaw,
		effective: parsed,
		status: 'negotiated',
		degraded: false
	};
}

/* --------------------------------------------------------------------------------------------
 * Capability intersection
 * ------------------------------------------------------------------------------------------ */

/** A nested capability bag, e.g. `InitializeParams.capabilities`. */
export type CapabilityBag = Readonly<Record<string, unknown>>;

/**
 * Reads a dotted capability path (`workspace.didChangeWatchedFiles`) from a
 * capability bag. Returns `undefined` when any segment is missing.
 */
export function getCapabilityPath(capabilities: unknown, path: string): unknown {
	if (capabilities === undefined || capabilities === null || typeof capabilities !== 'object') {
		return undefined;
	}
	let current: unknown = capabilities;
	const segments = path.split('.');
	for (const segment of segments) {
		if (current === undefined || current === null || typeof current !== 'object') {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/**
 * Returns whether a capability path is present and supported. A boolean `true`
 * counts; `false`, `null` and `undefined` do not. Non-empty numbers/strings
 * count. Arrays count when non-empty. Any non-null capability object counts as
 * advertised — in LSP the mere presence of a capability object (even `{}`)
 * declares support, with detail fields being optional.
 */
export function hasCapabilityPath(capabilities: unknown, path: string): boolean {
	const value = getCapabilityPath(capabilities, path);
	if (value === undefined || value === null || value === false) {
		return false;
	}
	if (typeof value === 'number' || typeof value === 'string') {
		return value !== 0 && value !== '';
	}
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	if (typeof value === 'object') {
		return true;
	}
	return Boolean(value);
}

/** A capability requirement: one or more dotted paths with an `all`/`any` mode. */
export interface CapabilityRequirement {
	readonly paths: readonly string[];
	/** `all` (default) requires every path; `any` requires at least one. */
	readonly mode?: 'all' | 'any';
}

/** Convenience input accepted by route descriptors. */
export type RouteCapabilityRequirement = string | readonly string[] | CapabilityRequirement;

/** Normalizes the various capability requirement shapes. */
export function normalizeCapabilityRequirement(requirement: RouteCapabilityRequirement | undefined): CapabilityRequirement | undefined {
	if (requirement === undefined || requirement === null) {
		return undefined;
	}
	if (typeof requirement === 'string') {
		return { paths: [requirement], mode: 'all' };
	}
	if (Array.isArray(requirement)) {
		return { paths: requirement.slice(), mode: 'all' };
	}
	const structured = requirement as CapabilityRequirement;
	return { paths: structured.paths.slice(), mode: structured.mode ?? 'all' };
}

/** Evaluates a normalized requirement against one side's capability bag. */
export function capabilityRequirementSatisfied(
	requirement: CapabilityRequirement | undefined,
	capabilities: CapabilityBag | undefined
): boolean {
	if (requirement === undefined || requirement.paths.length === 0) {
		return true;
	}
	const results = requirement.paths.map((path) => hasCapabilityPath(capabilities, path));
	return requirement.mode === 'any' ? results.some(Boolean) : results.every(Boolean);
}

/** Returns the paths that are supported in both bags (diagnostic intersection helper). */
export function intersectCapabilityPaths(
	clientCapabilities: CapabilityBag | undefined,
	serverCapabilities: CapabilityBag | undefined,
	paths: readonly string[]
): string[] {
	return paths.filter((path) => hasCapabilityPath(clientCapabilities, path) && hasCapabilityPath(serverCapabilities, path));
}

/* --------------------------------------------------------------------------------------------
 * Route contracts and gate decisions
 * ------------------------------------------------------------------------------------------ */

/** Kind of a governed method. */
export enum RouteKind {
	/** A standard LSP 3.x method. */
	Standard = 'standard',
	/** A vendor/custom method (e.g. `acme/refresh`). */
	Custom = 'custom',
	/** Protocol/internal machinery (e.g. `$/progress`). */
	Internal = 'internal'
}

/** Machine readable reason for a gate outcome. */
export enum GateReason {
	/** The notification is admitted by the negotiation. */
	Routed = 'routed',
	/** The method has no route contract; historical routing applies. */
	Ungoverned = 'ungoverned',
	/** Negotiation has not been committed yet; compatibility permits dispatch. */
	AwaitingNegotiation = 'awaiting-negotiation',
	/** The route is explicitly disabled. */
	Disabled = 'disabled',
	/** Effective protocol version is below the route's minimum. */
	VersionBelowMinimum = 'version-below-minimum',
	/** Effective protocol version is above the route's maximum. */
	VersionAboveMaximum = 'version-above-maximum',
	/** A required client capability is absent. */
	ClientCapabilityMissing = 'client-capability-missing',
	/** A required server capability is absent. */
	ServerCapabilityMissing = 'server-capability-missing',
	/** The peer version was unknown and the snapshot degraded. */
	UnknownVersionDegraded = 'unknown-version-degraded',
	/** No handler is registered for the method. */
	NoHandler = 'no-handler'
}

/**
 * A route is the negotiated contract for one notification method. It binds the
 * method to the protocol generation and the capability intersection that must
 * exist before a registered handler may process the notification.
 */
export interface FeatureRoute {
	/** The JSON-RPC method name, e.g. `textDocument/didOpen`. */
	readonly method: string;
	/** Stable feature key used by subscription/migration ledgers; defaults to `method`. */
	readonly key?: string;
	/** Human readable feature name for diagnostics. */
	readonly name?: string;
	/** Whether this is a standard, custom or internal method. */
	readonly kind?: RouteKind;
	/** Minimum protocol version (inclusive), e.g. `3.19.0`. */
	readonly minVersion?: string;
	/** Maximum protocol version (inclusive). */
	readonly maxVersion?: string;
	/** Capability paths required on the client side (InitializeParams.capabilities). */
	readonly requireClientCapabilities?: RouteCapabilityRequirement;
	/** Capability paths required on the server side (InitializeResult.capabilities). */
	readonly requireServerCapabilities?: RouteCapabilityRequirement;
	/**
	 * When `true`, a registered handler alone is sufficient and the route is
	 * admitted even without version/capability gates. Custom and internal routes
	 * default to `true`; standard routes default to `false` so their declared
	 * gates are enforced.
	 */
	readonly handlerSufficient?: boolean;
	/** Set to `false` to withdraw a route without unregistering its handlers. */
	readonly enabled?: boolean;
}

/** Snapshot of the committed negotiation used for routing decisions. */
export interface NegotiationSnapshot {
	/** Opaque session/generation identifier (connection or migration generation). */
	readonly generation?: string | number;
	/** The version string declared by the peer, if any. */
	readonly declaredVersion?: string;
	/** The effective protocol version after policy resolution. */
	readonly version: ProtocolVersion;
	/** Version resolution status. */
	readonly versionStatus: VersionResolutionStatus;
	/** Whether the peer was explicitly degraded to the legacy generation. */
	readonly degraded: boolean;
	/** Degradation explanation, when degraded. */
	readonly degradationReason?: string;
	/** Advertised client capabilities. */
	readonly clientCapabilities: CapabilityBag;
	/** Advertised server capabilities. */
	readonly serverCapabilities: CapabilityBag;
	/** Epoch milliseconds when the snapshot was committed. */
	readonly committedAt: number;
}

/** Input for building and committing a snapshot. */
export interface NegotiationSnapshotInput {
	readonly declaredVersion?: string | number | null;
	readonly clientCapabilities?: CapabilityBag;
	readonly serverCapabilities?: CapabilityBag;
	readonly generation?: string | number;
	readonly policy?: VersionNegotiationPolicy;
}

/** Context supplied to a gate evaluation by the connection dispatcher. */
export interface NotificationGateContext {
	/** Whether a concrete (method specific) handler is registered. */
	readonly hasConcreteHandler: boolean;
	/** Whether a star (catch-all) handler is registered. */
	readonly hasStarHandler: boolean;
}

export type GateOutcome = 'routed' | 'blocked' | 'unhandled';

/** The result of evaluating one notification against the negotiation. */
export interface NotificationGateDecision {
	/** `true` when the registered handler may run. */
	readonly allow: boolean;
	/** Coarse routing outcome. */
	readonly outcome: GateOutcome;
	/** Machine readable reason code. */
	readonly reason: GateReason;
	/** The evaluated method. */
	readonly method: string;
	/** The governing route, if one is registered. */
	readonly route?: FeatureRoute;
	/** Capability paths that failed the requirement, for diagnostics. */
	readonly missingCapabilityPaths?: readonly string[];
	/** The snapshot used for the decision. */
	readonly snapshot?: NegotiationSnapshot;
	/** Human readable diagnostic message. */
	readonly message?: string;
}

/**
 * Structural gate interface consumed by `createMessageConnection`. Implement
 * this to plug a custom negotiation policy into the transport dispatch.
 */
export interface NotificationNegotiationGate {
	evaluate(message: NotificationMessage, context: NotificationGateContext): NotificationGateDecision;
}

/** A blocked-notification diagnostic record. */
export interface NotificationBlockedRecord {
	readonly method: string;
	readonly message: NotificationMessage;
	readonly decision: NotificationGateDecision;
	readonly at: number;
}

/** Event payload emitted by a message connection when a gate blocks dispatch. */
export type NotificationBlockedEvent = NotificationBlockedRecord;

/* --------------------------------------------------------------------------------------------
 * Negotiation registry — the single negotiation authority
 * ------------------------------------------------------------------------------------------ */

export interface NegotiationRegistryOptions {
	/** Version policy used by {@link NegotiationRegistry.commit} when resolving versions. */
	readonly versionPolicy?: VersionNegotiationPolicy;
	/**
	 * When `true` (default `false`), routes are enforced before any snapshot
	 * is committed. The default keeps historical behaviour for connections that
	 * attach a gate but have not completed initialize yet.
	 */
	readonly enforceBeforeCommit?: boolean;
	/** Maximum number of blocked records retained for diagnostics (default 200). */
	readonly diagnosticsLimit?: number;
	/** Optional logger receiving blocked-route diagnostics. */
	readonly logger?: Logger;
}

function decision(
	method: string,
	allow: boolean,
	outcome: GateOutcome,
	reason: GateReason,
	extra: Partial<NotificationGateDecision> = {}
): NotificationGateDecision {
	return { allow, outcome, reason, method, ...extra };
}

/**
 * Holds the route contracts and the committed negotiation snapshot and
 * evaluates notifications against their intersection. It implements
 * {@link NotificationNegotiationGate} so it can be attached directly to a
 * `MessageConnection` via `ConnectionOptions.negotiation` or
 * `MessageConnection.setNotificationGate`.
 */
export class NegotiationRegistry implements NotificationNegotiationGate {
	private readonly routes = new Map<string, FeatureRoute>();
	private snapshot: NegotiationSnapshot | undefined;
	private readonly blockedEmitter = new Emitter<NotificationBlockedRecord>();
	private readonly records: NotificationBlockedRecord[] = [];
	private readonly options: Required<Omit<NegotiationRegistryOptions, 'logger'>> & { logger?: Logger };

	/** Fired whenever a governed notification is blocked by the negotiation. */
	public readonly onBlocked: Event<NotificationBlockedRecord> = this.blockedEmitter.event;

	public constructor(options: NegotiationRegistryOptions = {}) {
		this.options = {
			versionPolicy: options.versionPolicy ?? DEFAULT_VERSION_POLICY,
			enforceBeforeCommit: options.enforceBeforeCommit ?? false,
			diagnosticsLimit: options.diagnosticsLimit ?? 200,
			logger: options.logger
		};
	}

	/** Registers (or replaces) the route contract for a method. Returns a disposable removing it. */
	public registerRoute(route: FeatureRoute): Disposable {
		this.routes.set(route.method, route);
		return Disposable.create(() => {
			// Only delete when the current route is still this registration.
			if (this.routes.get(route.method) === route) {
				this.routes.delete(route.method);
			}
		});
	}

	/** Registers several routes and returns a disposable removing all of them. */
	public registerRoutes(routes: Iterable<FeatureRoute>): Disposable {
		const disposables: Disposable[] = [];
		for (const route of routes) {
			disposables.push(this.registerRoute(route));
		}
		return Disposable.create(() => {
			for (const disposable of disposables.reverse()) {
				disposable.dispose();
			}
		});
	}

	/** Returns the route for a method, if governed. */
	public getRoute(method: string): FeatureRoute | undefined {
		return this.routes.get(method);
	}

	public hasRoute(method: string): boolean {
		return this.routes.has(method);
	}

	/** All currently registered routes. */
	public get registeredRoutes(): readonly FeatureRoute[] {
		return Array.from(this.routes.values());
	}

	/** The committed snapshot, or `undefined` before the negotiation is committed. */
	public get currentSnapshot(): NegotiationSnapshot | undefined {
		return this.snapshot;
	}

	/** Builds a snapshot from initialize data using the configured version policy. */
	public resolveSnapshot(input: NegotiationSnapshotInput): NegotiationSnapshot {
		const resolution = resolveProtocolVersion(input.declaredVersion, input.policy ?? this.options.versionPolicy);
		return {
			generation: input.generation,
			declaredVersion: resolution.declared,
			version: resolution.effective,
			versionStatus: resolution.status,
			degraded: resolution.degraded,
			degradationReason: resolution.reason,
			clientCapabilities: input.clientCapabilities ?? {},
			serverCapabilities: input.serverCapabilities ?? {},
			committedAt: Date.now()
		};
	}

	/** Commits an already built snapshot as the active negotiation. */
	public commitSnapshot(snapshot: NegotiationSnapshot): void {
		this.snapshot = snapshot;
	}

	/** Resolves and commits a snapshot in one step; returns the committed snapshot. */
	public commit(input: NegotiationSnapshotInput): NegotiationSnapshot {
		const snapshot = this.resolveSnapshot(input);
		this.commitSnapshot(snapshot);
		return snapshot;
	}

	/** Clears the committed negotiation (e.g. when a connection is torn down). */
	public resetSnapshot(): void {
		this.snapshot = undefined;
	}

	/** Recent blocked records, oldest first (bounded by `diagnosticsLimit`). */
	public getBlockedRecords(): readonly NotificationBlockedRecord[] {
		return this.records.slice();
	}

	/** Clears retained diagnostic records. */
	public clearDiagnostics(): void {
		this.records.length = 0;
	}

	/** Evaluates a parsed notification message. */
	public evaluate(message: NotificationMessage, context: NotificationGateContext = { hasConcreteHandler: true, hasStarHandler: false }): NotificationGateDecision {
		return this.evaluateMethod(message.method, context, message);
	}

	/** Evaluates a method without a full message (unit tests and routers). */
	public evaluateMethod(
		method: string,
		context: NotificationGateContext = { hasConcreteHandler: true, hasStarHandler: false },
		message?: NotificationMessage
	): NotificationGateDecision {
		if (!context.hasConcreteHandler) {
			return decision(method, true, 'unhandled', GateReason.NoHandler, {
				message: `No method specific handler is registered for '${method}'.`
			});
		}
		const route = this.routes.get(method);
		if (route === undefined) {
			// Ungoverned methods keep the historical routing contract, including
			// arbitrary custom notifications.
			return decision(method, true, 'routed', GateReason.Ungoverned, { message: `No negotiation route registered for '${method}'; using historical routing.` });
		}

		if (route.enabled === false) {
			return this.block(method, route, GateReason.Disabled, `Route '${method}' is disabled.`, message);
		}

		if (this.snapshot === undefined) {
			if (this.options.enforceBeforeCommit) {
				return this.block(method, route, GateReason.AwaitingNegotiation, `Route '${method}' requires a committed negotiation before dispatch.`, message);
			}
			return decision(method, true, 'routed', GateReason.AwaitingNegotiation, { route, message: `Negotiation not committed yet for '${method}'; permitting for compatibility.` });
		}

		const snapshot = this.snapshot;
		const handlerSufficient = route.handlerSufficient ?? (route.kind === RouteKind.Custom || route.kind === RouteKind.Internal);
		if (handlerSufficient && route.minVersion === undefined && route.maxVersion === undefined &&
			route.requireClientCapabilities === undefined && route.requireServerCapabilities === undefined) {
			return decision(method, true, 'routed', GateReason.Routed, { route, snapshot });
		}

		if (route.minVersion !== undefined && compareProtocolVersions(snapshot.version, route.minVersion) < 0) {
			const reason = snapshot.degraded ? GateReason.UnknownVersionDegraded : GateReason.VersionBelowMinimum;
			return this.block(method, route, reason,
				`Notification '${method}' requires protocol version >= ${route.minVersion} but the negotiated effective version is ${formatProtocolVersion(snapshot.version)}` +
				(snapshot.degraded ? ` (${snapshot.degradationReason ?? 'peer degraded'})` : '.'), message, snapshot);
		}
		if (route.maxVersion !== undefined && compareProtocolVersions(snapshot.version, route.maxVersion) > 0) {
			return this.block(method, route, GateReason.VersionAboveMaximum,
				`Notification '${method}' requires protocol version <= ${route.maxVersion} but the negotiated effective version is ${formatProtocolVersion(snapshot.version)}.`,
				message, snapshot);
		}

		const clientRequirement = normalizeCapabilityRequirement(route.requireClientCapabilities);
		if (!capabilityRequirementSatisfied(clientRequirement, snapshot.clientCapabilities)) {
			const missing = (clientRequirement?.paths ?? []).filter((path) => !hasCapabilityPath(snapshot.clientCapabilities, path));
			return this.block(method, route, GateReason.ClientCapabilityMissing,
				`Notification '${method}' requires client capabilities ${missing.join(', ')} which are not negotiated.`,
				message, snapshot, missing);
		}

		const serverRequirement = normalizeCapabilityRequirement(route.requireServerCapabilities);
		if (!capabilityRequirementSatisfied(serverRequirement, snapshot.serverCapabilities)) {
			const missing = (serverRequirement?.paths ?? []).filter((path) => !hasCapabilityPath(snapshot.serverCapabilities, path));
			return this.block(method, route, GateReason.ServerCapabilityMissing,
				`Notification '${method}' requires server capabilities ${missing.join(', ')} which are not advertised.`,
				message, snapshot, missing);
		}

		return decision(method, true, 'routed', GateReason.Routed, { route, snapshot });
	}

	private block(
		method: string,
		route: FeatureRoute,
		reason: GateReason,
		diagnostic: string,
		message?: NotificationMessage,
		snapshot?: NegotiationSnapshot,
		missingCapabilityPaths?: readonly string[]
	): NotificationGateDecision {
		const effectiveMessage = message ?? { jsonrpc: '2.0' as const, method, params: undefined };
		const result = decision(method, false, 'blocked', reason, {
			route,
			snapshot,
			missingCapabilityPaths,
			message: diagnostic
		});
		const record: NotificationBlockedRecord = {
			method,
			message: effectiveMessage,
			decision: result,
			at: Date.now()
		};
		this.records.push(record);
		while (this.records.length > this.options.diagnosticsLimit) {
			this.records.shift();
		}
		this.blockedEmitter.fire(record);
		this.options.logger?.warn(diagnostic);
		return result;
	}

	public dispose(): void {
		this.blockedEmitter.dispose();
		this.routes.clear();
		this.records.length = 0;
		this.snapshot = undefined;
	}
}

/* --------------------------------------------------------------------------------------------
 * Idempotent subscription ledger — reconnect migration without duplicate subscriptions
 * ------------------------------------------------------------------------------------------ */

export interface SubscriptionHandle extends Disposable {
	/** Stable subscription key. */
	readonly key: string;
	/** Generation the subscription is currently bound to. */
	readonly generation: string | number;
	/** Number of times the underlying install action has run (1 per binding). */
	readonly installCount: number;
}

export type SubscriptionMigrationType = 'subscribed' | 'rebound' | 'migrated' | 'disposed';

export interface SubscriptionMigrationEvent {
	readonly type: SubscriptionMigrationType;
	readonly key: string;
	readonly generation: string | number | undefined;
	readonly installCount: number;
	readonly refs: number;
}

interface SubscriptionEntry {
	readonly key: string;
	generation: string | number;
	installCount: number;
	refs: number;
	raw: Disposable | undefined;
	readonly install: () => Disposable | void;
}

class SubscriptionHandleImpl implements SubscriptionHandle {
	private disposed = false;
	public constructor(private readonly ledger: SubscriptionLedger, public readonly key: string) {
	}
	public get generation(): string | number {
		return this.ledger.generationOf(this.key) ?? 0;
	}
	public get installCount(): number {
		return this.ledger.installCountOf(this.key);
	}
	public dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.ledger.release(this.key);
	}
}

/**
 * Deduplicates logical subscriptions identified by a stable key across
 * reconnect generations.
 *
 * - Repeating {@link SubscriptionLedger.subscribe} for the same key and
 *   generation joins the existing subscription: the install action runs once
 *   and reference counting keeps the binding alive until the last handle is
 *   disposed. This prevents downgrade/re-registration code from stacking
 *   duplicate handlers.
 * - {@link SubscriptionLedger.migrateGeneration} (or subscribing with a new
 *   generation) disposes the previous binding and runs the install action
 *   exactly once for the new generation, so a reconnect migrates every
 *   subscription without duplicates.
 */
export class SubscriptionLedger {
	private readonly entries = new Map<string, SubscriptionEntry>();
	private readonly migrationEmitter = new Emitter<SubscriptionMigrationEvent>();
	public readonly onMigration: Event<SubscriptionMigrationEvent> = this.migrationEmitter.event;

	/**
	 * Acquires a logical subscription. `install` performs the actual handler
	 * registration and may return a `Disposable` for the underlying binding.
	 */
	public subscribe(key: string, generation: string | number | undefined, install: () => Disposable | void): SubscriptionHandle {
		let entry = this.entries.get(key);
		if (entry === undefined) {
			entry = { key, generation: generation ?? 0, installCount: 0, refs: 0, raw: undefined, install };
			this.entries.set(key, entry);
			this.bind(entry, generation ?? 0, 'subscribed');
		} else if (entry.generation !== (generation ?? 0)) {
			this.rebind(entry, generation ?? 0);
		}
		entry.refs++;
		return new SubscriptionHandleImpl(this, key);
	}

	/** Rebinds every subscription to `generation`, reinstalling each exactly once. */
	public migrateGeneration(generation: string | number): void {
		for (const entry of Array.from(this.entries.values())) {
			if (entry.generation !== generation) {
				this.rebind(entry, generation);
			}
		}
	}

	public isSubscribed(key: string): boolean {
		return this.entries.has(key);
	}

	public generationOf(key: string): string | number | undefined {
		return this.entries.get(key)?.generation;
	}

	public installCountOf(key: string): number {
		return this.entries.get(key)?.installCount ?? 0;
	}

	public get size(): number {
		return this.entries.size;
	}

	public get keys(): readonly string[] {
		return Array.from(this.entries.keys());
	}

	/** Disposes and removes a single subscription regardless of handle refs. */
	public disposeSubscription(key: string): boolean {
		const entry = this.entries.get(key);
		if (entry === undefined) {
			return false;
		}
		this.releaseEntry(entry, 'disposed');
		this.entries.delete(key);
		return true;
	}

	/** Releases one handle reference; removes the binding at zero refs. */
	public release(key: string): void {
		const entry = this.entries.get(key);
		if (entry === undefined) {
			return;
		}
		entry.refs = Math.max(0, entry.refs - 1);
		if (entry.refs === 0) {
			this.releaseEntry(entry, 'disposed');
			this.entries.delete(key);
		}
	}

	public dispose(): void {
		for (const entry of Array.from(this.entries.values())) {
			this.releaseEntry(entry, 'disposed');
		}
		this.entries.clear();
		this.migrationEmitter.dispose();
	}

	private bind(entry: SubscriptionEntry, generation: string | number, type: SubscriptionMigrationType): void {
		entry.generation = generation;
		entry.installCount++;
		const result = entry.install();
		entry.raw = result && typeof (result as Disposable).dispose === 'function' ? result as Disposable : undefined;
		this.migrationEmitter.fire({ type, key: entry.key, generation, installCount: entry.installCount, refs: entry.refs });
	}

	private rebind(entry: SubscriptionEntry, generation: string | number): void {
		if (entry.raw !== undefined) {
			try {
				entry.raw.dispose();
			} catch {
				// A failing old binding must not block migration.
			}
			entry.raw = undefined;
		}
		this.bind(entry, generation, 'migrated');
	}

	private releaseEntry(entry: SubscriptionEntry, type: SubscriptionMigrationType): void {
		if (entry.raw !== undefined) {
			try {
				entry.raw.dispose();
			} catch {
				// Ignore disposal errors during teardown.
			}
			entry.raw = undefined;
		}
		this.migrationEmitter.fire({ type, key: entry.key, generation: entry.generation, installCount: entry.installCount, refs: entry.refs });
	}
}

/* --------------------------------------------------------------------------------------------
 * Staged migration coordinator — validate, convert, commit, runtime rollback
 * ------------------------------------------------------------------------------------------ */

/** Lifecycle state of a path migration. */
export enum MigrationState {
	/** No migration has been staged; the legacy path is serving. */
	Idle = 'idle',
	/** A payload was staged and validated; the default path has not switched. */
	Staged = 'staged',
	/** The new path is the committed default. */
	ActiveNext = 'active-next',
	/** The latest input could not be safely migrated; the legacy path serves. */
	Degraded = 'degraded',
	/** The default was rolled back to the legacy path at runtime. */
	RolledBack = 'rolled-back'
}

/** Outcome of a stage/commit/rollback operation. */
export enum MigrationOutcome {
	Staged = 'staged',
	Committed = 'committed',
	Degraded = 'degraded',
	Invalid = 'invalid',
	Noop = 'noop',
	RolledBack = 'rolled-back'
}

/** A versioned payload from a new client or persisted data generation. */
export interface VersionedMigrationInput<T = unknown> {
	/** Declared data/client protocol version. Unknown values trigger degradation. */
	readonly version: string | null | undefined;
	/** The raw payload to validate and convert. */
	readonly payload: T;
	/** Optional stable peer/data identifier for coexistence diagnostics. */
	readonly peerId?: string;
}

export interface ValidationIssue {
	readonly path?: string;
	readonly message: string;
}

export interface ValidationResult {
	readonly valid: boolean;
	readonly issues: readonly ValidationIssue[];
}

export function validValidation(): ValidationResult {
	return { valid: true, issues: [] };
}

export function invalidValidation(issues: readonly ValidationIssue[]): ValidationResult {
	return { valid: false, issues: issues.slice() };
}

/** Thrown by a converter when safe conversion is impossible; the coordinator degrades explicitly. */
export class UnsafeMigrationError extends Error {
	public readonly reason: string;
	public constructor(reason: string, cause?: unknown) {
		super(`Unsafe migration: ${reason}`);
		this.name = 'UnsafeMigrationError';
		this.reason = reason;
		if (cause !== undefined && typeof (this as { cause?: unknown }).cause === 'undefined') {
			(this as { cause?: unknown }).cause = cause;
		}
	}
}

/**
 * Controls one routing path (legacy or next). `attach` installs the path's
 * handlers/subscriptions for a committed state and may return a disposable
 * that releases them; `detach` is called on rollback/dispose.
 */
export interface MigrationPathController<TAttach = void> {
	readonly id: string;
	attach(state: TAttach): Disposable | void;
	detach?(): void;
}

export interface MigrationCoordinatorOptions<TState> {
	/** Unique migration identifier (used in diagnostics/events). */
	readonly id: string;
	/** Versions the next path can accept. Any other declared version degrades. */
	readonly supportedVersions: readonly string[];
	/** Version assumed when a peer omits one (defaults to the legacy baseline). */
	readonly defaultVersion?: string;
	/** Full validation of the raw payload; must be side-effect free. */
	validate(payload: unknown, version: string | undefined): ValidationResult | Promise<ValidationResult>;
	/** Pure conversion of a validated payload; throw {@link UnsafeMigrationError} when unsafe. */
	convert(payload: unknown, version: string | undefined): TState | Promise<TState>;
	/** The retained legacy (old-behavior) path; attached for the whole window. */
	readonly legacyPath: MigrationPathController<void>;
	/** The new negotiated path. */
	readonly nextPath: MigrationPathController<TState>;
	readonly logger?: Logger;
}

export interface StageResult<TState> {
	readonly outcome: MigrationOutcome;
	readonly state: MigrationState;
	readonly activePath: MigrationPathId;
	readonly version?: string;
	readonly reason?: string;
	readonly issues?: readonly ValidationIssue[];
	/** The converted candidate, present only when staging succeeded. */
	readonly staged?: TState;
}

export interface CommitResult {
	readonly outcome: MigrationOutcome;
	readonly state: MigrationState;
	readonly activePath: MigrationPathId;
	readonly reason?: string;
	readonly error?: unknown;
}

export type MigrationPathId = 'legacy' | 'next';

export type MigrationEventType = 'state-change' | 'staged' | 'committed' | 'rolled-back' | 'degraded' | 'rejected';

export interface MigrationEvent {
	readonly type: MigrationEventType;
	readonly id: string;
	readonly state: MigrationState;
	readonly activePath: MigrationPathId;
	readonly reason?: string;
	readonly version?: string;
	readonly at: number;
}

interface StagedCandidate<TState> {
	readonly state: TState;
	readonly version: string;
}

/**
 * Coordinates a protocol/data migration with a strict stage → validate →
 * convert → commit → atomic default switch sequence and a runtime rollback
 * that never requires a restart.
 *
 * The legacy path is attached at construction and remains attached for the
 * entire migration window, so old clients and old data keep working while the
 * new path is staged and after a rollback. New/unknown versions are classified
 * with {@link MigrationCoordinator.selectPath} and routed to the matching
 * path; an unknown version or an unsafe conversion enters an explicit degraded
 * state backed by the legacy path.
 */
export class MigrationCoordinator<TState> {
	private readonly emitter = new Emitter<MigrationEvent>();
	public readonly onEvent: Event<MigrationEvent> = this.emitter.event;

	private currentState: MigrationState = MigrationState.Idle;
	private activePath: MigrationPathId = 'legacy';
	private stagedCandidate: StagedCandidate<TState> | undefined;
	private legacyDisposable: Disposable | undefined;
	private nextDisposable: Disposable | undefined;
	private readonly defaultVersion: string;

	public constructor(private readonly options: MigrationCoordinatorOptions<TState>) {
		this.defaultVersion = options.defaultVersion ?? '3.0.0';
		// The legacy path is live from the start and stays live through the
		// migration window and across rollbacks.
		const legacy = options.legacyPath.attach(undefined);
		this.legacyDisposable = isDisposable(legacy) ? legacy : undefined;
	}

	public get state(): MigrationState {
		return this.currentState;
	}

	/** The default path used for new/current peers after a commit. */
	public get activePathId(): MigrationPathId {
		return this.activePath;
	}

	/** Whether a validated candidate is waiting for commit. */
	public get hasStagedCandidate(): boolean {
		return this.stagedCandidate !== undefined;
	}

	/**
	 * Classifies a peer/data version for coexistence routing. A version in the
	 * supported set uses the next path once it is the active default; every
	 * other (old/unknown) version continues on the legacy path.
	 */
	public selectPath(version: string | null | undefined): MigrationPathId {
		const resolved = version === undefined || version === null || String(version).trim().length === 0
			? this.defaultVersion
			: String(version);
		if (this.activePath === 'next' && this.options.supportedVersions.includes(resolved)) {
			return 'next';
		}
		return 'legacy';
	}

	/**
	 * Validates and converts a versioned input into a staged candidate. The
	 * active default path is never changed here. The input payload is the raw
	 * peer/data shape; `TState` is the converted committed state.
	 */
	public async stage(input: VersionedMigrationInput<unknown>): Promise<StageResult<TState>> {
		const version = input.version === undefined || input.version === null || String(input.version).trim().length === 0
			? this.defaultVersion
			: String(input.version);

		if (!this.options.supportedVersions.includes(version)) {
			return this.degrade(`Unsupported or unknown version '${version}'; continuing on the legacy path.`, version);
		}

		let validation: ValidationResult;
		try {
			validation = await this.options.validate(input.payload, version);
		} catch (error) {
			return this.degrade(`Validation threw for version '${version}': ${errorMessage(error)}`, version);
		}
		if (!validation.valid) {
			this.fire('rejected', this.currentState, `Validation failed: ${validation.issues.map((i) => i.message).join('; ')}`, version);
			return {
				outcome: MigrationOutcome.Invalid,
				state: this.currentState,
				activePath: this.activePath,
				version,
				reason: 'validation-failed',
				issues: validation.issues
			};
		}

		let converted: TState;
		try {
			converted = await this.options.convert(input.payload, version);
		} catch (error) {
			return this.degrade(`Safe conversion failed for version '${version}': ${errorMessage(error)}`, version);
		}

		this.stagedCandidate = { state: converted, version };
		this.setState(MigrationState.Staged, 'A validated migration candidate is staged; default path unchanged.');
		this.fire('staged', MigrationState.Staged, undefined, version);
		return {
			outcome: MigrationOutcome.Staged,
			state: this.currentState,
			activePath: this.activePath,
			version,
			staged: converted
		};
	}

	/**
	 * Commits the staged candidate and atomically switches the default path to
	 * `next`. The legacy path remains attached for coexistence.
	 */
	public commit(): CommitResult {
		const candidate = this.stagedCandidate;
		if (candidate === undefined) {
			return {
				outcome: MigrationOutcome.Noop,
				state: this.currentState,
				activePath: this.activePath,
				reason: 'No validated migration is staged; call stage() before commit().'
			};
		}
		try {
			const attached = this.options.nextPath.attach(candidate.state);
			this.nextDisposable = isDisposable(attached) ? attached : undefined;
		} catch (error) {
			this.options.logger?.error(`Committing migration '${this.options.id}' failed: ${errorMessage(error)}`);
			this.enterDegraded(`Commit failed while activating the next path: ${errorMessage(error)}`);
			return {
				outcome: MigrationOutcome.Degraded,
				state: this.currentState,
				activePath: 'legacy',
				reason: 'commit-failed',
				error
			};
		}
		this.activePath = 'next';
		this.setState(MigrationState.ActiveNext, `Migration '${this.options.id}' committed; default path is now 'next'.`);
		this.fire('committed', MigrationState.ActiveNext, undefined, candidate.version);
		return {
			outcome: MigrationOutcome.Committed,
			state: this.currentState,
			activePath: 'next'
		};
	}

	/**
	 * Runtime rollback to the legacy path. The switch is an in-process state
	 * swap: no restart is required and the legacy path has remained attached
	 * throughout, so old behavior is available immediately.
	 */
	public rollback(reason?: string): CommitResult {
		if (this.activePath === 'legacy') {
			return {
				outcome: MigrationOutcome.Noop,
				state: this.currentState,
				activePath: 'legacy',
				reason: reason ?? 'Already on the legacy path.'
			};
		}
		if (this.nextDisposable !== undefined) {
			try {
				this.nextDisposable.dispose();
			} catch (error) {
				this.options.logger?.warn(`Disposing next path during rollback failed: ${errorMessage(error)}`);
			}
			this.nextDisposable = undefined;
		}
		try {
			this.options.nextPath.detach?.();
		} catch (error) {
			this.options.logger?.warn(`Detaching next path during rollback failed: ${errorMessage(error)}`);
		}
		this.activePath = 'legacy';
		this.setState(MigrationState.RolledBack, reason ?? 'Rolled back to the legacy path at runtime.');
		this.fire('rolled-back', MigrationState.RolledBack, reason);
		return {
			outcome: MigrationOutcome.RolledBack,
			state: this.currentState,
			activePath: 'legacy',
			reason
		};
	}

	public dispose(): void {
		if (this.nextDisposable !== undefined) {
			this.nextDisposable.dispose();
			this.nextDisposable = undefined;
		}
		try {
			this.options.nextPath.detach?.();
		} catch {
			// ignore
		}
		if (this.legacyDisposable !== undefined) {
			this.legacyDisposable.dispose();
			this.legacyDisposable = undefined;
		}
		try {
			this.options.legacyPath.detach?.();
		} catch {
			// ignore
		}
		this.stagedCandidate = undefined;
		this.emitter.dispose();
	}

	private degrade(reason: string, version: string): StageResult<TState> {
		this.enterDegraded(reason);
		this.fire('degraded', MigrationState.Degraded, reason, version);
		return {
			outcome: MigrationOutcome.Degraded,
			state: this.currentState,
			activePath: 'legacy',
			version,
			reason
		};
	}

	private enterDegraded(reason: string): void {
		this.activePath = 'legacy';
		this.setState(MigrationState.Degraded, reason);
	}

	private setState(state: MigrationState, reason?: string): void {
		this.currentState = state;
		this.emitter.fire({ type: 'state-change', id: this.options.id, state, activePath: this.activePath, reason, at: Date.now() });
	}

	private fire(type: MigrationEventType, state: MigrationState, reason?: string, version?: string): void {
		this.emitter.fire({ type, id: this.options.id, state, activePath: this.activePath, reason, version, at: Date.now() });
	}
}

function isDisposable(value: unknown): value is Disposable {
	return value !== undefined && value !== null && typeof (value as Disposable).dispose === 'function';
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === 'string') {
		return error;
	}
	return 'Unknown error';
}

/* --------------------------------------------------------------------------------------------
 * High-level router binding routes, ledger and a connection target
 * ------------------------------------------------------------------------------------------ */

/** Minimal structural subset of `MessageConnection` used by {@link NegotiatedNotificationRouter}. */
export interface NotificationRegistrationTarget {
	onNotification(method: string, handler: GenericNotificationHandler): Disposable;
}

/** One negotiated notification registration (route contract + handlers). */
export interface NegotiatedNotificationRegistration {
	/** Stable key for subscription deduplication; defaults to `route.method`. */
	readonly key?: string;
	/** The route contract (version/capability gates). */
	readonly route: FeatureRoute;
	/** Handler for the negotiated (new) path. */
	readonly handler: GenericNotificationHandler;
	/**
	 * Optional legacy fallback invoked when the route is not admitted by the
	 * committed negotiation. This is the explicit-degradation path that keeps
	 * old behavior available during the migration window.
	 */
	readonly legacyHandler?: GenericNotificationHandler;
	/** Session/generation used for idempotent reconnect migration. */
	readonly generation?: string | number;
}

/**
 * Binds a {@link NegotiationRegistry} and a {@link SubscriptionLedger} to a
 * connection-like registration target. For every feature it installs exactly
 * one delegating handler per method; repeated registrations for the same
 * generation never install twice, and {@link migrateGeneration} rebinds every
 * subscription once after a reconnect.
 *
 * The router performs its own gate evaluation inside the delegating handler,
 * so the registry does not need to be attached as the connection gate at the
 * same time (that would double-evaluate). Use the registry directly as a
 * connection gate when handlers are registered through the raw connection.
 */
export class NegotiatedNotificationRouter {
	private readonly ledger = new SubscriptionLedger();
	private readonly handles = new Map<string, SubscriptionHandle>();

	public constructor(
		private readonly target: NotificationRegistrationTarget,
		public readonly registry: NegotiationRegistry
	) {
	}

	/** Registers one negotiated notification feature; returns a disposing handle. */
	public register(registration: NegotiatedNotificationRegistration): Disposable {
		const key = registration.key ?? registration.route.method;
		const route: FeatureRoute = registration.key !== undefined
			? { ...registration.route, key: registration.route.key ?? key }
			: { ...registration.route, key };
		const routeDisposable = this.registry.registerRoute(route);

		const handle = this.ledger.subscribe(`notification:${key}`, registration.generation ?? this.registry.currentSnapshot?.generation ?? 'default', () => {
			const delegate: GenericNotificationHandler = async (params: any): Promise<void> => {
				const decision = this.registry.evaluateMethod(route.method, { hasConcreteHandler: true, hasStarHandler: false });
				if (decision.allow) {
					await registration.handler(params);
					return;
				}
				if (registration.legacyHandler !== undefined) {
					// Explicit degradation to the retained legacy path.
					await registration.legacyHandler(params);
					return;
				}
				// No legacy fallback: the registry already recorded and emitted
				// the blocked diagnostic; the delegating handler stays installed
				// so the connection never sees an unhandled method.
			};
			return this.target.onNotification(route.method, delegate);
		});
		this.handles.set(key, handle);

		return Disposable.create(() => {
			handle.dispose();
			routeDisposable.dispose();
			this.handles.delete(key);
		});
	}

	/** Migrates all tracked subscriptions to a new reconnect generation. */
	public migrateGeneration(generation: string | number): void {
		this.ledger.migrateGeneration(generation);
	}

	public get subscriptionLedger(): SubscriptionLedger {
		return this.ledger;
	}

	public dispose(): void {
		for (const handle of this.handles.values()) {
			handle.dispose();
		}
		this.handles.clear();
		this.ledger.dispose();
	}
}
