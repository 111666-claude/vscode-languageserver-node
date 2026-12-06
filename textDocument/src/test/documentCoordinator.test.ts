/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import { TextDocument } from '../main';
import { Positions as PositionHelper, Ranges as RangeHelper, TextEdits as TextEditHelper } from './helper';
import {
	DocumentCoordinator,
	DocumentRevisionStore,
	OperationCancellationTokenSource,
	planEditBatch,
	validateRevision,
	createRevision,
	DocumentNotFoundError,
	DocumentRevisionConflictError,
	InvalidEditRangeError,
	OverlappingEditsError,
	CoordinatorDisposedError,
	type DocumentRevision,
	type ResyncRequest,
	type TaskRecord,
	type DiagnosticLike,
	type DiagnosticsEvent,
	type OperationCancellationToken
} from '../documentCoordinator';

const URI = 'file:///uid1213/document.ts';

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function tick(): Promise<void> {
	return Promise.resolve();
}

async function flushMicrotasks(times: number = 5): Promise<void> {
	for (let i = 0; i < times; i += 1) {
		await tick();
	}
}

async function waitFor(predicate: () => boolean, maxIterations: number = 100000): Promise<void> {
	let iterations = 0;
	while (!predicate()) {
		if (iterations >= maxIterations) {
			throw new Error('Timed out waiting for condition');
		}
		iterations += 1;
		// Yield to the microtask queue so promise chains (operation start,
		// limiter acquisition) can advance.
		await tick();
	}
}

async function withCoordinator<T>(
	fn: (coordinator: DocumentCoordinator) => Promise<T> | T,
	options?: { maxConcurrency?: number }
): Promise<T> {
	const coordinator = new DocumentCoordinator(options);
	try {
		return await fn(coordinator);
	} finally {
		coordinator.dispose();
	}
}

function revisionOf(coordinator: DocumentCoordinator, uri: string = URI): DocumentRevision {
	const revision = coordinator.revisionOf(uri);
	assert.ok(revision !== undefined, `expected a revision for ${uri}`);
	return revision;
}

function range(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
	return RangeHelper.create(startLine, startCharacter, endLine, endCharacter);
}

function insert(line: number, character: number, text: string) {
	return TextEditHelper.insert(PositionHelper.create(line, character), text);
}

function replace(startLine: number, startCharacter: number, endLine: number, endCharacter: number, text: string) {
	return TextEditHelper.replace(range(startLine, startCharacter, endLine, endCharacter), text);
}

function recordTerminalEvents(coordinator: DocumentCoordinator): TaskRecord[] {
	const records: TaskRecord[] = [];
	coordinator.onTaskTerminal((record) => {
		records.push(record);
	});
	return records;
}

function recordResyncs(coordinator: DocumentCoordinator): ResyncRequest[] {
	const requests: ResyncRequest[] = [];
	coordinator.onResyncRequested((request) => {
		requests.push(request);
	});
	return requests;
}

suite('Document revision triple validation', () => {
	test('accepts a matching uri/version/generation', () => {
		const current = createRevision(URI, 3, 7);
		const result = validateRevision(createRevision(URI, 3, 7), current);
		assert.equal(result.valid, true);
		assert.equal(result.mismatch, undefined);
	});

	test('reports each mismatching coordinate', () => {
		const current = createRevision(URI, 3, 7);
		assert.equal(validateRevision(createRevision('file:///other.ts', 3, 7), current).mismatch, 'uri');
		assert.equal(validateRevision(createRevision(URI, 2, 7), current).mismatch, 'version');
		assert.equal(validateRevision(createRevision(URI, 3, 6), current).mismatch, 'generation');
		assert.equal(validateRevision(createRevision(URI, 3, 7), undefined).mismatch, 'missing');
	});

	test('revision equality compares all three coordinates', () => {
		const a = createRevision(URI, 1, 2);
		assert.equal(a === createRevision(URI, 1, 2), false); // frozen objects are distinct references
		assert.equal(validateRevision(a, createRevision(URI, 1, 2)).valid, true);
	});
});

