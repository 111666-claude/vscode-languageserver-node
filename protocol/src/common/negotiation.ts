/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import {
	NegotiationRegistry, RouteKind,
	type FeatureRoute, type NegotiationSnapshot, type NegotiationRegistryOptions, type VersionNegotiationPolicy
} from 'vscode-jsonrpc';

import type { InitializeParams, InitializeResult } from './protocol';

/**
 * LSP specific negotiation catalog and initialize integration built on the
 * transport neutral {@link NegotiationRegistry} from `vscode-jsonrpc`.
 *
 * The catalog binds the core LSP 3.x notifications to the protocol generation
 * that introduced them. The default catalog only carries version gates, so a
 * conforming LSP 3.x client/server combination keeps routing exactly as
 * before. Capability gated variants (for notifications whose use is conditional
 * on a negotiated capability) are available through
 * {@link LspNegotiationOptions.capabilityGates} and
 * {@link LSP_CAPABILITY_GATED_ROUTES}.
 *
 * Protocol version is not a standard `initialize` field in LSP 3.x. This module
 * reads an optional forward-compatible `protocolVersion` extension on
 * `InitializeParams`/`InitializeResult`; peers that omit it are resolved to the
 * implemented baseline and unknown/unsupported declarations enter explicit
 * legacy degradation instead of being routed onto a new path.
 */

/** Protocol generation this build speaks by default. */
export const LSP_PROTOCOL_BASELINE_VERSION = '3.18.0';

/** Conservative legacy generation used when a peer version is unknown. */
export const LSP_PROTOCOL_LEGACY_FALLBACK_VERSION = '3.0.0';

/** Default version policy for LSP negotiation. */
export const DEFAULT_LSP_VERSION_POLICY: VersionNegotiationPolicy = {
	baseline: LSP_PROTOCOL_BASELINE_VERSION,
	fallback: LSP_PROTOCOL_LEGACY_FALLBACK_VERSION,
	supported: { min: '3.0.0', max: '3.18.99' }
};

/**
 * Forward-compatible protocol version extension carried on initialize
 * parameters/result. Standard LSP ignores unknown fields, so older peers and
 * servers simply do not send or read it.
 */
export interface LspProtocolVersionExtension {
	protocolVersion?: string;
}

/** Reads the optional declared protocol version from initialize params/result. */
export function declaredProtocolVersionFromInitialize(
	params?: InitializeParams | null,
	result?: InitializeResult | null
): string | undefined {
	const fromParams = (params as (LspProtocolVersionExtension & object) | null | undefined)?.protocolVersion;
	if (fromParams !== undefined && fromParams !== null && String(fromParams).length > 0) {
		return String(fromParams);
	}
	const fromResult = (result as (LspProtocolVersionExtension & object) | null | undefined)?.protocolVersion;
	if (fromResult !== undefined && fromResult !== null && String(fromResult).length > 0) {
		return String(fromResult);
	}
	return undefined;
}

/**
 * Conservative catalog of core LSP notifications with the protocol generation
 * each method was introduced in. No capability requirements are declared here:
 * these methods are part of the LSP 3.x baseline and must keep working for any
 * conforming 3.x peer.
 */
export const LSP_CORE_NOTIFICATION_ROUTES: readonly FeatureRoute[] = [
	{ method: 'initialized', name: 'Initialized', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'exit', name: 'Exit', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: '$/cancelRequest', name: 'Cancel request', kind: RouteKind.Internal, minVersion: '3.0.0' },
	{ method: '$/progress', name: 'Progress', kind: RouteKind.Internal, minVersion: '3.0.0' },
	{ method: '$/setTrace', name: 'Set trace', kind: RouteKind.Internal, minVersion: '3.0.0' },
	{ method: 'telemetry/event', name: 'Telemetry event', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'window/logMessage', name: 'Log message', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'window/showMessage', name: 'Show message', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'window/workDoneProgress/cancel', name: 'Work done progress cancel', kind: RouteKind.Standard, minVersion: '3.15.0' },
	{ method: 'textDocument/didOpen', name: 'Did open text document', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'textDocument/didChange', name: 'Did change text document', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'textDocument/didClose', name: 'Did close text document', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'textDocument/willSave', name: 'Will save text document', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'textDocument/didSave', name: 'Did save text document', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'workspace/didChangeConfiguration', name: 'Did change configuration', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'workspace/didChangeWatchedFiles', name: 'Did change watched files', kind: RouteKind.Standard, minVersion: '3.0.0' },
	{ method: 'workspace/didChangeWorkspaceFolders', name: 'Did change workspace folders', kind: RouteKind.Standard, minVersion: '3.6.0' },
	{ method: 'workspace/didCreateFiles', name: 'Did create files', kind: RouteKind.Standard, minVersion: '3.13.0' },
	{ method: 'workspace/didRenameFiles', name: 'Did rename files', kind: RouteKind.Standard, minVersion: '3.13.0' },
	{ method: 'workspace/didDeleteFiles', name: 'Did delete files', kind: RouteKind.Standard, minVersion: '3.13.0' }
];

