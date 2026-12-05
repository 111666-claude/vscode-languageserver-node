/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import type { CancellationToken } from 'vscode';
import type { State } from './client';

/**
 * A generation identifies one server process (or, for transports without a
 * process, one transport/connection) owned by a {@link BaseLanguageClient}.
 *
 * Every launch of a server creates a new generation. Asynchronous work that
 * belongs to a generation (an in-flight `initialize`, the `shutdown`/`exit`
 * handshake, connection close/error events, process exit reports) captures the
 * generation and ignores results and events that belong to a superseded one.
 */
export interface SessionRef {
	/** Monotonic generation number, starting at 1 for the first launch. */
	readonly generation: number;
	/** Epoch milliseconds at which the session was created. */
	readonly startedAt: number;
}

/**
 * The lifecycle phase of a session. The phase is only advanced by the session
 * that owns the generation; stale callbacks never move a newer session back.
 */
export enum SessionPhase {
	/** The transport/process is being created. */
	Launching = 'launching',
	/** The `initialize` request has been sent and is pending. */
	Initializing = 'initializing',
	/** Initialization succeeded and the capabilities have been published. */
	Ready = 'ready',
	/** A graceful `shutdown`/`exit` handshake is in progress for this session. */
	Stopping = 'stopping',
	/** The session ended gracefully (handshake completed or process exited 0). */
	Stopped = 'stopped',
	/** Initialization failed and the staged state was rolled back. */
	Failed = 'failed',
	/** The connection/process closed before the session reached a terminal state. */
	Closed = 'closed'
}

/**
 * Information about how the underlying server process exited. Platforms without
 * a spawned process (browser workers, custom transports) leave this undefined.
 */
export interface SessionExitInfo {
	/** The process exit code, or `null` when the process was terminated by a signal. */
	readonly code: number | null;
	/** The termination signal, or `null` when the process exited with a code. */
	readonly signal: string | null;
}

/**
 * Discriminant for the result of a session restart operation requested through
 * {@link BaseLanguageClient.restartSession}.
 */
export enum SessionOperationOutcome {
	/** The restart ran and the new session initialized successfully. */
	Succeeded = 'succeeded',
	/** The request was cancelled at a safe checkpoint (or while coalesced). */
	Cancelled = 'cancelled',
	/** This call was coalesced into an already running restart; no second submission happened. */
	Duplicate = 'duplicate',
	/** The restart was attempted but the new session could not be brought up. */
	Failed = 'failed'
}

/**
 * Classifies why a session operation failed. The classification separates
 * protocol-level failures (JSON-RPC errors, disposed connections, timeouts)
 * from an actual non-zero process exit, so callers can react without knowing
 * the internal lifecycle steps.
 */
export enum SessionFailureKind {
	/** The `initialize` request was rejected or the result was invalid. */
	Initialize = 'initialize',
	/** The initialization was cancelled (request cancelled / token). */
	InitializeCancelled = 'initialize-cancelled',
	/** The graceful `shutdown`/`exit` handshake failed with a protocol error. */
	Shutdown = 'shutdown',
	/** The shutdown handshake or start did not settle within the timeout. */
	Timeout = 'timeout',
	/** The server process exited with a non-zero code or a signal. */
	ProcessExited = 'process-exited',
	/** The connection closed (or was disposed) before the session was ready. */
	ConnectionClosed = 'connection-closed',
	/** A JSON-RPC/protocol error occurred while talking to the server. */
	ProtocolError = 'protocol-error',
	/** The client was disposed while the operation was pending. */
	Disposed = 'disposed',
	/** The operation was superseded by a newer session before it completed. */
	Superseded = 'superseded'
}

/**
 * Options for {@link BaseLanguageClient.restartSession}.
 */
export interface RestartSessionOptions {
	/**
	 * An optional cancellation token. Cancellation is honored before the
	 * restart begins tearing down the current session and while a call is
	 * waiting on a coalesced operation. Once teardown of the current session
	 * has started the restart runs to a terminal state so the client is never
	 * left half-initialized; the token does not abort process termination.
	 */
	readonly token?: CancellationToken;
	/**
	 * Timeout in milliseconds for the graceful `shutdown`/`exit` handshake of
	 * the previous session. Defaults to `2000`, matching {@link BaseLanguageClient.stop}.
	 */
	readonly timeout?: number;
}

/**
 * The direct, caller-facing result of a session restart. Callers only need to
 * inspect {@link SessionOperationResult.ok} (or `outcome`) to decide whether
 * the operation succeeded; no knowledge of initialize/shutdown steps is needed.
 *
 * Every outcome is recoverable: after `cancelled` or `failed` the client is
 * left in a documented public state ({@link SessionOperationResult.state})
 * from which another `start()` or `restartSession()` call can recover.
 */
