/* --------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as assert from 'assert';

import {
	createMessageConnection, CancellationTokenSource, CancellationToken, ErrorCodes,
	RequestMessage, NotificationMessage, ResponseMessage, Message, MessageReader, MessageWriter,
	DataCallback, Disposable, Logger, MessageConnection
} from '../main';

interface TestLogger extends Logger {
	warnings: string[];
	errors: string[];
	infoMessages: string[];
	logMessages: string[];
}

function createTestLogger(): TestLogger {
	const warnings: string[] = [];
	const errors: string[] = [];
	const infoMessages: string[] = [];
	const logMessages: string[] = [];
	return {
		warnings,
		errors,
		infoMessages,
		logMessages,
		error: (message: string) => { errors.push(message); },
		warn: (message: string) => { warnings.push(message); },
		info: (message: string) => { infoMessages.push(message); },
		log: (message: string) => { logMessages.push(message); }
	};
}

interface Barrier {
	promise: Promise<void>;
	resolve: () => void;
}

function createBarrier(): Barrier {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => { resolve = r; });
	return { promise, resolve };
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number = 2000, intervalMs: number = 2): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for condition`);
		}
		await delay(intervalMs);
	}
}

class FakeReader implements MessageReader {
	private readonly closeListeners: Array<() => void> = [];
	private readonly errorListeners: Array<(error: Error) => void> = [];
	private callback: DataCallback | undefined;

	public readonly onClose = (listener: () => void): Disposable => {
		this.closeListeners.push(listener);
		return { dispose: () => { const i = this.closeListeners.indexOf(listener); if (i >= 0) { this.closeListeners.splice(i, 1); } } };
	};

	public readonly onError = (listener: (error: Error) => void): Disposable => {
		this.errorListeners.push(listener);
		return { dispose: () => { const i = this.errorListeners.indexOf(listener); if (i >= 0) { this.errorListeners.splice(i, 1); } } };
	};

	public readonly onPartialMessage = (): Disposable => ({ dispose: () => { } });

	public listen(callback: DataCallback): Disposable {
		this.callback = callback;
		return { dispose: () => { this.callback = undefined; } };
	}

	public dispose(): void {
		this.closeListeners.length = 0;
		this.errorListeners.length = 0;
		this.callback = undefined;
	}

	public deliver(message: Message): void {
		if (this.callback === undefined) {
			throw new Error('FakeReader is not listening');
		}
		this.callback(message);
	}

	public fireClose(): void {
		for (const listener of [...this.closeListeners]) {
			listener();
		}
	}

	public fireError(error: Error): void {
		for (const listener of [...this.errorListeners]) {
			listener(error);
		}
	}
}

class FakeWriter implements MessageWriter {
	public readonly written: Message[] = [];
	private readonly closeListeners: Array<() => void> = [];
	private readonly errorListeners: Array<(error: [Error, Message | undefined, number | undefined]) => void> = [];

	public readonly onClose = (listener: () => void): Disposable => {
		this.closeListeners.push(listener);
		return { dispose: () => { const i = this.closeListeners.indexOf(listener); if (i >= 0) { this.closeListeners.splice(i, 1); } } };
	};

	public readonly onError = (listener: (error: [Error, Message | undefined, number | undefined]) => void): Disposable => {
		this.errorListeners.push(listener);
		return { dispose: () => { const i = this.errorListeners.indexOf(listener); if (i >= 0) { this.errorListeners.splice(i, 1); } } };
	};

	public async write(message: Message): Promise<void> {
		this.written.push(message);
	}

	public end(): void {
	}

	public dispose(): void {
		this.closeListeners.length = 0;
		this.errorListeners.length = 0;
	}

	public fireClose(): void {
		for (const listener of [...this.closeListeners]) {
			listener();
		}
	}
}

interface FakeTransport {
	reader: FakeReader;
	writer: FakeWriter;
}

function createFakeTransport(): FakeTransport {
	return { reader: new FakeReader(), writer: new FakeWriter() };
}

function requestMessage(id: number | string, method: string, params?: any): RequestMessage {
	return { jsonrpc: '2.0', id, method, params } as RequestMessage;
}

function cancelNotification(id: number | string): NotificationMessage {
	return { jsonrpc: '2.0', method: '$/cancelRequest', params: { id } } as NotificationMessage;
}

function responseMessage(id: number | string | null, result: any): ResponseMessage {
	return { jsonrpc: '2.0', id, result } as ResponseMessage;
}

function responsesForId(writer: FakeWriter, id: number | string): ResponseMessage[] {
	return writer.written.filter((message): message is ResponseMessage => {
		const response = message as ResponseMessage;
		return response.id === id && (response.result !== undefined || response.error !== undefined);
	});
}

suite('Request cancellation terminal state', () => {

	test('cancel and repeated cancel followed by close never writes the late response', async () => {
		const transport = createFakeTransport();
		const logger = createTestLogger();
		const connection: MessageConnection = createMessageConnection(transport.reader, transport.writer, logger);

		const started = createBarrier();
		const releaseHandler = createBarrier();
		let handlerCalls = 0;
		connection.onRequest('test/race', async (_params, token) => {
			handlerCalls++;
			started.resolve();
			await releaseHandler.promise;
			// The handler ignores the token and settles late, exactly like a
			// non-cancellation-aware implementation under the race.
			assert.strictEqual(token.isCancellationRequested, true, 'token must be cancelled by the cancel notification');
			return { completed: true };
		});
		connection.listen();

		transport.reader.deliver(requestMessage(1, 'test/race', { value: 'fault' }));
		await started.promise;

		// The editor sends cancel twice and then closes the connection for the
		// same request id.
		transport.reader.deliver(cancelNotification(1));
		transport.reader.deliver(cancelNotification(1));
		await delay(5);
		transport.reader.fireClose();
		transport.writer.fireClose();
		await delay(5);

		releaseHandler.resolve();
		await delay(25);

		assert.strictEqual(handlerCalls, 1, 'the handler still runs once');
		assert.deepStrictEqual(responsesForId(transport.writer, 1), [], 'the late response must be recorded but not sent');
		assert.ok(logger.warnings.some((message) => message.includes('Dropping late response')),
			`expected a logged late-response drop, warnings: ${JSON.stringify(logger.warnings)}`);
		assert.ok(logger.warnings.some((message) => message.includes('duplicate cancellation')),
			`expected the duplicate cancel to be logged, warnings: ${JSON.stringify(logger.warnings)}`);
		assert.deepStrictEqual(logger.errors, [], `unexpected errors: ${JSON.stringify(logger.errors)}`);

		connection.dispose();
	});

	test('a cancellation alone settles the request and drops a late handler result', async () => {
		const transport = createFakeTransport();
		const logger = createTestLogger();
		const connection = createMessageConnection(transport.reader, transport.writer, logger);

		const started = createBarrier();
		const releaseHandler = createBarrier();
		let capturedToken: CancellationToken | undefined;
		connection.onRequest('test/cancel-only', async (_params, token) => {
			capturedToken = token;
			started.resolve();
			await releaseHandler.promise;
			return 'late-result';
		});
		connection.listen();

		transport.reader.deliver(requestMessage(7, 'test/cancel-only', {}));
		await started.promise;
		transport.reader.deliver(cancelNotification(7));
		await waitFor(() => capturedToken?.isCancellationRequested === true);

		releaseHandler.resolve();
		await delay(25);

		assert.deepStrictEqual(responsesForId(transport.writer, 7), [], 'response after cancel must not be sent');
		assert.ok(logger.warnings.some((message) => message.includes('terminal state \'canceled\'')));

		// A further duplicate cancel after the handler settled is harmless.
		transport.reader.deliver(cancelNotification(7));
		await delay(10);
		assert.deepStrictEqual(responsesForId(transport.writer, 7), []);

		connection.dispose();
	});

	test('closing the connection cancels active handler tokens and releases them', async () => {
		const transport = createFakeTransport();
		const logger = createTestLogger();
		const connection = createMessageConnection(transport.reader, transport.writer, logger);

		const started = createBarrier();
		const releaseHandler = createBarrier();
		let capturedToken: CancellationToken | undefined;
		connection.onRequest('test/close-token', async (_params, token) => {
			capturedToken = token;
			started.resolve();
			await releaseHandler.promise;
			return null;
		});
		connection.listen();

		transport.reader.deliver(requestMessage(3, 'test/close-token', {}));
		await started.promise;
		assert.strictEqual(capturedToken?.isCancellationRequested, false);

		transport.reader.fireClose();
		await waitFor(() => capturedToken?.isCancellationRequested === true, 500);

		releaseHandler.resolve();
		await delay(25);

		assert.deepStrictEqual(transport.writer.written, [], 'no response is written after close');
		assert.ok(logger.warnings.some((message) => message.includes('Dropping late response')));

		connection.dispose();
	});

	test('requests dispatched after close are rejected without invoking the handler', async () => {
		const transport = createFakeTransport();
		const logger = createTestLogger();
		const connection = createMessageConnection(transport.reader, transport.writer, logger);

		let handlerCalls = 0;
		connection.onRequest('test/after-close', () => {
			handlerCalls++;
			return 'should-not-run';
		});
		connection.listen();

		transport.reader.fireClose();
		await delay(5);
		transport.reader.deliver(requestMessage(2, 'test/after-close'));
		await delay(25);

		assert.strictEqual(handlerCalls, 0, 'the handler must not run for a request after close');
		const rejection = responsesForId(transport.writer, 2);
		assert.strictEqual(rejection.length, 1, 'expected exactly one rejection response');
		assert.ok(rejection[0].error !== undefined, 'rejection must be an error response');
		assert.strictEqual(rejection[0].error!.code, ErrorCodes.ConnectionInactive);
		assert.deepStrictEqual(logger.errors, []);

		connection.dispose();
	});

	test('the cancelUndispatched strategy response stays the unique response for a queued request', async () => {
		const transport = createFakeTransport();
		const logger = createTestLogger();
		let handlerCalls = 0;
		const connection = createMessageConnection(transport.reader, transport.writer, logger, {
			connectionStrategy: {
				cancelUndispatched: (message) => {
					if (!Message.isRequest(message) || message.method !== 'test/queued') {
						return undefined;
					}
					return {
						jsonrpc: '2.0',
						id: message.id,
						error: { code: -32800, message: 'Request cancelled before dispatch' }
					} as ResponseMessage;
				}
			}
		});
		connection.onRequest('test/queued', () => {
			handlerCalls++;
			return 'ran';
		});
		connection.listen();

		// Deliver request and cancel synchronously so the request is still queued.
		transport.reader.deliver(requestMessage(9, 'test/queued'));
		transport.reader.deliver(cancelNotification(9));
		await delay(25);

		assert.strictEqual(handlerCalls, 0, 'the queued handler must not run');
		assert.strictEqual(transport.writer.written.length, 1, 'exactly the strategy cancellation response is written');
		const response = transport.writer.written[0] as ResponseMessage;
		assert.strictEqual(response.id, 9);
		assert.strictEqual(response.error?.code, -32800);

		// A duplicate cancel must not produce a second response.
		transport.reader.deliver(cancelNotification(9));
		await delay(25);
		assert.strictEqual(transport.writer.written.length, 1);

		connection.dispose();
	});

	test('outgoing cancellation after the response settled is never sent and a pre-cancelled token sends once', async () => {
		// Case 1: token cancelled only after the response was received.
		const settledTransport = createFakeTransport();
		const settledLogger = createTestLogger();
		const settledConnection = createMessageConnection(settledTransport.reader, settledTransport.writer, settledLogger);
		settledConnection.listen();
		const source = new CancellationTokenSource();
		const resultPromise = settledConnection.sendRequest('test/out', { value: 1 }, source.token);
		await waitFor(() => settledTransport.writer.written.length === 1);
		const outgoingId = (settledTransport.writer.written[0] as RequestMessage).id;
		settledTransport.reader.deliver(responseMessage(outgoingId, 'done'));
		assert.strictEqual(await resultPromise, 'done');

		source.cancel();
		source.cancel();
		await delay(15);
		const lateCancelFrames = settledTransport.writer.written.filter((message) => Message.isNotification(message) && message.method === '$/cancelRequest');
		assert.deepStrictEqual(lateCancelFrames, [], 'no cancellation may be sent after the response settled');
		source.dispose();
		settledConnection.dispose();

		// Case 2: token already cancelled before the request is sent: exactly
		// one cancellation notification goes out.
		const earlyTransport = createFakeTransport();
		const earlyLogger = createTestLogger();
		const earlyConnection = createMessageConnection(earlyTransport.reader, earlyTransport.writer, earlyLogger);
		earlyConnection.listen();
		const earlySource = new CancellationTokenSource();
		earlySource.cancel();
		const earlyPromise = earlyConnection.sendRequest('test/out-early', earlySource.token);
		await waitFor(() => earlyTransport.writer.written.filter((message) => Message.isNotification(message) && message.method === '$/cancelRequest').length === 1);
		const cancelFrames = earlyTransport.writer.written.filter((message) => Message.isNotification(message) && message.method === '$/cancelRequest');
		assert.strictEqual(cancelFrames.length, 1);
		assert.deepStrictEqual((cancelFrames[0] as NotificationMessage).params, { id: 0 });

		earlyTransport.reader.deliver(responseMessage(0, null));
		await earlyPromise;
		earlySource.dispose();
		earlyConnection.dispose();
	});

	test('a later request on a fresh connection does not observe state left by a cancelled operation', async () => {
		// Shared handler state modelling a multi-step operation with a commit.
		const shared: { phase: string; committedValue: string | null; operations: number } = {
			phase: 'idle',
			committedValue: null,
			operations: 0
		};

		// First connection: the fault path (request -> cancel x2 -> close),
		// with a token-aware handler that aborts its commit.
		const faultTransport = createFakeTransport();
		const faultLogger = createTestLogger();
		const faultConnection = createMessageConnection(faultTransport.reader, faultTransport.writer, faultLogger);
		const faultStarted = createBarrier();
		const faultGate = createBarrier();
		faultConnection.onRequest('test/stateful', async (params: { value: string }, token) => {
			shared.operations++;
			shared.phase = 'running';
			faultStarted.resolve();
			await faultGate.promise;
			if (token.isCancellationRequested) {
				shared.phase = 'aborted';
				return { status: 'aborted' };
			}
			shared.phase = 'committed';
			shared.committedValue = params.value;
			return { status: 'committed', value: params.value };
		});
		faultConnection.listen();
		faultTransport.reader.deliver(requestMessage(1, 'test/stateful', { value: 'FAULT' }));
		await faultStarted.promise;
		faultTransport.reader.deliver(cancelNotification(1));
		faultTransport.reader.deliver(cancelNotification(1));
		await delay(5);
		faultTransport.reader.fireClose();
		await delay(5);
		faultGate.resolve();
		await delay(25);

		assert.deepStrictEqual(responsesForId(faultTransport.writer, 1), []);
		assert.strictEqual(shared.phase, 'aborted');
		assert.strictEqual(shared.committedValue, null, 'the cancelled operation must not commit intermediate state');
		faultConnection.dispose();

		// Second connection (reconnect / new editor session): a normal request
		// must succeed and see clean shared state.
		const successTransport = createFakeTransport();
		const successLogger = createTestLogger();
		const successConnection = createMessageConnection(successTransport.reader, successTransport.writer, successLogger);
		let notificationCalls = 0;
		successConnection.onNotification('test/ping', () => {
			notificationCalls++;
		});
		successConnection.onRequest('test/stateful', (params: { value: string }) => {
			return {
				status: 'ok',
				echo: params.value,
				phase: shared.phase,
				committedValue: shared.committedValue
			};
		});
		successConnection.listen();

		successTransport.reader.deliver({ jsonrpc: '2.0', method: 'test/ping', params: {} } as NotificationMessage);
		successTransport.reader.deliver(requestMessage(1, 'test/stateful', { value: 'SUCCESS' }));
		await waitFor(() => responsesForId(successTransport.writer, 1).length === 1);
		await delay(10);

		assert.strictEqual(notificationCalls, 1, 'ordinary notifications keep working');
		const response = responsesForId(successTransport.writer, 1)[0];
		const result = response.result as { status: string; echo: string; phase: string; committedValue: string | null };
		assert.strictEqual(result.status, 'ok');
		assert.strictEqual(result.echo, 'SUCCESS');
		assert.strictEqual(result.phase, 'aborted');
		assert.strictEqual(result.committedValue, null);
		assert.deepStrictEqual(successLogger.errors, []);

		successConnection.dispose();
	});

	test('the cancel-close race is stable across repeated reproductions', async () => {
		for (let iteration = 0; iteration < 10; iteration++) {
			const transport = createFakeTransport();
			const logger = createTestLogger();
			const connection = createMessageConnection(transport.reader, transport.writer, logger);
			const started = createBarrier();
			const release = createBarrier();
			connection.onRequest('test/stable', async () => {
				started.resolve();
				await release.promise;
				return { iteration };
			});
			connection.listen();

			transport.reader.deliver(requestMessage(iteration + 1, 'test/stable'));
			await started.promise;
			transport.reader.deliver(cancelNotification(iteration + 1));
			transport.reader.deliver(cancelNotification(iteration + 1));
			transport.reader.fireClose();
			release.resolve();
			await delay(15);

			assert.deepStrictEqual(responsesForId(transport.writer, iteration + 1), [],
				`iteration ${iteration}: late response must not be sent`);
			assert.ok(logger.warnings.length >= 1, `iteration ${iteration}: expected a drop log`);
			connection.dispose();
		}
	});
});