suite('DocumentRevisionStore sync compatibility', () => {
	test('open starts at version 0 and generation 0', () => {
		const store = new DocumentRevisionStore();
		const state = store.open(URI, 'typescript', 0, 'abc');
		assert.deepStrictEqual(state.revision, { uri: URI, version: 0, generation: 0 });
		assert.equal(state.document.getText(), 'abc');
	});

	test('incremental sync applies the change and advances version and generation', () => {
		const store = new DocumentRevisionStore();
		store.open(URI, 'typescript', 0, '0123456789');
		const state = store.sync(URI, [{ range: range(0, 3, 0, 6), text: 'Hello' }], 1);
		assert.equal(state.document.getText(), '012Hello6789');
		assert.deepStrictEqual(state.revision, { uri: URI, version: 1, generation: 1 });
	});

	test('full sync replaces the whole content and advances generation', () => {
		const store = new DocumentRevisionStore();
		store.open(URI, 'typescript', 0, 'old content');
		const state = store.sync(URI, [{ text: 'new content' }], 2);
		assert.equal(state.document.getText(), 'new content');
		assert.deepStrictEqual(state.revision, { uri: URI, version: 2, generation: 1 });
	});

	test('an empty change batch is a compatibility no-op', () => {
		const store = new DocumentRevisionStore();
		const opened = store.open(URI, 'typescript', 0, 'abc');
		const state = store.sync(URI, [], 5);
		assert.equal(state, opened);
		assert.deepStrictEqual(state.revision, { uri: URI, version: 0, generation: 0 });
		assert.equal(state.document.getText(), 'abc');
	});

	test('a content-preserving change updates the version but not the generation', () => {
		const store = new DocumentRevisionStore();
		store.open(URI, 'typescript', 0, 'abc');
		const state = store.sync(URI, [{ range: range(0, 0, 0, 3), text: 'abc' }], 1);
		assert.equal(state.document.getText(), 'abc');
		assert.deepStrictEqual(state.revision, { uri: URI, version: 1, generation: 0 });
	});

	test('syncing an unknown uri throws DocumentNotFoundError', () => {
		const store = new DocumentRevisionStore();
		assert.throws(() => store.sync(URI, [{ text: 'x' }], 1), DocumentNotFoundError);
	});

	test('close removes the document and close of an unknown uri returns undefined', () => {
		const store = new DocumentRevisionStore();
		store.open(URI, 'typescript', 0, 'abc');
		const closed = store.close(URI);
		assert.ok(closed !== undefined);
		assert.equal(store.has(URI), false);
		assert.equal(store.close(URI), undefined);
	});
});

suite('Edit batch planning (whole-batch validation)', () => {
	function documentWith(content: string = '0123456789'): TextDocument {
		return TextDocument.create(URI, 'typescript', 0, content);
	}

	test('plans disjoint edits and computes the resulting text without mutating', () => {
		const document = documentWith();
		const plan = planEditBatch(document, [
			replace(0, 3, 0, 6, 'Hello'),
			replace(0, 6, 0, 9, 'World')
		]);
		assert.equal(plan.resultingText, '012HelloWorld9');
		assert.equal(plan.edits.length, 2);
		assert.equal(document.getText(), '0123456789');
	});

	test('rejects a line beyond the document', () => {
		assert.throws(
			() => planEditBatch(documentWith(), [insert(99, 0, 'x')]),
			(err: unknown) => err instanceof InvalidEditRangeError && err.code === 'invalid-edit-range'
		);
	});

	test('rejects negative and non-integer positions', () => {
		assert.throws(() => planEditBatch(documentWith(), [insert(-1, 0, 'x')]), InvalidEditRangeError);
		assert.throws(() => planEditBatch(documentWith(), [insert(0, 1.5, 'x')]), InvalidEditRangeError);
		assert.throws(() => planEditBatch(documentWith(), [
			{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: '2' as unknown as number } }, newText: 'x' }
		]), InvalidEditRangeError);
	});

	test('rejects a range whose character exceeds its line span', () => {
		assert.throws(
			() => planEditBatch(documentWith('ab'), [replace(0, 0, 0, 99, 'x')]),
			InvalidEditRangeError
		);
	});

	test('detects overlapping edits with conflict coordinates', () => {
		try {
			planEditBatch(documentWith(), [replace(0, 3, 0, 6, 'Hello'), insert(0, 3, 'World')]);
			assert.fail('expected OverlappingEditsError');
		} catch (error) {
			assert.ok(error instanceof OverlappingEditsError);
			assert.equal((error as OverlappingEditsError).code, 'overlapping-edits');
			const conflicts = (error as OverlappingEditsError).conflicts;
			assert.ok(conflicts.length >= 1);
			assert.ok(conflicts[0].editIndex === 1 || conflicts[0].editIndex === 0);
		}
	});

	test('normalizes reversed ranges instead of rejecting them', () => {
		const plan = planEditBatch(documentWith('abcdef'), [replace(0, 4, 0, 1, 'X')]);
		assert.equal(plan.resultingText, 'aXef');
	});

	test('allows adjacent boundary edits and composes equal-start inserts in order', () => {
		const adjacent = planEditBatch(documentWith(), [insert(0, 6, 'World'), replace(0, 3, 0, 6, 'Hello')]);
		assert.equal(adjacent.resultingText, '012HelloWorld6789');

		const sameStart = planEditBatch(documentWith(), [insert(0, 3, 'World'), replace(0, 3, 0, 6, 'Hello')]);
		assert.equal(sameStart.resultingText, '012WorldHello6789');
	});

	test('plans an empty batch as the original text with zero edits', () => {
		const plan = planEditBatch(documentWith(), []);
		assert.equal(plan.edits.length, 0);
		assert.equal(plan.resultingText, '0123456789');
	});
});

