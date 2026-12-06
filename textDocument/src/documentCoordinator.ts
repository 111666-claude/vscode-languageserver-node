/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import {
	DocumentUri, Range, TextEdit, TextDocument, TextDocumentContentChangeEvent, Position
} from './main';

/**
 * A disposable resource. The interface is structurally compatible with the
 * `Disposable` type used by `vscode-jsonrpc` and `vscode-languageserver`.
 */
export interface Disposable {
	dispose(): void;
}

export namespace Disposable {
	/**
	 * A singleton disposable that does nothing.
	 */
	export const None: Disposable = Object.freeze({
		dispose(): void {
			// no-op
		}
	});

	/**
	 * Creates a disposable that invokes the provided cleanup function once.
	 */
	export function create(dispose: () => void): Disposable {
		let disposed = false;
		return {
			dispose(): void {
				if (disposed) {
					return;
				}
				disposed = true;
				dispose();
			}
		};
	}
}

/**
 * An event emitter function. Subscribing returns a {@link Disposable} that
 * removes the listener.
 */
export type Event<T> = (listener: (event: T) => void) => Disposable;

class Emitter<T> {
	private _listeners: Array<(event: T) => void> | undefined = [];

	public get event(): Event<T> {
		return (listener: (event: T) => void): Disposable => this.subscribe(listener);
	}

	public subscribe(listener: (event: T) => void): Disposable {
		if (this._listeners === undefined) {
			return Disposable.None;
		}
		this._listeners.push(listener);
		let disposed = false;
		return Disposable.create(() => {
			if (disposed) {
				return;
			}
			disposed = true;
			const listeners = this._listeners;
			if (listeners !== undefined) {
				const index = listeners.indexOf(listener);
				if (index >= 0) {
					listeners.splice(index, 1);
				}
			}
		});
	}

	public fire(event: T): void {
		const listeners = this._listeners;
		if (listeners === undefined) {
			return;
		}
		// Dispatch against a snapshot so listeners that unsubscribe (or
		// subscribe) during dispatch do not corrupt the iteration.
		for (const listener of listeners.slice()) {
			if (listeners.indexOf(listener) !== -1) {
				listener(event);
			}
		}
	}

	public dispose(): void {
		this._listeners = undefined;
	}
}

/**
 * Minimal cancellation token used by the coordinator. It is structurally
 * compatible with the `CancellationToken` exposed by `vscode-jsonrpc`, so
 * tokens obtained from an LSP connection can be passed directly.
 */
export interface OperationCancellationToken {
	readonly isCancellationRequested: boolean;

	onCancellationRequested(listener: () => void): Disposable;
}

export namespace OperationCancellationToken {
	/**
	 * A token that is never cancelled and never fires.
	 */
	export const None: OperationCancellationToken = Object.freeze({
		isCancellationRequested: false,
		onCancellationRequested: (): Disposable => Disposable.None
	});

	/**
	 * A token that is already cancelled. Listeners are not retained; callers
	 * are expected to poll {@link OperationCancellationToken.isCancellationRequested}.
	 */
	export const Cancelled: OperationCancellationToken = Object.freeze({
		isCancellationRequested: true,
		onCancellationRequested: (): Disposable => Disposable.None
	});
}

class MutableOperationToken implements OperationCancellationToken {
	private _cancelled: boolean;
	private _listeners: Array<() => void> | undefined;

	public constructor(preCancelled: boolean = false) {
		this._cancelled = preCancelled;
		this._listeners = preCancelled ? undefined : [];
	}

	public get isCancellationRequested(): boolean {
		return this._cancelled;
	}

	public onCancellationRequested(listener: () => void): Disposable {
		if (this._cancelled || this._listeners === undefined) {
			// The token is already settled. Notify immediately so the caller
			// does not need an extra poll, and do not retain the listener.
			listener();
			return Disposable.None;
		}
		this._listeners.push(listener);
		let disposed = false;
		return Disposable.create(() => {
			if (disposed || this._listeners === undefined) {
				return;
			}
			disposed = true;
			const index = this._listeners.indexOf(listener);
			if (index >= 0) {
				this._listeners.splice(index, 1);
			}
		});
	}

	public cancel(): void {
		if (this._cancelled) {
			return;
		}
		this._cancelled = true;
		const listeners = this._listeners;
		this._listeners = undefined;
		if (listeners !== undefined) {
			for (const listener of listeners.slice()) {
				listener();
			}
		}
	}

	public dispose(): void {
		this._listeners = undefined;
	}
}

/**
 * Source for an {@link OperationCancellationToken}. `cancel` is idempotent.
 */
export class OperationCancellationTokenSource {
	private _token: MutableOperationToken | undefined;
	private _preCancelled: boolean = false;

	public get token(): OperationCancellationToken {
		if (this._token === undefined) {
			this._token = new MutableOperationToken(this._preCancelled);
		}
		return this._token;
	}

	public cancel(): void {
		if (this._token === undefined) {
			this._preCancelled = true;
		} else {
			this._token.cancel();
		}
	}

	public dispose(): void {
		if (this._token !== undefined) {
			this._token.dispose();
		}
	}
}

/**
 * The stable error codes surfaced by the coordinator. External callers should
 * branch on these codes rather than on error messages.
 */
export type DocumentCoordinatorErrorCode =
	| 'document-not-found'
	| 'revision-conflict'
	| 'invalid-request'
	| 'invalid-edit-range'
	| 'overlapping-edits'
	| 'operation-canceled'
	| 'coordinator-disposed'
	| 'operation-failed';

/**
 * Base class for all errors thrown or returned by the document coordinator.
 * The {@link code} is part of the stable external contract.
 */
export class DocumentCoordinatorError extends Error {
	public readonly code: DocumentCoordinatorErrorCode;
	public readonly uri: DocumentUri | undefined;

	public constructor(code: DocumentCoordinatorErrorCode, message: string, uri?: DocumentUri) {
		super(message);
		// The package compiles to ES5 where downleveled `class extends Error`
		// can leave the returned object on Error.prototype; restore the chain
		// so `instanceof` and cross-realm-style checks keep working.
		Object.setPrototypeOf(this, DocumentCoordinatorError.prototype);
		this.name = 'DocumentCoordinatorError';
		this.code = code;
		if (uri !== undefined) {
			this.uri = uri;
		}
	}
}

/**
 * No document is tracked for the requested URI.
 */