/**
 * Capability gated variants for notifications whose use is conditional on a
 * negotiated client capability. Enable with `capabilityGates: true` for strict
 * negotiation enforcement. Note that dynamically registered features (for
 * example file watching via `client/registerCapability`) may not advertise the
 * corresponding server capability in `InitializeResult`; these routes
 * therefore only require the client side capability.
 */
export const LSP_CAPABILITY_GATED_ROUTES: readonly FeatureRoute[] = [
	{
		method: 'workspace/didChangeWorkspaceFolders',
		name: 'Did change workspace folders',
		kind: RouteKind.Standard,
		minVersion: '3.6.0',
		requireClientCapabilities: ['workspace.workspaceFolders']
	},
	{
		method: 'workspace/didChangeWatchedFiles',
		name: 'Did change watched files',
		kind: RouteKind.Standard,
		minVersion: '3.0.0',
		requireClientCapabilities: ['workspace.didChangeWatchedFiles']
	},
	{
		method: 'workspace/didCreateFiles',
		name: 'Did create files',
		kind: RouteKind.Standard,
		minVersion: '3.13.0',
		requireClientCapabilities: ['workspace.fileOperations']
	},
	{
		method: 'workspace/didRenameFiles',
		name: 'Did rename files',
		kind: RouteKind.Standard,
		minVersion: '3.13.0',
		requireClientCapabilities: ['workspace.fileOperations']
	},
	{
		method: 'workspace/didDeleteFiles',
		name: 'Did delete files',
		kind: RouteKind.Standard,
		minVersion: '3.13.0',
		requireClientCapabilities: ['workspace.fileOperations']
	}
];

export interface LspNegotiationOptions extends NegotiationRegistryOptions {
	/** Registers the capability gated catalog on top of the core routes. Defaults to `false`. */
	readonly capabilityGates?: boolean;
	/** Additional/overriding routes registered after the catalog. */
	readonly routes?: readonly FeatureRoute[];
}

/**
 * LSP negotiation session: a {@link NegotiationRegistry} preloaded with the
 * LSP route catalog plus helpers that build and commit the snapshot from an
 * `initialize` request/result pair.
 *
 * The instance itself is a {@link NotificationNegotiationGate} and can be
 * passed as `ConnectionOptions.negotiation` or installed with
 * `MessageConnection.setNotificationGate`.
 */
export class LspNegotiation extends NegotiationRegistry {
	public constructor(options: LspNegotiationOptions = {}) {
		super({
			versionPolicy: options.versionPolicy ?? DEFAULT_LSP_VERSION_POLICY,
			enforceBeforeCommit: options.enforceBeforeCommit,
			diagnosticsLimit: options.diagnosticsLimit,
			logger: options.logger
		});
		this.registerRoutes(LSP_CORE_NOTIFICATION_ROUTES);
		if (options.capabilityGates === true) {
			// Capability gated entries replace the version-only core entries
			// for the same methods (registerRoute replaces by method).
			this.registerRoutes(LSP_CAPABILITY_GATED_ROUTES);
		}
		if (options.routes !== undefined) {
			this.registerRoutes(options.routes);
		}
	}

	/** Builds the negotiation snapshot from initialize parameters and result. */
	public snapshotFromInitialize(params?: InitializeParams | null, result?: InitializeResult | null, generation?: string | number): NegotiationSnapshot {
		return this.resolveSnapshot({
			declaredVersion: declaredProtocolVersionFromInitialize(params, result),
			clientCapabilities: (params?.capabilities ?? {}) as Record<string, unknown>,
			serverCapabilities: (result?.capabilities ?? {}) as Record<string, unknown>,
			generation
		});
	}

	/** Resolves and commits the initialize snapshot; returns it. */
	public commitInitialize(params?: InitializeParams | null, result?: InitializeResult | null, generation?: string | number): NegotiationSnapshot {
		const snapshot = this.snapshotFromInitialize(params, result, generation);
		this.commitSnapshot(snapshot);
		return snapshot;
	}
}

/** Creates an {@link LspNegotiation} session. */
export function createLspNegotiation(options?: LspNegotiationOptions): LspNegotiation {
	return new LspNegotiation(options);
}