suite('DocumentCoordinator.applyEditBatch', () => {
	test('applies a valid batch, advances the revision and records success', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, '0123456789');
			const base = revisionOf(coordinator);
			const terminals = recordTerminalEvents(coordinator);

			const result = await coordinator.applyEditBatch({
				uri: URI,
				base,
				version: 7,
				edits: [replace(0, 3, 0, 6, 'Hello')]
			});

			assert.equal(result.status, 'succeeded');
			if (result.status !== 'succeeded') {
				throw new Error('expected success result');
			}
			assert.equal(result.text, '012Hello6789');
			assert.deepStrictEqual(result.revision, { uri: URI, version: 7, generation: 1 });
			assert.equal(result.appliedEditCount, 1);

			const task = coordinator.getTask(result.taskId);
			assert.ok(task !== undefined);
			assert.equal(task!.status, 'succeeded');
			assert.ok(task!.settledAt !== undefined);
			assert.equal(terminals.length, 1);
			assert.equal(terminals[0].id, result.taskId);
			assert.equal(terminals[0].status, 'succeeded');
			assert.equal(coordinator.getDocument(URI)!.document.getText(), '012Hello6789');
		});
	});

	test('defaults the new version to base.version + 1', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 3, 'abc');
			const base = revisionOf(coordinator);
			const result = await coordinator.applyEditBatch({ uri: URI, base, edits: [insert(0, 0, '!')] });
			assert.equal(result.status, 'succeeded');
			if (result.status === 'succeeded') {
				assert.equal(result.revision.version, 4);
				assert.equal(result.revision.generation, 1);
			}
		});
	});

	test('an empty edit batch succeeds as a no-op without advancing the revision', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 2, 'abc');
			const base = revisionOf(coordinator);
			const result = await coordinator.applyEditBatch({ uri: URI, base, edits: [] });
			assert.equal(result.status, 'succeeded');
			if (result.status !== 'succeeded') {
				throw new Error('expected empty batch to succeed');
			}
			assert.deepStrictEqual(result.revision, base);
			assert.equal(result.text, 'abc');
			assert.equal(result.appliedEditCount, 0);
			assert.deepStrictEqual(coordinator.revisionOf(URI), base);
		});
	});

	test('an invalid range rejects the whole batch, preserves the text and returns conflict', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, '0123456789');
			const base = revisionOf(coordinator);
			const resyncs = recordResyncs(coordinator);
			const before = coordinator.getDocument(URI)!.document.getText();

			const result = await coordinator.applyEditBatch({
				uri: URI,
				base,
				edits: [replace(0, 3, 0, 6, 'Good'), insert(0, 99, 'Bad')]
			});

			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected failure result');
			}
			assert.equal(result.conflict, true);
			assert.equal(result.error.code, 'invalid-edit-range');
			assert.ok(result.error instanceof InvalidEditRangeError);
			assert.equal(coordinator.getDocument(URI)!.document.getText(), before);
			assert.deepStrictEqual(coordinator.revisionOf(URI), base);
			// Structural batch conflicts are returned directly; only revision
			// drift requests a resync.
			assert.equal(resyncs.length, 0);
			const task = coordinator.getTask(result.taskId);
			assert.equal(task!.status, 'failed');
			assert.equal(task!.errorCode, 'invalid-edit-range');
		});
	});

	test('an overlapping batch fails with overlap code and no partial application', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, '0123456789');
			const base = revisionOf(coordinator);

			const result = await coordinator.applyEditBatch({
				uri: URI,
				base,
				edits: [replace(0, 3, 0, 6, 'Hello'), insert(0, 3, 'World')]
			});

			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected overlap failure');
			}
			assert.equal(result.error.code, 'overlapping-edits');
			assert.ok(result.error instanceof OverlappingEditsError);
			assert.equal(coordinator.getDocument(URI)!.document.getText(), '0123456789');
			assert.deepStrictEqual(coordinator.revisionOf(URI), base);
		});
	});

	test('a stale base revision returns conflict with current revision and requests resync', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, '0123456789');
			const staleBase = revisionOf(coordinator);
			// Rapid editing jumps the document to version 1 (generation 1).
			coordinator.syncDocument(URI, [{ range: range(0, 0, 0, 0), text: 'X' }], 1);
			const current = revisionOf(coordinator);
			const resyncs = recordResyncs(coordinator);

			const result = await coordinator.applyEditBatch({
				uri: URI,
				base: staleBase,
				edits: [insert(0, 1, 'Y')]
			});

			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected revision conflict');
			}
			assert.equal(result.conflict, true);
			assert.equal(result.error.code, 'revision-conflict');
			assert.ok(result.error instanceof DocumentRevisionConflictError);
			assert.equal(result.expected?.version, 0);
			assert.equal(result.current?.version, 1);
			// The rejected batch must not touch the newer text.
			assert.equal(coordinator.getDocument(URI)!.document.getText(), 'X0123456789');
			assert.deepStrictEqual(coordinator.revisionOf(URI), current);
			assert.equal(resyncs.length, 1);
			assert.equal(resyncs[0].reason, 'revision-conflict');
			assert.equal(resyncs[0].uri, URI);
			assert.equal(resyncs[0].expected?.generation, 0);
			assert.equal(resyncs[0].current?.generation, 1);
		});
	});

	test('a request for an unknown URI fails with document-not-found and requests resync', async () => {
		await withCoordinator(async (coordinator) => {
			const resyncs = recordResyncs(coordinator);
			const missingBase = createRevision('file:///missing.ts', 0, 0);
			const result = await coordinator.applyEditBatch({ uri: 'file:///missing.ts', base: missingBase, edits: [] });
			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected not-found failure');
			}
			assert.equal(result.error.code, 'document-not-found');
			assert.ok(result.error instanceof DocumentNotFoundError);
			assert.equal(resyncs.length, 1);
			assert.equal(resyncs[0].reason, 'document-not-found');
		});
	});

	test('a pre-cancelled token reaches the canceled terminal without applying', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, '0123456789');
			const base = revisionOf(coordinator);
			const source = new OperationCancellationTokenSource();
			source.cancel();
			const terminals = recordTerminalEvents(coordinator);

			const result = await coordinator.applyEditBatch({
				uri: URI,
				base,
				edits: [insert(0, 0, 'Z')],
				token: source.token
			});

			assert.equal(result.status, 'canceled');
			assert.equal(coordinator.getDocument(URI)!.document.getText(), '0123456789');
			assert.equal(terminals.length, 1);
			assert.equal(terminals[0].status, 'canceled');
			assert.equal(coordinator.getTask(result.taskId)!.status, 'canceled');
		});
	});
});

