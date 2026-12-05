/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
import {
	window as Window, Progress, ProgressLocation, CancellationToken, Disposable
} from 'vscode';

import {
	ProgressToken, ProgressType, NotificationHandler, ProtocolNotificationType, WorkDoneProgress, WorkDoneProgressBegin, WorkDoneProgressCancelNotification, WorkDoneProgressEnd, WorkDoneProgressReport,
	RequestParam
} from 'vscode-languageserver-protocol';

import * as Is from './utils/is';

export interface ProgressContext {
	onProgress<P>(type: ProgressType<P>, token: string | number, handler: NoInfer<NotificationHandler<P>>): Disposable;
	sendNotification<P, RO>(type: ProtocolNotificationType<P, RO>, params?: NoInfer<RequestParam<P>>): void;
}

/**
 * Monotonic lifecycle of a single work-done progress token on the client.
 *
 * ```
 * New -> Active -> Ended
 *               \-> Cancelled
 * ```
 *
 * `Ended` and `Cancelled` are sticky terminal states. Progress events that
 * arrive out of order (for example a `report` before `begin` or an `end` after
 * a local cancel) and repeated terminal calls are rejected by the state
 * machine, so a late event can never resurrect a finished progress UI or leave
 * a half-updated registration behind.
 */
export enum ProgressPartState {
	New = 'new',
	Active = 'active',
	Ended = 'ended',
	Cancelled = 'cancelled'
}

export class ProgressPart {

	private _state: ProgressPartState = ProgressPartState.New;
	private _infinite: boolean;
	private _reported: number;

	// listener for LSP progress messages. Set in constructor.
	private _lspProgressDisposable: Disposable | undefined;

	// VS Code progress state. Set in Window.withProgress callback.
	private _progress: Progress<{ message?: string; increment?: number}> | undefined;
	private _cancellationToken: CancellationToken | undefined;
	private _tokenDisposable: Disposable | undefined;

	// Settles the promise returned by the Window.withProgress task. The resolve
	// is created synchronously when 'begin' is accepted so a terminal update that
	// races the (possibly deferred) host task callback can still close the UI.
	private _uiResolve: (() => void) | undefined;
	private _uiPromise: Promise<void> | undefined;

	// The server cancel notification is sent at most once per token.
	private _cancelNotificationSent: boolean = false;

	private readonly _doneCallback: ((part: ProgressPart) => void) | undefined;

	public constructor(private _client: ProgressContext, private _token: ProgressToken, done?: (part: ProgressPart) => void) {
		this._reported = 0;
		this._infinite = false;
		this._doneCallback = done;
		this._lspProgressDisposable = this._client.onProgress(WorkDoneProgress.type, this._token, (value) => {
			this.handleProgress(value);
		});
	}

	/**
	 * The current monotonic state of this token's progress lifecycle.
	 */
	public get state(): ProgressPartState {
		return this._state;
	}

	private handleProgress(value: WorkDoneProgressBegin | WorkDoneProgressReport | WorkDoneProgressEnd): void {
		switch (value.kind) {
			case 'begin':
				this.begin(value);
				break;
			case 'report':
				this.report(value);
				break;
			case 'end':
				this.done();
				break;
		}
	}

	private begin(params: WorkDoneProgressBegin): void {
		// Only the first valid 'begin' moves the token from New to Active.
		// Duplicate begins and begins arriving after a terminal state are ignored.
		if (this._state !== ProgressPartState.New) {
			return;
		}
		this._state = ProgressPartState.Active;
		this._infinite = params.percentage === undefined;

		// Create the UI settlement promise before calling into the host so that
		// done()/cancel() can resolve it even if the withProgress task is invoked
		// asynchronously by the editor.
		this._uiPromise = new Promise<void>((resolve) => {
			this._uiResolve = resolve;
		});

		// Since we don't use commands this will be a silent window progress with a hidden notification.
		try {
			void Window.withProgress<void>({ location: ProgressLocation.Window, cancellable: params.cancellable, title: params.title}, async (progress, cancellationToken) => {
				// A terminal update (end/cancel) may have happened before the host
				// invoked this task callback. Nothing to wire up in that case.
				if (this._state === ProgressPartState.Ended || this._state === ProgressPartState.Cancelled) {
					return;
				}
				this._progress = progress;
				this._cancellationToken = cancellationToken;
				this._tokenDisposable = this._cancellationToken.onCancellationRequested(() => {
					// The user cancelled the progress in the UI. Transition to the
					// cancelled terminal state: notify the server once and tear the
					// UI down immediately instead of waiting for a server 'end'.
					this.cancel();
				});
				this.report(params);
				return this._uiPromise;
			});
		} catch {
			// The host could not open the progress UI. Terminate the token so the
			// registration and the owning feature's active set do not leak.
			this.finish(ProgressPartState.Ended, false);
		}
	}

