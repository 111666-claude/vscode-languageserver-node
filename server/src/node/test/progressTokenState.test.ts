/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */
'use strict';

import * as assert from 'assert';

import { Duplex } from 'stream';

import {
	Connection, createConnection, InitializeRequest, InitializeParams, DeclarationRequest, DeclarationParams,
	ProgressToken, WorkDoneProgress, WorkDoneProgressCreateRequest, WorkDoneProgressCancelNotification
} from '../main';

class TestStream extends Duplex {
	_write(chunk: string, _encoding: string, done: () => void) {
		this.emit('data', chunk);
		done();
	}

	_read(_size: number) {
	}
}

function createPair(): { serverConnection: Connection; clientConnection: Connection } {
	const up = new TestStream();
	const down = new TestStream();
	const serverConnection = createConnection(up, down);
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

async function initializeWithWorkDoneProgress(clientConnection: Connection): Promise<void> {
	const params: InitializeParams = {
		processId: null,
		rootUri: 'file:///tmp/progress-token-state',
		capabilities: {
			window: {
				workDoneProgress: true
			}
		}
	};
	await clientConnection.sendRequest(InitializeRequest.type, params);
}

suite('Work done progress token state', () => {

	test('A server-created token is cancelled through the cancel notification', async () => {
		const { serverConnection, clientConnection } = createPair();

		let createToken: ProgressToken | undefined;
		clientConnection.onRequest(WorkDoneProgressCreateRequest.type, (params) => {
			createToken = params.token;
		});

		await initializeWithWorkDoneProgress(clientConnection);

		const reporter = await serverConnection.window.createWorkDoneProgress();
		assert.ok(createToken !== undefined, 'client received the create request token');
		assert.strictEqual(reporter.token.isCancellationRequested, false, 'reporter starts uncancelled');

		await clientConnection.sendNotification(WorkDoneProgressCancelNotification.type, { token: createToken! });
		await waitUntil(() => reporter.token.isCancellationRequested);

		// A repeated cancel notification must stay idempotent.
		await clientConnection.sendNotification(WorkDoneProgressCancelNotification.type, { token: createToken! });
		await tick();
		assert.strictEqual(reporter.token.isCancellationRequested, true, 'reporter remains cancelled');

		reporter.done();
	});

	test('Duplicate done emits a single end and keeps the terminal state', async () => {
		const { serverConnection, clientConnection } = createPair();

		let createToken: ProgressToken | undefined;
		clientConnection.onRequest(WorkDoneProgressCreateRequest.type, (params) => {
			createToken = params.token;
		});

		await initializeWithWorkDoneProgress(clientConnection);

		const reporter = await serverConnection.window.createWorkDoneProgress();
		const kinds: Array<string> = [];
		let endCount = 0;
		clientConnection.onProgress(WorkDoneProgress.type, createToken!, (value) => {
			kinds.push(value.kind);
			if (value.kind === 'end') {
				endCount++;
			}
		});

		reporter.begin('Indexing', 0, 'start', true);
		reporter.report(50, 'half');
		reporter.done();
		// Repeated terminal calls must not send another 'end'.
		reporter.done();
		reporter.done();
		// Stray updates after the terminal state must be suppressed.
		reporter.report(100, 'late');
		reporter.begin('Again', 100);

		await waitUntil(() => endCount === 1);
		await tick(20);
		assert.deepStrictEqual(kinds, ['begin', 'report', 'end'], 'only the valid monotonic sequence is sent');
		assert.strictEqual(endCount, 1, 'exactly one end notification is emitted');

		// The tracked reporter was released; a cancel for the token is now a no-op.
		assert.doesNotThrow(() => {
			void clientConnection.sendNotification(WorkDoneProgressCancelNotification.type, { token: createToken! });
		});
		await tick();
	});

	test('Cancel notification for an unknown token does not throw', async () => {
		const { clientConnection } = createPair();
		await initializeWithWorkDoneProgress(clientConnection);

		await assert.doesNotReject(
			clientConnection.sendNotification(WorkDoneProgressCancelNotification.type, { token: 'unknown-token' }),
		);
		await tick();
	});

	test('A reporter attached to a client-provided token keeps the begin/report/end sequence', async () => {
		const { serverConnection, clientConnection } = createPair();

		serverConnection.onDeclaration((_params, _cancel, workDone, _result) => {
			assert.ok(workDone !== undefined, 'work done reporter is provided');
			workDone!.begin('Attached', 10);
			workDone!.report(90, 'almost');
			workDone!.done();
			workDone!.done();
			return [];
		});

		const token: ProgressToken = 'client-provided-token-state';
		const kinds: Array<string> = [];
		clientConnection.onProgress(WorkDoneProgress.type, token, (value) => {
			kinds.push(value.kind);
		});

		const params: DeclarationParams = {
			position: { line: 0, character: 0 },
			textDocument: { uri: 'file:///tmp/progress-token-state/test.ts' },
			workDoneToken: token
		};
		await clientConnection.sendRequest(DeclarationRequest.type, params);
		await waitUntil(() => kinds.length === 3);
		await tick(20);
		assert.deepStrictEqual(kinds, ['begin', 'report', 'end'], 'normal sequence is compatible');
	});
});