suite('Stale results are discarded and resynchronization is requested', () => {
	test('stale diagnostics never reach the sink; resync is requested and the task fails stale', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);

			const providerGate = deferred<void>();
			const providerResult = deferred<readonly DiagnosticLike[]>();
			const published: Array<{ revision: number; count: number }> = [];
			const events: DiagnosticsEvent[] = [];
			const resyncs = recordResyncs(coordinator);
			coordinator.onDiagnostics((event) => events.push(event));

			const oldDiagnostics: DiagnosticLike[] = [{ range: range(0, 0, 0, 1), message: 'stale marker' }];
			const resultPromise = coordinator.publishDiagnostics(
				{
					uri: URI,
					base,
					publish: (diagnostics, revision) => {
						published.push({ revision: revision.version, count: diagnostics.length });
					}
				},
				() => {
					providerGate.resolve();
					return providerResult.promise;
				}
			);

			await providerGate.promise;
			// Rapid edit: the document moves to version 1 / generation 1.
			coordinator.syncDocument(URI, [{ range: range(0, 2, 0, 3), text: 'X' }], 1);
			assert.equal(coordinator.revisionOf(URI)!.version, 1);

			providerResult.resolve(oldDiagnostics);
			const result = await resultPromise;

			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected stale failure');
			}
			assert.equal(result.stale, true);
			assert.equal(result.error.code, 'revision-conflict');
			assert.equal(coordinator.staleDiscardedCount, 1);
			// Neither the explicit sink nor the event channel received the old set.
			assert.equal(published.length, 0);
			assert.equal(events.length, 0);
			// Exactly one resync request describing the stale result.
			assert.equal(resyncs.length, 1);
			assert.equal(resyncs[0].reason, 'stale-result');
			assert.equal(resyncs[0].expected?.version, 0);
			assert.equal(resyncs[0].current?.version, 1);
			// The document itself holds the newer text.
			assert.equal(coordinator.getDocument(URI)!.document.getText(), 'abX');
			const task = coordinator.getTask(result.taskId);
			assert.equal(task!.status, 'failed');
			assert.equal(task!.stale, true);
		});
	});

	test('diagnostics for the current revision are published through the event', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const events: DiagnosticsEvent[] = [];
			coordinator.onDiagnostics((event) => events.push(event));
			const diagnostics: DiagnosticLike[] = [{ range: range(0, 0, 0, 1), message: 'fresh' }];

			const result = await coordinator.publishDiagnostics({ uri: URI, base }, () => diagnostics);

			assert.equal(result.status, 'succeeded');
			if (result.status === 'succeeded') {
				assert.equal(result.revision.version, 0);
				assert.strictEqual(result.diagnostics, diagnostics);
			}
			assert.equal(events.length, 1);
			assert.strictEqual(events[0].diagnostics, diagnostics);
			assert.deepStrictEqual(events[0].revision, base);
			assert.equal(coordinator.staleDiscardedCount, 0);
		});
	});

	test('runRevisioned commits a fresh value but skips commit for a stale value', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const committedValues: number[] = [];

			const fresh = await coordinator.runRevisioned<number>({
				uri: URI,
				base,
				operation: async () => 42,
				commit: async (value) => {
					committedValues.push(value);
				}
			});
			assert.equal(fresh.status, 'succeeded');
			if (fresh.status === 'succeeded') {
				assert.equal(fresh.value, 42);
			}
			assert.deepStrictEqual(committedValues, [42]);

			const gate = deferred<void>();
			const value = deferred<number>();
			const stalePromise = coordinator.runRevisioned<number>({
				uri: URI,
				base: revisionOf(coordinator),
				operation: () => {
					gate.resolve();
					return value.promise;
				},
				commit: (v) => {
					committedValues.push(v);
				}
			});
			await gate.promise;
			coordinator.syncDocument(URI, [{ text: 'fully replaced' }], 1);
			value.resolve(7);
			const stale = await stalePromise;
			assert.equal(stale.status, 'failed');
			if (stale.status === 'failed') {
				assert.equal(stale.stale, true);
			}
			assert.deepStrictEqual(committedValues, [42]);
			assert.equal(coordinator.staleDiscardedCount, 1);
		});
	});

	test('a throwing provider settles the task as failed with the original error', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const terminals = recordTerminalEvents(coordinator);
			const boom = new Error('provider exploded');

			const result = await coordinator.publishDiagnostics(
				{ uri: URI, base },
				() => {
					throw boom;
				}
			);

			assert.equal(result.status, 'failed');
			if (result.status !== 'failed') {
				throw new Error('expected failure');
			}
			assert.equal(result.error.message, 'provider exploded');
			assert.equal(result.stale, false);
			assert.equal(terminals.length, 1);
			assert.equal(terminals[0].status, 'failed');
			assert.equal(terminals[0].errorCode, 'operation-failed');
		});
	});
});