	private report(params: WorkDoneProgressReport | WorkDoneProgressBegin): void {
		// Reports are only valid after a accepted 'begin' and before a terminal state.
		if (this._state !== ProgressPartState.Active) {
			return;
		}
		if (this._infinite && Is.string(params.message)) {
			this._progress !== undefined && this._progress.report({ message: params.message });
		} else if (Is.number(params.percentage)) {
			const percentage =  Math.max(0, Math.min(params.percentage, 100));
			const delta = Math.max(0, percentage - this._reported);
			this._reported+= delta;
			this._progress !== undefined && this._progress.report({ message: params.message, increment: delta });
		}
	}

	/**
	 * Marks the progress as cancelled. Invoked both by the VS Code cancellation
	 * token (user clicked cancel) and by the client during a failed initialization.
	 * Sends the `window/workDoneProgress/cancel` notification to the server at
	 * most once and releases all UI/listener resources. Repeated calls are no-ops
	 * and never change the terminal state.
	 */
	public cancel(): void {
		this.finish(ProgressPartState.Cancelled, true);
	}

	/**
	 * Marks the progress as completed. Invoked when the server sends 'end', when
	 * the owning feature clears its parts, or when initialization succeeds.
	 * Repeated calls (for example a duplicate 'end') leave the terminal state and
	 * the UI settlement untouched.
	 */
	public done(): void {
		this.finish(ProgressPartState.Ended, false);
	}

	private finish(state: ProgressPartState.Ended | ProgressPartState.Cancelled, notifyServer: boolean): void {
		// Terminal states are sticky: duplicate done/cancel and late events must
		// not perform any teardown, notification or callback a second time.
		if (this._state === ProgressPartState.Ended || this._state === ProgressPartState.Cancelled) {
			return;
		}
		this._state = state;

		if (state === ProgressPartState.Cancelled && notifyServer) {
			this.notifyServerCancelled();
		}

		this.cleanup();

		if (this._uiResolve !== undefined) {
			const resolve = this._uiResolve;
			this._uiResolve = undefined;
			resolve();
		}
		this._uiPromise = undefined;

		// Notify the owning feature exactly once so it can remove the part from
		// its active set (including cancellations, which previously leaked).
		this._doneCallback?.(this);
	}

	private notifyServerCancelled(): void {
		if (this._cancelNotificationSent) {
			return;
		}
		this._cancelNotificationSent = true;
		try {
			// The context types sendNotification as void; the real client returns a
			// promise. Swallow a failed write (closed/disposed connection) so the
			// local UI cleanup is never blocked by a best-effort notification.
			const result: unknown = this._client.sendNotification(WorkDoneProgressCancelNotification.type, { token: this._token });
			if (Is.thenable(result)) {
				result.then(undefined, () => { /* cancellation notification is best-effort */ });
			}
		} catch {
			// The connection is closed or disposed.
		}
	}

	private cleanup(): void {
		if (this._lspProgressDisposable !== undefined) {
			this._lspProgressDisposable.dispose();
			this._lspProgressDisposable = undefined;
		}
		if (this._tokenDisposable !== undefined) {
			this._tokenDisposable.dispose();
			this._tokenDisposable = undefined;
		}
		this._progress = undefined;
		this._cancellationToken = undefined;
	}
}