export class DocumentNotFoundError extends DocumentCoordinatorError {
	public constructor(uri: DocumentUri) {
		super('document-not-found', `No document is tracked for URI '${uri}'. Open or synchronize the document before validating the request.`, uri);
		Object.setPrototypeOf(this, DocumentNotFoundError.prototype);
		this.name = 'DocumentNotFoundError';
	}
}

/**
 * A request carried a revision (URI + version + content generation) that does
 * not match the revision currently tracked for the document. The caller must
 * discard the stale result and re-synchronize.
 */
export class DocumentRevisionConflictError extends DocumentCoordinatorError {
	public readonly expected: DocumentRevision;
	public readonly current: DocumentRevision | undefined;
	public readonly mismatch: RevisionMismatchReason | undefined;

	public constructor(
		uri: DocumentUri,
		expected: DocumentRevision,
		current: DocumentRevision | undefined,
		mismatch: RevisionMismatchReason | undefined
	) {
		super(
			'revision-conflict',
			`Document revision conflict for '${uri}': request expected ${formatRevision(expected)} but the tracked revision is ${current === undefined ? 'absent' : formatRevision(current)} (mismatch: ${mismatch === undefined ? 'unknown' : mismatch}). Re-synchronize the document and retry.`,
			uri
		);
		Object.setPrototypeOf(this, DocumentRevisionConflictError.prototype);
		this.name = 'DocumentRevisionConflictError';
		this.expected = expected;
		this.current = current;
		this.mismatch = mismatch;
	}
}

/**
 * The request itself is malformed (for example a non-array edit batch).
 */
export class InvalidRequestError extends DocumentCoordinatorError {
	public constructor(message: string, uri?: DocumentUri) {
		super('invalid-request', message, uri);
		Object.setPrototypeOf(this, InvalidRequestError.prototype);
		this.name = 'InvalidRequestError';
	}
}

/**
 * One edit in a batch references a range that is not well-formed or falls
 * outside the current document content.
 */
export class InvalidEditRangeError extends DocumentCoordinatorError {
	public readonly editIndex: number;
	public readonly rangeReason: string;

	public constructor(editIndex: number, reason: string, uri?: DocumentUri) {
		super('invalid-edit-range', `Invalid range in edit batch at index ${editIndex}: ${reason}. The whole batch was rejected and the document text was left unchanged.`, uri);
		Object.setPrototypeOf(this, InvalidEditRangeError.prototype);
		this.name = 'InvalidEditRangeError';
		this.editIndex = editIndex;
		this.rangeReason = reason;
	}
}

/**
 * Two or more edits in a batch overlap when applied to the same base text.
 * No edit of the batch is applied.
 */
export class OverlappingEditsError extends DocumentCoordinatorError {
	public readonly conflicts: readonly OverlapConflict[];

	public constructor(conflicts: readonly OverlapConflict[], uri?: DocumentUri) {
		const details = conflicts.map((conflict) => `edit ${conflict.editIndex} overlaps edit ${conflict.overlapsWith}`).join('; ');
		super('overlapping-edits', `Edit batch contains overlapping ranges (${details}). The whole batch was rejected and the document text was left unchanged.`, uri);
		Object.setPrototypeOf(this, OverlappingEditsError.prototype);
		this.name = 'OverlappingEditsError';
		this.conflicts = conflicts;
	}
}

/**
 * An operation was cancelled through its token or by closing/disposing the
 * coordinator. Cancellation is a terminal state; no result is committed.
 */
export class DocumentOperationCanceledError extends DocumentCoordinatorError {
	public constructor(uri?: DocumentUri, taskId?: string) {
		super(
			'operation-canceled',
			`Document operation${taskId !== undefined ? ` '${taskId}'` : ''}${uri !== undefined ? ` for '${uri}'` : ''} was canceled.`,
			uri
		);
		Object.setPrototypeOf(this, DocumentOperationCanceledError.prototype);
		this.name = 'DocumentOperationCanceledError';
	}
}

/**
 * An operation was started after the coordinator was disposed, or a queued
 * operation was rejected because disposal tore down the concurrency queue.
 */
export class CoordinatorDisposedError extends DocumentCoordinatorError {
	public constructor(uri?: DocumentUri, taskId?: string) {
		super(
			'coordinator-disposed',
			`DocumentCoordinator${taskId !== undefined ? ` operation '${taskId}'` : ''} has been disposed; no further document operations are accepted.`,
			uri
		);
		Object.setPrototypeOf(this, CoordinatorDisposedError.prototype);
		this.name = 'CoordinatorDisposedError';
	}
}

/**
 * The three-coordinate identity of a document state: its URI, the LSP
 * document version (which may jump under rapid editing) and the local content
 * generation (a monotonic counter advanced whenever the content actually
 * changes). A request is only valid when all three coordinates match the
 * tracked state.
 */
export interface DocumentRevision {
	readonly uri: DocumentUri;
	readonly version: number;
	readonly generation: number;
}

export type RevisionMismatchReason = 'missing' | 'uri' | 'version' | 'generation';

export interface RevisionValidation {
	readonly valid: boolean;
	readonly mismatch?: RevisionMismatchReason;
	readonly expected: DocumentRevision;
	readonly current?: DocumentRevision;
}

/**
 * Validates a request revision against the revision currently tracked for a
 * document. All three coordinates must match.
 */
export function validateRevision(expected: DocumentRevision, current: DocumentRevision | undefined): RevisionValidation {
	if (current === undefined) {
		return { valid: false, mismatch: 'missing', expected };
	}
	if (expected.uri !== current.uri) {
		return { valid: false, mismatch: 'uri', expected, current };
	}
	if (expected.version !== current.version) {
		return { valid: false, mismatch: 'version', expected, current };
	}
	if (expected.generation !== current.generation) {
		return { valid: false, mismatch: 'generation', expected, current };
	}
	return { valid: true, expected, current };
}

/**
 * Compares two revisions for equality across all three coordinates.
 */
export function revisionEquals(a: DocumentRevision | undefined, b: DocumentRevision | undefined): boolean {
	return a !== undefined && b !== undefined &&
		a.uri === b.uri && a.version === b.version && a.generation === b.generation;
}

/**
 * Creates a frozen {@link DocumentRevision}.
 */
export function createRevision(uri: DocumentUri, version: number, generation: number): DocumentRevision {
	return Object.freeze({ uri, version, generation });
}

function formatRevision(revision: DocumentRevision): string {
	return `{ uri: '${revision.uri}', version: ${revision.version}, generation: ${revision.generation} }`;
}