suite('Cancellation terminal state', () => {
	test('cancelling a running operation settles canceled and never commits late results', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const gate = deferred<void>();
			const providerResult = deferred<DiagnosticLike[]>();
			const source = new OperationCancellationTokenSource();
			const published: number[] = [];
			const terminals = recordTerminalEvents(coordinator);

			const resultPromise = coordinator.publishDiagnostics(
				{
					uri: URI,
					base,
					token: source.token,
					publish: () => {
						published.push(1);
					}
				},
				() => {
					gate.resolve();
					return providerResult.promise;
				}
			);

			await gate.promise;
			source.cancel();
			const result = await resultPromise;

			assert.equal(result.status, 'canceled');
			assert.equal(published.length, 0);
			assert.equal(terminals.length, 1);
			assert.equal(terminals[0].status, 'canceled');
			assert.equal(coordinator.getTask(result.taskId)!.status, 'canceled');

			// The provider eventually resolves; the late result must stay ignored.
			providerResult.resolve([]);
			await flushMicrotasks();
			assert.equal(published.length, 0);
			assert.equal(terminals.length, 1);
		});
	});

	test('a pre-cancelled token never invokes the provider', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const source = new OperationCancellationTokenSource();
			source.cancel();
			let providerCalls = 0;

			const result = await coordinator.publishDiagnostics(
				{ uri: URI, base, token: source.token },
				() => {
					providerCalls += 1;
					return [];
				}
			);

			assert.equal(result.status, 'canceled');
			assert.equal(providerCalls, 0);
		});
	});

	test('closing a document cancels its in-flight operations', async function () {
		this.timeout(5000);
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			const gate = deferred<void>();
			const providerResult = deferred<DiagnosticLike[]>();

			const resultPromise = coordinator.publishDiagnostics(
				{ uri: URI, base },
				() => {
					gate.resolve();
					return providerResult.promise;
				}
			);
			await gate.promise;

			coordinator.closeDocument(URI);
			const result = await resultPromise;
			assert.equal(result.status, 'canceled');
			assert.equal(coordinator.hasDocument(URI), false);

			providerResult.resolve([]);
			await flushMicrotasks();
		});
	});

	test('closing a document cancels an operation still queued for a concurrency slot', async function () {
		this.timeout(5000);
		const coordinator = new DocumentCoordinator({ maxConcurrency: 1 });
		try {
			coordinator.openDocument('u1', 'typescript', 0, 'a');
			coordinator.openDocument('u2', 'typescript', 0, 'b');

			const firstStarted = deferred<void>();
			const firstGate = deferred<void>();
			const first = coordinator.runRevisioned<void>({
				uri: 'u1',
				base: coordinator.revisionOf('u1')!,
				operation: () => {
					firstStarted.resolve();
					return firstGate.promise;
				}
			});
			await firstStarted.promise;

			let secondProviderCalls = 0;
			const second = coordinator.runRevisioned<number>({
				uri: 'u2',
				base: coordinator.revisionOf('u2')!,
				operation: () => {
					secondProviderCalls += 1;
					return Promise.resolve(1);
				}
			});
			await waitFor(() => coordinator.queuedOperationCount === 1);

			coordinator.closeDocument('u2');
			const secondResult = await second;
			assert.equal(secondResult.status, 'canceled');
			assert.equal(secondProviderCalls, 0);

			firstGate.resolve();
			const firstResult = await first;
			assert.equal(firstResult.status, 'succeeded');
		} finally {
			coordinator.dispose();
		}
	});

	test('a structurally compatible external token is accepted and cancels the run', async () => {
		await withCoordinator(async (coordinator) => {
			coordinator.openDocument(URI, 'typescript', 0, 'abc');
			const base = revisionOf(coordinator);
			let externalCancelListener: (() => void) | undefined;
			let cancelled = false;
			const token: OperationCancellationToken = {
				get isCancellationRequested(): boolean {
					return cancelled;
				},
				onCancellationRequested(listener: () => void) {
					externalCancelListener = listener;
					return {
						dispose(): void {
							if (externalCancelListener === listener) {
								externalCancelListener = undefined;
							}
						}
					};
				}
			};
			const gate = deferred<void>();
			const providerResult = deferred<DiagnosticLike[]>();
			const resultPromise = coordinator.publishDiagnostics(
				{ uri: URI, base, token },
				() => {
					gate.resolve();
					return providerResult.promise;
				}
			);
			await gate.promise;

			// Simulate an external cancellation notification (e.g. $/cancelRequest).
			cancelled = true;
			assert.ok(externalCancelListener !== undefined);
			externalCancelListener!();

			const result = await resultPromise;
			assert.equal(result.status, 'canceled');
			providerResult.resolve([]);
			await flushMicrotasks();
		});
	});
});