export interface SessionOperationResult {
	/**
	 * `true` exactly when the current session is ready with freshly published
	 * capabilities after the operation (or the shared operation a duplicate
	 * call joined succeeded).
	 */
	readonly ok: boolean;
	/** The discriminated outcome of this invocation. */
	readonly outcome: SessionOperationOutcome;
	/**
	 * `true` when this invocation did not trigger a restart itself but joined
	 * an in-flight operation. Repeated triggers therefore never submit twice.
	 */
	readonly duplicate: boolean;
	/** The generation the operation ended with (the new current session on success). */
	readonly session: SessionRef | undefined;
	/** The generation that was replaced by the restart, if any. */
	readonly previousSession: SessionRef | undefined;
	/** The client's public {@link State} after the operation settled. */
	readonly state: State;
	/**
	 * Whether the client is in a state from which a subsequent start/restart
	 * can recover (running ready, stopped, or start-failed after a rollback).
	 */
	readonly recoverable: boolean;
	/** Failure classification when `outcome === Failed`. */
	readonly failureKind?: SessionFailureKind;
	/** The underlying error, when available. */
	readonly error?: unknown;
	/** Process exit information for the session that failed or was stopped. */
	readonly exit?: SessionExitInfo;
	/**
	 * For a `duplicate` outcome, the terminal result of the shared operation
	 * this call joined. It lets a duplicate caller observe the same
	 * distinguishable success/failure/cancellation as the leader.
	 */
	readonly shared?: SessionOperationResult;
}

/**
 * Event fired whenever the client binds a new server process/connection to a
 * session generation or retires the current generation.
 */
export interface SessionChangeEvent {
	/** The previous current session, if any. */
	readonly oldSession: SessionRef | undefined;
	/** The new current session, or `undefined` when the client has no session. */
	readonly newSession: SessionRef | undefined;
	/** The phase the new/current session entered. */
	readonly phase: SessionPhase;
}

/**
 * Classifies an error raised by the JSON-RPC connection / lifecycle into a
 * {@link SessionFailureKind}. Platform-neutral so both the Node and browser
 * clients share the same mapping. The `phase` tells the classifier whether the
 * error happened while initializing a new session or while shutting the
 * previous one down; process exits always take precedence because an exit code
 * is the most specific signal.
 */
export function classifySessionError(
	error: unknown,
	exit: SessionExitInfo | undefined,
	phase: 'initialize' | 'shutdown' | 'connection' = 'connection'
): SessionFailureKind {
	if (isAbnormalProcessExit(exit)) {
		return SessionFailureKind.ProcessExited;
	}
	if (error === undefined || error === null) {
		return phase === 'initialize'
			? SessionFailureKind.Initialize
			: phase === 'shutdown' ? SessionFailureKind.Shutdown : SessionFailureKind.ProtocolError;
	}
	const candidate = error as { code?: unknown; name?: string; message?: string };
	// vscode-languageserver-protocol ErrorCodes / LSPErrorCodes values.
	const code = typeof candidate.code === 'number' ? candidate.code : undefined;
	// ErrorCodes.PendingResponseRejected = -32001, ConnectionInactive = -32002
	// (see vscode-jsonrpc). Connection disposal surfaces as these codes.
	if (code === -32001 || code === -32002) {
		return SessionFailureKind.ConnectionClosed;
	}
	// LSPErrorCodes.RequestCancelled = -32800, ServerCancelled = -32802;
	// CancellationError from the vscode API has name 'CancellationError'.
	if (code === -32800 || code === -32802 || candidate.name === 'CancellationError') {
		return phase === 'initialize' ? SessionFailureKind.InitializeCancelled : SessionFailureKind.ProtocolError;
	}
	const message = typeof candidate.message === 'string' ? candidate.message : '';
	if (/connection got disposed|pending response rejected|connection is inactive|connection closed/i.test(message)) {
		return SessionFailureKind.ConnectionClosed;
	}
	if (/timed out|timeout/i.test(message)) {
		return SessionFailureKind.Timeout;
	}
	if (phase === 'initialize') {
		// Any other JSON-RPC/protocol rejection of the initialize request is an
		// initialization failure (e.g. a server ResponseError refusing init).
		return SessionFailureKind.Initialize;
	}
	if (phase === 'shutdown') {
		return SessionFailureKind.Shutdown;
	}
	return SessionFailureKind.ProtocolError;
}

/**
 * Returns `true` when a process exit report represents an abnormal exit that
 * should be surfaced as a failure rather than a clean shutdown.
 */
export function isAbnormalProcessExit(exit: SessionExitInfo | undefined): boolean {
	return exit !== undefined && (exit.signal !== null || (exit.code !== null && exit.code !== 0));
}