function comparePositions(a: Position, b: Position): number {
	if (a.line !== b.line) {
		return a.line - b.line;
	}
	return a.character - b.character;
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function validateEndpoint(document: TextDocument, position: unknown, editIndex: number, endpoint: 'start' | 'end'): Position {
	if (position === null || typeof position !== 'object') {
		throw new InvalidEditRangeError(editIndex, `${endpoint} position must be an object with non-negative integer 'line' and 'character'`);
	}
	const candidate = position as { line?: unknown; character?: unknown };
	if (!isNonNegativeInteger(candidate.line)) {
		throw new InvalidEditRangeError(editIndex, `${endpoint}.line must be a non-negative integer`);
	}
	if (!isNonNegativeInteger(candidate.character)) {
		throw new InvalidEditRangeError(editIndex, `${endpoint}.character must be a non-negative integer`);
	}
	const line = candidate.line;
	const character = candidate.character;
	const lineCount = document.lineCount;
	if (line > lineCount) {
		throw new InvalidEditRangeError(editIndex, `range ${endpoint} line ${line} is beyond the document line count ${lineCount}`);
	}
	if (line === lineCount) {
		// The position one line past the last line is only valid at character 0
		// (the canonical end-of-document position).
		if (character !== 0) {
			throw new InvalidEditRangeError(editIndex, `range ${endpoint} character ${character} on the line after the end of the document must be 0`);
		}
		return { line, character };
	}
	const lineStartOffset = document.offsetAt({ line, character: 0 });
	const nextLineStartOffset = document.offsetAt({ line: line + 1, character: 0 });
	const lineSpan = nextLineStartOffset - lineStartOffset;
	if (character > lineSpan) {
		throw new InvalidEditRangeError(editIndex, `range ${endpoint} character ${character} exceeds the span of line ${line} (${lineSpan} UTF-16 units including the line ending)`);
	}
	return { line, character };
}

/**
 * A single edit after normalization and offset resolution, retaining its
 * original index in the batch.
 */
export interface PlannedEdit {
	readonly index: number;
	readonly edit: TextEdit;
	readonly startOffset: number;
	readonly endOffset: number;
}

/**
 * The result of validating and planning an entire edit batch.
 */
export interface EditBatchPlan {
	/**
	 * The edits in application order (sorted by start position, with stable
	 * ordering for equal starts).
	 */
	readonly edits: readonly PlannedEdit[];

	/**
	 * The text that would result from applying the batch to the document.
	 * Computing it is a pure operation; the document is not mutated.
	 */
	readonly resultingText: string;
}

/**
 * Describes a detected overlap between two edits of the same batch.
 */
export interface OverlapConflict {
	/**
	 * Original index of the edit whose start falls inside an earlier edit.
	 */
	readonly editIndex: number;

	/**
	 * Original index of the edit whose range contains that start.
	 */
	readonly overlapsWith: number;
}

/**
 * Validates an entire edit batch against a document before any edit is
 * applied:
 *
 * - every range must be well-formed and within the current content;
 * - reversed ranges are normalized (start/end swapped), matching
 *   {@link TextDocument.applyEdits};
 * - ranges must not overlap each other;
 * - the resulting text is computed with the same algorithm as
 *   {@link TextDocument.applyEdits}.
 *
 * Any failure throws a {@link DocumentCoordinatorError} subclass. The document
 * passed in is never mutated.
 */
export function planEditBatch(document: TextDocument, edits: readonly TextEdit[]): EditBatchPlan {
	if (!Array.isArray(edits)) {
		throw new InvalidRequestError('Edit batch must be an array of TextEdit objects');
	}

	const planned: PlannedEdit[] = [];
	for (let index = 0; index < edits.length; index++) {
		const edit = edits[index];
		if (edit === null || typeof edit !== 'object' || edit.range === undefined || edit.range === null) {
			throw new InvalidEditRangeError(index, 'edit is missing a range');
		}
		if (typeof edit.newText !== 'string') {
			throw new InvalidEditRangeError(index, `edit 'newText' must be a string`);
		}

		const rawStart = validateEndpoint(document, edit.range.start, index, 'start');
		const rawEnd = validateEndpoint(document, edit.range.end, index, 'end');
		let start = rawStart;
		let end = rawEnd;
		if (comparePositions(start, end) > 0) {
			start = rawEnd;
			end = rawStart;
		}
		const normalizedRange: Range = (start === edit.range.start && end === edit.range.end)
			? edit.range
			: { start, end };
		const normalizedEdit: TextEdit = (normalizedRange === edit.range)
			? edit
			: { range: normalizedRange, newText: edit.newText };

		planned.push({
			index,
			edit: normalizedEdit,
			startOffset: document.offsetAt(start),
			endOffset: document.offsetAt(end)
		});
	}

	// Same ordering as TextDocument.applyEdits: by start line then character,
	// with the original index as a stable tie-breaker for equal starts.
	planned.sort((a, b) => {
		const byLine = a.edit.range.start.line - b.edit.range.start.line;
		if (byLine !== 0) {
			return byLine;
		}
		const byCharacter = a.edit.range.start.character - b.edit.range.start.character;
		if (byCharacter !== 0) {
			return byCharacter;
		}
		return a.index - b.index;
	});

	const conflicts: OverlapConflict[] = [];
	let lastModifiedOffset = 0;
	let previous: PlannedEdit | undefined;
	for (const current of planned) {
		if (current.startOffset < lastModifiedOffset) {
			conflicts.push({
				editIndex: current.index,
				overlapsWith: previous === undefined ? -1 : previous.index
			});
		}
		lastModifiedOffset = current.endOffset;
		previous = current;
	}
	if (conflicts.length > 0) {
		throw new OverlappingEditsError(conflicts);
	}

	// Pure oracle using the library's own application algorithm. After the
	// validation above this is expected to succeed; calling it here also
	// yields the exact committed text.
	const resultingText = TextDocument.applyEdits(document, edits.slice());
	return { edits: planned, resultingText };
}

/**
 * An immutable-ish snapshot of a tracked document exposed to callers.
 */
export interface DocumentState {
	readonly uri: DocumentUri;
	readonly languageId: string;
	readonly revision: DocumentRevision;
	readonly document: TextDocument;
}

interface MutableDocumentState extends DocumentState {
	revision: DocumentRevision;
}

/**
 * URI-keyed store of tracked documents. All state is instance-scoped; the
 * store holds no module-level or global resources.
 */
export class DocumentRevisionStore {
	private readonly _documents = new Map<DocumentUri, MutableDocumentState>();

	/**
	 * Creates and tracks a document at its initial revision (generation 0).
	 * A previous state for the same URI is replaced.
	 */
	public open(uri: DocumentUri, languageId: string, version: number, content: string): DocumentState {
		const document = TextDocument.create(uri, languageId, version, content);
		const state: MutableDocumentState = {
			uri,
			languageId,
			document,
			revision: createRevision(uri, version, 0)
		};
		this._documents.set(uri, state);
		return state;
	}

	public get(uri: DocumentUri): DocumentState | undefined {
		return this._documents.get(uri);
	}

	public has(uri: DocumentUri): boolean {
		return this._documents.has(uri);
	}

	public uris(): DocumentUri[] {
		return Array.from(this._documents.keys());
	}

	public revision(uri: DocumentUri): DocumentRevision | undefined {
		return this._documents.get(uri)?.revision;
	}

	/**
	 * Applies an incremental or full content-change batch using the same
	 * {@link TextDocument.update} semantics as the rest of the LSP stack. An
	 * empty change array is a compatibility no-op (matching
	 * `TextDocuments`); the content generation advances exactly when the
	 * content actually changes.
	 */
	public sync(uri: DocumentUri, changes: TextDocumentContentChangeEvent[], version: number): DocumentState {
		const state = this._documents.get(uri);
		if (state === undefined) {
			throw new DocumentNotFoundError(uri);
		}
		if (!Array.isArray(changes)) {
			throw new InvalidRequestError('Content changes must be an array of TextDocumentContentChangeEvent', uri);
		}
		if (changes.length === 0) {
			return state;
		}
		const previousText = state.document.getText();
		TextDocument.update(state.document, changes, version);
		const nextText = state.document.getText();
		const generation = state.revision.generation + (previousText === nextText ? 0 : 1);
		state.revision = createRevision(uri, version, generation);
		return state;
	}

	/**
	 * Commits text produced by a validated edit batch as a single full-content
	 * update. The generation advances when the committed text differs.
	 */
	public commitFullText(uri: DocumentUri, text: string, version: number): DocumentState {
		const state = this._documents.get(uri);
		if (state === undefined) {
			throw new DocumentNotFoundError(uri);
		}
		const previousText = state.document.getText();
		TextDocument.update(state.document, [{ text }], version);
		const nextText = state.document.getText();
		const generation = state.revision.generation + (previousText === nextText ? 0 : 1);
		state.revision = createRevision(uri, version, generation);
		return state;
	}

	/**
	 * Removes a document from the store. Returns the removed state or
	 * `undefined` when the URI was not tracked.
	 */
	public close(uri: DocumentUri): DocumentState | undefined {
		const state = this._documents.get(uri);
		if (state === undefined) {
			return undefined;
		}
		this._documents.delete(uri);
		return state;
	}

	/**
	 * Removes every tracked document.
	 */
	public clear(): void {
		this._documents.clear();
	}
}

/**
 * Bounds the number of asynchronous revisioned operations running at once.
 * Queued operations can be cancelled while waiting; disposal rejects all
 * queued acquisitions.
 */
class ConcurrencyLimiter {
	private readonly _maxConcurrency: number;
	private _active = 0;
	private readonly _queue: Array<QueuedAcquisition> = [];
	private _disposed = false;

	public constructor(maxConcurrency: number) {
		const normalized = Number.isFinite(maxConcurrency) ? Math.floor(maxConcurrency) : 1;
		this._maxConcurrency = Math.max(1, normalized);
	}

	public get maxConcurrency(): number {
		return this._maxConcurrency;
	}

	public get activeCount(): number {
		return this._active;
	}

	public get queuedCount(): number {
		return this._queue.length;
	}

	public acquire(token?: OperationCancellationToken): Promise<() => void> {
		if (this._disposed) {
			return Promise.reject(new CoordinatorDisposedError());
		}
		if (token !== undefined && token.isCancellationRequested) {
			return Promise.reject(new DocumentOperationCanceledError());
		}
		if (this._active < this._maxConcurrency) {
			this._active += 1;
			return Promise.resolve(this.createRelease());
		}
		return new Promise<() => void>((resolve, reject) => {
			const entry: QueuedAcquisition = { resolve, reject, subscription: undefined };
			if (token !== undefined) {
				entry.subscription = token.onCancellationRequested(() => {
					const index = this._queue.indexOf(entry);
					if (index >= 0) {
						this._queue.splice(index, 1);
						reject(new DocumentOperationCanceledError());
					}
				});
			}
			this._queue.push(entry);
		});
	}

	private createRelease(): () => void {
		let released = false;
		return (): void => {
			if (released) {
				return;
			}
			released = true;
			this._active -= 1;
			this.pump();
		};
	}

	private pump(): void {
		while (!this._disposed && this._active < this._maxConcurrency && this._queue.length > 0) {
			const entry = this._queue.shift();
			if (entry === undefined) {
				break;
			}
			if (entry.subscription !== undefined) {
				entry.subscription.dispose();
			}
			this._active += 1;
			entry.resolve(this.createRelease());
		}
	}

	public dispose(): void {
		this._disposed = true;
		const pending = this._queue.splice(0, this._queue.length);
		for (const entry of pending) {
			if (entry.subscription !== undefined) {
				entry.subscription.dispose();
			}
			entry.reject(new CoordinatorDisposedError());
		}
	}
}

interface QueuedAcquisition {
	readonly resolve: (release: () => void) => void;
	readonly reject: (error: Error) => void;
	subscription: Disposable | undefined;
}

/**
 * Observable terminal status of a tracked operation. Every task reaches exactly
 * one terminal status; the first transition wins.
 */
export type TaskTerminalStatus = 'succeeded' | 'failed' | 'canceled';

export type TaskLifecycleStatus = 'pending' | TaskTerminalStatus;

export type TaskKind = 'edit-batch' | 'revisioned-operation' | 'diagnostics';

/**
 * A checkable record of an operation and its unique terminal state. Records
 * are retained by the coordinator even after disposal so that terminal states
 * can still be inspected.
 */
export interface TaskRecord {
	readonly id: string;
	readonly kind: TaskKind;
	readonly uri: DocumentUri;
	readonly status: TaskLifecycleStatus;
	readonly createdAt: number;
	readonly settledAt?: number;
	readonly errorCode?: DocumentCoordinatorErrorCode;
	readonly stale?: boolean;
}

interface MutableTaskRecord extends TaskRecord {
	status: TaskLifecycleStatus;
	settledAt?: number;
	errorCode?: DocumentCoordinatorErrorCode;
	stale?: boolean;
}

/**
 * Why a re-synchronization was requested.
 */
export type ResyncReason = 'stale-result' | 'revision-conflict' | 'document-not-found' | 'coordinator-disposed';

/**
 * Payload delivered to the resync handler. Consumers should re-fetch the
 * document (full sync) when this is received.
 */
export interface ResyncRequest {
	readonly uri: DocumentUri;
	readonly reason: ResyncReason;
	readonly taskId?: string;
	readonly expected?: DocumentRevision;
	readonly current?: DocumentRevision;
	readonly message: string;
}

/**
 * A diagnostic-like value. The coordinator only needs the range (to guard that
 * diagnostics were computed against the committed revision); the remaining
 * LSP diagnostic fields are carried through opaquely.
 */
export interface DiagnosticLike {
	readonly range: Range;
	readonly message?: string;
	readonly severity?: number;
	readonly source?: string;
	readonly code?: number | string;
	readonly [key: string]: unknown;
}

/**
 * Event fired when diagnostics are committed for a current revision.
 */
export interface DiagnosticsEvent {
	readonly uri: DocumentUri;
	readonly revision: DocumentRevision;
	readonly diagnostics: readonly DiagnosticLike[];
}

/**
 * Produces diagnostics for a document snapshot at the request's base
 * revision. The provider receives an immutable snapshot, so later edits to
 * the tracked document cannot change the text the provider sees.
 */
export type DiagnosticProvider = (
	document: TextDocument,
	token: OperationCancellationToken
) => Promise<readonly DiagnosticLike[]> | readonly DiagnosticLike[];

/**
 * Context handed to a revisioned operation.
 */
export interface RevisionedOperationContext {
	/**
	 * A snapshot of the document at the request's base revision.
	 */
	readonly document: TextDocument;
	readonly revision: DocumentRevision;
	readonly token: OperationCancellationToken;
}

/**
 * Request for a revision-guarded asynchronous operation.
 */
export interface RevisionedOperationRequest<T> {
	readonly uri: DocumentUri;
	/**
	 * The revision the operation was computed against. This is validated on
	 * admission and again before the result is committed.
	 */
	readonly base: DocumentRevision;
	readonly operation: (context: RevisionedOperationContext) => Promise<T> | T;
	/**
	 * Optional commit step invoked only when the revision is still current and
	 * the operation was not cancelled. For diagnostics this publishes them.
	 */
	readonly commit?: (value: T, context: CommitContext) => Promise<void> | void;
	readonly token?: OperationCancellationToken;
}

export interface CommitContext {
	readonly revision: DocumentRevision;
	readonly token: OperationCancellationToken;
}

export type RevisionedOperationResult<T> =
	| { readonly status: 'succeeded'; readonly taskId: string; readonly value: T; readonly revision: DocumentRevision }
	| {
		readonly status: 'failed';
		readonly taskId: string;
		readonly error: Error;
		readonly stale: boolean;
		readonly expected?: DocumentRevision;
		readonly current?: DocumentRevision;
	}
	| { readonly status: 'canceled'; readonly taskId: string };

/**
 * Request to publish diagnostics through the coordinator.
 */
export interface DiagnosticPublicationRequest {
	readonly uri: DocumentUri;
	readonly base: DocumentRevision;
	readonly token?: OperationCancellationToken;
	/**
	 * Optional sink for the diagnostics. When omitted, the coordinator's
	 * {@link DocumentCoordinator.onDiagnostics} event is fired.
	 */
	readonly publish?: (diagnostics: readonly DiagnosticLike[], revision: DocumentRevision) => Promise<void> | void;
}

export type DiagnosticPublicationResult =
	| { readonly status: 'succeeded'; readonly taskId: string; readonly revision: DocumentRevision; readonly diagnostics: readonly DiagnosticLike[] }
	| { readonly status: 'failed'; readonly taskId: string; readonly error: DocumentCoordinatorError; readonly stale: boolean }
	| { readonly status: 'canceled'; readonly taskId: string };

/**
 * Request to atomically apply a batch of edits.
 */
export interface EditBatchRequest {
	readonly uri: DocumentUri;
	/**
	 * The revision the batch was computed against. Must match the tracked
	 * revision exactly (URI, version and content generation).
	 */
	readonly base: DocumentRevision;
	readonly edits: readonly TextEdit[];
	/**
	 * Version to assign to the document after committing. Defaults to
	 * `base.version + 1`.
	 */
	readonly version?: number;
	readonly token?: OperationCancellationToken;
}

export type EditBatchResult =
	| {
		readonly status: 'succeeded';
		readonly taskId: string;
		readonly uri: DocumentUri;
		readonly revision: DocumentRevision;
		readonly text: string;
		readonly appliedEditCount: number;
	}
	| {
		readonly status: 'failed';
		readonly taskId: string;
		readonly uri: DocumentUri;
		/**
		 * `true` when the batch was rejected because of a revision/range/
		 * overlap conflict; the original text is preserved.
		 */
		readonly conflict: boolean;
		readonly error: DocumentCoordinatorError;
		readonly expected?: DocumentRevision;
		readonly current?: DocumentRevision;
	}
	| { readonly status: 'canceled'; readonly taskId: string; readonly uri: DocumentUri };

/**
 * Options for {@link DocumentCoordinator}.
 */
export interface DocumentCoordinatorOptions {
	/**
	 * Maximum number of asynchronous revisioned operations running
	 * concurrently. Defaults to 4; values below 1 are normalized to 1.
	 */
	readonly maxConcurrency?: number;

	/**
	 * Called when a stale result, revision conflict or missing document is
	 * detected. Use this to trigger a full re-synchronization with the client.
	 */
	readonly onResyncRequested?: (request: ResyncRequest) => void;

	/**
	 * Called when diagnostics are committed for a current revision.
	 */
	readonly onDiagnostics?: (event: DiagnosticsEvent) => void;

	/**
	 * Called whenever a tracked task reaches its unique terminal state.
	 */
	readonly onTaskTerminal?: (record: TaskRecord) => void;
}

interface ActiveOperation {
	readonly id: string;
	readonly uri: DocumentUri;
	readonly source: OperationCancellationTokenSource;
}

function toCoordinatorError(error: unknown, uri?: DocumentUri): DocumentCoordinatorError {
	if (error instanceof DocumentCoordinatorError) {
		return error;
	}
	const message = error instanceof Error ? error.message : String(error);
	return new DocumentCoordinatorError('operation-failed', message.length > 0 ? message : 'Document operation failed', uri);
}

/**
 * Runs `operation` but rejects with {@link DocumentOperationCanceledError} as
 * soon as the token is cancelled. The underlying operation promise is not
 * cancelled (JavaScript cannot cancel arbitrary work), but its result is
 * never observed by the caller once cancellation wins.
 */
async function raceWithCancellation<T>(
	operation: () => Promise<T> | T,
	token: OperationCancellationToken
): Promise<T> {
	if (token.isCancellationRequested) {
		throw new DocumentOperationCanceledError();
	}
	let rejectCancellation: (error: Error) => void = () => {
		// assigned by the Promise executor below
	};
	const cancellationPromise = new Promise<never>((_resolve, reject) => {
		rejectCancellation = reject;
	});
	const subscription = token.onCancellationRequested(() => {
		rejectCancellation(new DocumentOperationCanceledError());
	});
	try {
		return await Promise.race([Promise.resolve().then(operation), cancellationPromise]);
	} finally {
		subscription.dispose();
	}
}

/**
 * A revision-aware document coordinator.
 *
 * It ties together three guarantees:
 *
 * 1. Every request is validated against the document URI, LSP version and
 *    local content generation. Results computed against an older revision are
 *    discarded and a re-synchronization is requested.
 * 2. Edit batches are fully validated (ranges and non-overlap) before any
 *    mutation; a rejected batch leaves the original text untouched and returns
 *    a typed conflict.
 * 3. Asynchronous work runs under a bounded concurrency limit and is tied to
 *    cancellable tasks. {@link dispose} (and {@link closeDocument}) cancels
 *    all related work and tears down listeners and queues; terminal task
 *    records remain inspectable.
 *
 * The class is platform-independent and has no runtime dependencies beyond
 * `vscode-languageserver-textdocument` itself.
 */
export class DocumentCoordinator implements Disposable {
	private readonly _store = new DocumentRevisionStore();
	private readonly _resyncEmitter = new Emitter<ResyncRequest>();
	private readonly _diagnosticsEmitter = new Emitter<DiagnosticsEvent>();
	private readonly _terminalEmitter = new Emitter<TaskRecord>();
	private readonly _limiter: ConcurrencyLimiter;
	private readonly _tasks = new Map<string, MutableTaskRecord>();
	private readonly _activeOperations = new Set<ActiveOperation>();
	private _taskSequence = 0;
	private _staleDiscardedCount = 0;
	private _disposed = false;

	public constructor(options: DocumentCoordinatorOptions = {}) {
		this._limiter = new ConcurrencyLimiter(options.maxConcurrency ?? 4);
		if (options.onResyncRequested !== undefined) {
			this._resyncEmitter.event(options.onResyncRequested);
		}
		if (options.onDiagnostics !== undefined) {
			this._diagnosticsEmitter.event(options.onDiagnostics);
		}
		if (options.onTaskTerminal !== undefined) {
			this._terminalEmitter.event(options.onTaskTerminal);
		}
	}

	/**
	 * Fires when a stale result, revision conflict or missing document is
	 * detected. Listeners should request a full re-sync.
	 */
	public get onResyncRequested(): Event<ResyncRequest> {
		return this._resyncEmitter.event;
	}

	/**
	 * Fires when diagnostics are committed for a still-current revision.
	 * Stale diagnostic sets are never emitted.
	 */
	public get onDiagnostics(): Event<DiagnosticsEvent> {
		return this._diagnosticsEmitter.event;
	}

	/**
	 * Fires once per task when it reaches its terminal state.
	 */
	public get onTaskTerminal(): Event<TaskRecord> {
		return this._terminalEmitter.event;
	}

	/** Whether {@link dispose} has been called. */
	public get isDisposed(): boolean {
		return this._disposed;
	}

	/** The configured maximum number of concurrent asynchronous operations. */
	public get maxConcurrency(): number {
		return this._limiter.maxConcurrency;
	}

	/** Number of asynchronous operations currently executing. */
	public get activeOperationCount(): number {
		return this._limiter.activeCount;
	}

	/** Number of asynchronous operations waiting for a concurrency slot. */
	public get queuedOperationCount(): number {
		return this._limiter.queuedCount;
	}

	/** Number of async results discarded because their revision went stale. */
	public get staleDiscardedCount(): number {
		return this._staleDiscardedCount;
	}

	/**
	 * Opens (or re-opens) a document at the given initial version and content.
	 * The initial content generation is 0.
	 */
	public openDocument(uri: DocumentUri, languageId: string, version: number, content: string): DocumentState {
		this.throwIfDisposed(uri);
		return this._store.open(uri, languageId, version, content);
	}

	/**
	 * Applies a normal incremental or full content-change batch. An empty
	 * change array is a compatibility no-op (matching `TextDocuments`), as is
	 * a batch that leaves the content unchanged; the generation advances only
	 * when content changes.
	 */
	public syncDocument(uri: DocumentUri, changes: TextDocumentContentChangeEvent[], version: number): DocumentState {
		this.throwIfDisposed(uri);
		return this._store.sync(uri, changes, version);
	}

	/**
	 * Closes a document and cancels every in-flight operation for its URI.
	 * Late results for the URI are dropped. Returns the removed state.
	 */
	public closeDocument(uri: DocumentUri): DocumentState | undefined {
		const closed = this._store.close(uri);
		this._activeOperations.forEach((operation) => {
			if (operation.uri === uri) {
				operation.source.cancel();
			}
		});
		return closed;
	}

	/** Returns the tracked state for a URI, or `undefined`. */
	public getDocument(uri: DocumentUri): DocumentState | undefined {
		return this._store.get(uri);
	}

	/** Returns whether a document is tracked for the URI. */
	public hasDocument(uri: DocumentUri): boolean {
		return this._store.has(uri);
	}

	/** Returns the current revision for a URI, or `undefined`. */
	public revisionOf(uri: DocumentUri): DocumentRevision | undefined {
		return this._store.revision(uri);
	}

	/** Returns all tracked document URIs. */
	public documentUris(): DocumentUri[] {
		return this._store.uris();
	}

	/** Returns the checkable terminal record for a task id. */
	public getTask(taskId: string): TaskRecord | undefined {
		return this._tasks.get(taskId);
	}

	/** Returns all task records, including terminal ones (ledger). */
	public taskRecords(): readonly TaskRecord[] {
		return Array.from(this._tasks.values());
	}

	/**
	 * Atomically validates and applies a batch of edits.
	 *
	 * The request revision is checked first; the whole batch is then validated
	 * (ranges and overlap). Only after every check passes is the text
	 * committed. On any conflict the original document text is preserved and
	 * the returned result has `status: 'failed'` with `conflict: true`.
	 * An empty edit batch succeeds as a no-op without advancing the generation.
	 */
	public async applyEditBatch(request: EditBatchRequest): Promise<EditBatchResult> {
		const task = this.createTask('edit-batch', request.uri);
		if (this._disposed) {
			const error = new CoordinatorDisposedError(request.uri, task.id);
			this.settleRecord(task, 'failed', { errorCode: error.code });
			return { status: 'failed', taskId: task.id, uri: request.uri, conflict: false, error };
		}

		const token = request.token ?? OperationCancellationToken.None;
		if (token.isCancellationRequested) {
			this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
			return { status: 'canceled', taskId: task.id, uri: request.uri };
		}

		const state = this._store.get(request.uri);
		const validation = validateRevision(request.base, state === undefined ? undefined : state.revision);
		if (state === undefined || !validation.valid) {
			const error = state === undefined
				? new DocumentNotFoundError(request.uri)
				: new DocumentRevisionConflictError(request.uri, request.base, state.revision, validation.mismatch);
			this.emitResync(
				request.uri,
				state === undefined ? 'document-not-found' : 'revision-conflict',
				task.id,
				request.base,
				state === undefined ? undefined : state.revision,
				error.message
			);
			this.settleRecord(task, 'failed', { errorCode: error.code });
			return {
				status: 'failed',
				taskId: task.id,
				uri: request.uri,
				conflict: true,
				error,
				expected: request.base,
				current: state === undefined ? undefined : state.revision
			};
		}

		// Empty batch: compatible no-op. No range validation, no mutation and
		// no generation advance.
		if (request.edits.length === 0) {
			this.settleRecord(task, 'succeeded');
			return {
				status: 'succeeded',
				taskId: task.id,
				uri: request.uri,
				revision: state.revision,
				text: state.document.getText(),
				appliedEditCount: 0
			};
		}

		let plan: EditBatchPlan;
		try {
			plan = planEditBatch(state.document, request.edits);
		} catch (error) {
			const coordinatorError = toCoordinatorError(error, request.uri);
			this.settleRecord(task, 'failed', { errorCode: coordinatorError.code });
			return {
				status: 'failed',
				taskId: task.id,
				uri: request.uri,
				conflict: true,
				error: coordinatorError,
				expected: request.base,
				current: state.revision
			};
		}

		if (token.isCancellationRequested) {
			this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
			return { status: 'canceled', taskId: task.id, uri: request.uri };
		}

		const newVersion = request.version !== undefined ? request.version : request.base.version + 1;
		const committed = this._store.commitFullText(request.uri, plan.resultingText, newVersion);
		this.settleRecord(task, 'succeeded');
		return {
			status: 'succeeded',
			taskId: task.id,
			uri: request.uri,
			revision: committed.revision,
			text: committed.document.getText(),
			appliedEditCount: plan.edits.length
		};
	}

	/**
	 * Runs an asynchronous operation against a revision-guarded document
	 * snapshot. The request revision is validated on admission and the result
	 * is re-validated against the current revision before {@link RevisionedOperationRequest.commit}
	 * runs. A stale result is discarded (the commit step never runs), counted
	 * and reported through {@link DocumentCoordinator.onResyncRequested}.
	 *
	 * Execution is bounded by {@link DocumentCoordinatorOptions.maxConcurrency}
	 * and can be cancelled through the request token or by closing/disposing.
	 */
	public async runRevisioned<T>(request: RevisionedOperationRequest<T>): Promise<RevisionedOperationResult<T>> {
		const task = this.createTask('revisioned-operation', request.uri);
		if (this._disposed) {
			const error = new CoordinatorDisposedError(request.uri, task.id);
			this.settleRecord(task, 'failed', { errorCode: error.code });
			return { status: 'failed', taskId: task.id, error, stale: false };
		}

		const state = this._store.get(request.uri);
		const admission = validateRevision(request.base, state === undefined ? undefined : state.revision);
		if (state === undefined || !admission.valid) {
			const error = state === undefined
				? new DocumentNotFoundError(request.uri)
				: new DocumentRevisionConflictError(request.uri, request.base, state.revision, admission.mismatch);
			this.emitResync(
				request.uri,
				state === undefined ? 'document-not-found' : 'revision-conflict',
				task.id,
				request.base,
				state === undefined ? undefined : state.revision,
				error.message
			);
			this.settleRecord(task, 'failed', { errorCode: error.code });
			return {
				status: 'failed',
				taskId: task.id,
				error,
				stale: false,
				expected: request.base,
				current: state === undefined ? undefined : state.revision
			};
		}

		const source = new OperationCancellationTokenSource();
		const unlinkExternal = this.linkToken(request.token ?? OperationCancellationToken.None, source);
		const activeOperation: ActiveOperation = { id: task.id, uri: request.uri, source };
		// Register before acquiring a slot so close/dispose can cancel work that
		// is still queued behind the concurrency limit.
		this._activeOperations.add(activeOperation);
		let release: (() => void) | undefined;

		try {
			if (source.token.isCancellationRequested) {
				this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
				return { status: 'canceled', taskId: task.id };
			}

			release = await this._limiter.acquire(source.token);

			// Give the operation a stable snapshot: the tracked document may be
			// updated by rapid edits while the provider is still running.
			const snapshot = TextDocument.create(
				state.uri,
				state.languageId,
				state.revision.version,
				state.document.getText()
			);
			const context: RevisionedOperationContext = {
				document: snapshot,
				revision: createRevision(state.revision.uri, state.revision.version, state.revision.generation),
				token: source.token
			};

			let value: T;
			try {
				value = await raceWithCancellation(() => request.operation(context), source.token);
			} catch (error) {
				if (source.token.isCancellationRequested || error instanceof DocumentOperationCanceledError) {
					this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
					return { status: 'canceled', taskId: task.id };
				}
				const coordinatorError = toCoordinatorError(error, request.uri);
				this.settleRecord(task, 'failed', { errorCode: coordinatorError.code });
				return { status: 'failed', taskId: task.id, error: coordinatorError, stale: false };
			}

			if (this._disposed || source.token.isCancellationRequested) {
				this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
				return { status: 'canceled', taskId: task.id };
			}

			const currentRevision = this._store.revision(request.uri);
			const commitCheck = validateRevision(request.base, currentRevision);
			if (currentRevision === undefined || !commitCheck.valid) {
				const error = new DocumentRevisionConflictError(
					request.uri,
					request.base,
					currentRevision,
					commitCheck.mismatch
				);
				this._staleDiscardedCount += 1;
				this.emitResync(
					request.uri,
					'stale-result',
					task.id,
					request.base,
					currentRevision,
					`Discarded a result computed against ${formatRevision(request.base)}; the document is now ${currentRevision === undefined ? 'absent' : formatRevision(currentRevision)}.`
				);
				this.settleRecord(task, 'failed', { errorCode: error.code, stale: true });
				return {
					status: 'failed',
					taskId: task.id,
					error,
					stale: true,
					expected: request.base,
					current: currentRevision
				};
			}

			if (request.commit !== undefined) {
				try {
					await request.commit(value, { revision: currentRevision, token: source.token });
				} catch (error) {
					if (source.token.isCancellationRequested) {
						this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
						return { status: 'canceled', taskId: task.id };
					}
					const coordinatorError = toCoordinatorError(error, request.uri);
					this.settleRecord(task, 'failed', { errorCode: coordinatorError.code });
					return { status: 'failed', taskId: task.id, error: coordinatorError, stale: false };
				}
			}

			this.settleRecord(task, 'succeeded');
			return { status: 'succeeded', taskId: task.id, value, revision: currentRevision };
		} catch (error) {
			// Acquisition failed (cancelled while queued or limiter disposed).
			if (this._disposed || source.token.isCancellationRequested || error instanceof DocumentOperationCanceledError) {
				this.settleRecord(task, 'canceled', { errorCode: 'operation-canceled' });
				return { status: 'canceled', taskId: task.id };
			}
			const coordinatorError = toCoordinatorError(error, request.uri);
			this.settleRecord(task, 'failed', { errorCode: coordinatorError.code });
			return { status: 'failed', taskId: task.id, error: coordinatorError, stale: false };
		} finally {
			this._activeOperations.delete(activeOperation);
			if (release !== undefined) {
				release();
			}
			unlinkExternal.dispose();
			source.dispose();
		}
	}

	/**
	 * Computes diagnostics for a revision and publishes them only if the
	 * document is still at that revision when the provider resolves. Stale
	 * diagnostic sets are discarded and trigger a resync request.
	 */
	public async publishDiagnostics(
		request: DiagnosticPublicationRequest,
		provider: DiagnosticProvider
	): Promise<DiagnosticPublicationResult> {
		const result = await this.runRevisioned<readonly DiagnosticLike[]>({
			uri: request.uri,
			base: request.base,
			token: request.token,
			operation: (context) => provider(context.document, context.token),
			commit: async (diagnostics, context) => {
				if (request.publish !== undefined) {
					await request.publish(diagnostics, context.revision);
				} else {
					this._diagnosticsEmitter.fire({ uri: request.uri, revision: context.revision, diagnostics });
				}
			}
		});

		if (result.status === 'succeeded') {
			return { status: 'succeeded', taskId: result.taskId, revision: result.revision, diagnostics: result.value };
		}
		if (result.status === 'canceled') {
			return { status: 'canceled', taskId: result.taskId };
		}
		const error = result.error instanceof DocumentCoordinatorError
			? result.error
			: new DocumentCoordinatorError('operation-failed', result.error.message, request.uri);
		return { status: 'failed', taskId: result.taskId, error, stale: result.stale };
	}

	/**
	 * Cancels every active operation and releases all listeners, queues and
	 * document caches. The method is idempotent; terminal task records are
	 * retained for inspection. After disposal, document mutations and new
	 * operations are rejected with a {@link CoordinatorDisposedError} outcome.
	 */
	public dispose(): void {
		if (this._disposed) {
			return;
		}
		this._disposed = true;

		this._activeOperations.forEach((operation) => {
			operation.source.cancel();
		});
		this._activeOperations.clear();
		this._limiter.dispose();

		// Synchronously settle anything still pending so the terminal ledger is
		// complete when dispose returns. Racing continuations use first-wins.
		this._tasks.forEach((record) => {
			this.settleRecord(record, 'canceled', { errorCode: 'operation-canceled' });
		});

		this._resyncEmitter.dispose();
		this._diagnosticsEmitter.dispose();
		this._terminalEmitter.dispose();
		this._store.clear();
	}

	private throwIfDisposed(uri?: DocumentUri): void {
		if (this._disposed) {
			throw new CoordinatorDisposedError(uri);
		}
	}

	private createTask(kind: TaskKind, uri: DocumentUri): MutableTaskRecord {
		this._taskSequence += 1;
		const record: MutableTaskRecord = {
			id: `document-op-${this._taskSequence}`,
			kind,
			uri,
			status: 'pending',
			createdAt: Date.now()
		};
		this._tasks.set(record.id, record);
		return record;
	}

	private settleRecord(
		record: MutableTaskRecord,
		status: TaskTerminalStatus,
		patch: { errorCode?: DocumentCoordinatorErrorCode; stale?: boolean } = {}
	): MutableTaskRecord {
		if (record.status === 'pending') {
			record.status = status;
			record.settledAt = Date.now();
			if (patch.errorCode !== undefined) {
				record.errorCode = patch.errorCode;
			}
			if (patch.stale !== undefined) {
				record.stale = patch.stale;
			}
			this._terminalEmitter.fire(record);
		}
		return record;
	}

	private emitResync(
		uri: DocumentUri,
		reason: ResyncReason,
		taskId: string,
		expected: DocumentRevision,
		current: DocumentRevision | undefined,
		message: string
	): void {
		const request: ResyncRequest = { uri, reason, taskId, expected, current, message };
		this._resyncEmitter.fire(request);
	}

	private linkToken(external: OperationCancellationToken, source: OperationCancellationTokenSource): Disposable {
		if (external.isCancellationRequested) {
			source.cancel();
			return Disposable.None;
		}
		const subscription = external.onCancellationRequested(() => {
			source.cancel();
		});
		return Disposable.create(() => {
			subscription.dispose();
		});
	}
}