suite('Concurrency bounds', () => {
	test('at most maxConcurrency operations run at once and the queue drains', async function () {
		this.timeout(10000);
		await withCoordinator(async (coordinator) => {
			const uris = ['u1', 'u2', 'u3', 'u4', 'u5'];
			for (const uri of uris) {
				coordinator.openDocument(uri, 'typescript', 0, 'x');
			}

			let active = 0;
			let maxActive = 0;
			let started = 0;
			const releaseAll = deferred<void>();
			const outcomes: string[] = [];

			const promises = uris.map((uri) => {
				const base = coordinator.revisionOf(uri)!;
				return coordinator
					.runRevisioned<number>({
						uri,
						base,
						operation: async () => {
							active += 1;
							started += 1;
							maxActive = Math.max(maxActive, active);
							await releaseAll.promise;
							active -= 1;
							return started;
						}
					})
					.then((result) => {
						outcomes.push(result.status);
						return result;
					});
			});

			await waitFor(() => started === 2 && coordinator.queuedOperationCount === 3);
			assert.equal(coordinator.activeOperationCount, 2);
			assert.ok(maxActive <= 2);

			releaseAll.resolve();
			const results = await Promise.all(promises);
			assert.equal(results.length, 5);
			assert.ok(results.every((result) => result.status === 'succeeded'));
			assert.deepStrictEqual(outcomes.sort(), ['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
			assert.ok(maxActive <= 2);
			await waitFor(() => coordinator.activeOperationCount === 0 && coordinator.queuedOperationCount === 0);
		}, { maxConcurrency: 2 });
	});

	test('maxConcurrency is normalized to at least 1', () => {
		const coordinator = new DocumentCoordinator({ maxConcurrency: 0 });
		assert.equal(coordinator.maxConcurrency, 1);
		coordinator.dispose();
	});
});

suite('Disposal and repeated execution hygiene', () => {
	test('dispose cancels in-flight work, empties the queues and retains terminal records', async () => {
		const coordinator = new DocumentCoordinator();
		coordinator.openDocument(URI, 'typescript', 0, 'abc');
		const base = revisionOf(coordinator);
		const gate = deferred<void>();
		const providerResult = deferred<DiagnosticLike[]>();

		const resultPromise = coordinator.publishDiagnostics(
			{ uri: URI, base },
			() => {
				gate.resolve();
				return providerResult.promise;
			}
		);
		await gate.promise;

		coordinator.dispose();
		coordinator.dispose(); // idempotent

		const result = await resultPromise;
		assert.equal(result.status, 'canceled');
		assert.equal(coordinator.isDisposed, true);
		assert.equal(coordinator.activeOperationCount, 0);
		assert.equal(coordinator.queuedOperationCount, 0);
		const records = coordinator.taskRecords();
		assert.ok(records.length >= 1);
		assert.ok(records.every((record) => record.status !== 'pending'));
		assert.equal(coordinator.documentUris().length, 0);

		providerResult.resolve([]);
		await flushMicrotasks();
	});

	test('operations after disposal return a coordinator-disposed failure', async () => {
		const coordinator = new DocumentCoordinator();
		coordinator.dispose();

		const result = await coordinator.applyEditBatch({
			uri: 'file:///after-dispose.ts',
			base: createRevision('file:///after-dispose.ts', 0, 0),
			edits: []
		});
		assert.equal(result.status, 'failed');
		if (result.status === 'failed') {
			assert.equal(result.error.code, 'coordinator-disposed');
		}
		assert.throws(() => coordinator.openDocument('file:///x.ts', 'ts', 0, 'x'), CoordinatorDisposedError);
	});

	test('ten create/run/dispose cycles each observe all three terminal states without cross-cycle state', async () => {
		for (let cycle = 0; cycle < 10; cycle += 1) {
			await withCoordinator(async (coordinator) => {
				const uri = `file:///cycle-${cycle}.ts`;
				coordinator.openDocument(uri, 'typescript', 0, `content-${cycle}`);
				const base = coordinator.revisionOf(uri)!;
				const terminals = recordTerminalEvents(coordinator);

				// Success terminal.
				const success = await coordinator.applyEditBatch({
					uri,
					base,
					edits: [insert(0, 0, `[${cycle}]`)]
				});
				assert.equal(success.status, 'succeeded');

				// Failure terminal (overlapping batch against the new revision).
				const nextBase = coordinator.revisionOf(uri)!;
				const failure = await coordinator.applyEditBatch({
					uri,
					base: nextBase,
					edits: [replace(0, 0, 0, 5, 'X'), insert(0, 1, 'Y')]
				});
				assert.equal(failure.status, 'failed');

				// Canceled terminal (pre-cancelled token).
				const source = new OperationCancellationTokenSource();
				source.cancel();
				const canceled = await coordinator.runRevisioned<number>({
					uri,
					base: coordinator.revisionOf(uri)!,
					token: source.token,
					operation: async () => 1
				});
				assert.equal(canceled.status, 'canceled');

				const statuses = new Set(coordinator.taskRecords().map((record) => record.status));
				assert.ok(statuses.has('succeeded'));
				assert.ok(statuses.has('failed'));
				assert.ok(statuses.has('canceled'));
				assert.ok(coordinator.taskRecords().every((record) => record.status !== 'pending'));
				// Instance-scoped state: only this cycle's document exists.
				assert.deepStrictEqual(coordinator.documentUris(), [uri]);
				// Exactly one terminal event per task.
				const byTask = new Map<string, number>();
				for (const record of terminals) {
					byTask.set(record.id, (byTask.get(record.id) ?? 0) + 1);
				}
				for (const count of Array.from(byTask.values())) {
					assert.equal(count, 1);
				}
			});
		}
	});

	test('rapid version jumps with stale edits and diagnostics converge via resync', async () => {
		await withCoordinator(async (coordinator) => {
			const uri = 'file:///rapid.ts';
			coordinator.openDocument(uri, 'typescript', 0, 'let value = 1;');
			const v0 = revisionOf(coordinator, uri);

			// A slow diagnostic run against v0.
			const diagGate = deferred<void>();
			const diagResult = deferred<DiagnosticLike[]>();
			const published: number[] = [];
			const resyncs = recordResyncs(coordinator);
			const diagPromise = coordinator.publishDiagnostics(
				{ uri, base: v0, publish: () => { published.push(1); } },
				() => {
					diagGate.resolve();
					return diagResult.promise;
				}
			);
			await diagGate.promise;

			// Rapid edits jump versions 1 -> 5 (non-contiguous): an incremental
			// edit followed by a full replacement, both changing content.
			coordinator.syncDocument(uri, [{ range: range(0, 0, 0, 3), text: 'const' }], 1);
			coordinator.syncDocument(uri, [{ text: 'const value = 2;' }], 5);
			const v5 = revisionOf(coordinator, uri);
			assert.equal(v5.version, 5);
			assert.ok(v5.generation >= 2);
			assert.equal(coordinator.getDocument(uri)!.document.getText(), 'const value = 2;');

			// An edit batch computed against v0 arrives late: conflict + resync, no application.
			const staleEdit = await coordinator.applyEditBatch({
				uri,
				base: v0,
				edits: [replace(0, 4, 0, 10, 'VALUE')]
			});
			assert.equal(staleEdit.status, 'failed');
			if (staleEdit.status === 'failed') {
				assert.equal(staleEdit.error.code, 'revision-conflict');
			}
			assert.equal(coordinator.getDocument(uri)!.document.getText(), 'const value = 2;');

			// The old diagnostic set resolves and is discarded.
			diagResult.resolve([{ range: range(0, 4, 0, 10), message: 'old' }]);
			const diagOutcome = await diagPromise;
			assert.equal(diagOutcome.status, 'failed');
			if (diagOutcome.status === 'failed') {
				assert.equal(diagOutcome.stale, true);
			}
			assert.equal(published.length, 0);

			// Resync (full sync) and a fresh diagnostic run against v5 succeeds.
			coordinator.syncDocument(uri, [{ text: 'const value = 2; // resynced' }], 6);
			const v6 = revisionOf(coordinator, uri);
			const fresh = await coordinator.publishDiagnostics(
				{ uri, base: v6 },
				() => [{ range: range(0, 6, 0, 11), message: 'fresh' }]
			);
			assert.equal(fresh.status, 'succeeded');
			assert.equal(published.length, 0); // default event path used here; no explicit sink
			assert.ok(resyncs.length >= 2);
			const reasons = resyncs.map((request) => request.reason);
			assert.notEqual(reasons.indexOf('revision-conflict'), -1);
			assert.notEqual(reasons.indexOf('stale-result'), -1);
		});
	});
});
