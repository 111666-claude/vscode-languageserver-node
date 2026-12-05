/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import * as assert from 'assert';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

import * as vscode from 'vscode';
import * as lsclient from 'vscode-languageclient/node';

namespace SessionInfoRequest {
	export const method: 'testing/sessionInfo' = 'testing/sessionInfo';
	export const type = new lsclient.RequestType0<{ pid: number; sessionTag: string }, void>(method);
}

function moduleServer(serverFile: string, env?: NodeJS.ProcessEnv): lsclient.ServerOptions {
	const modulePath = path.join(__dirname, './servers', serverFile);
	return {
		module: modulePath,
		transport: lsclient.TransportKind.ipc,
		...(env !== undefined ? { options: { env } } : {})
	} as lsclient.NodeModule;
}

const deterministicErrorHandler: lsclient.ErrorHandler = {
	error: () => ({ action: lsclient.ErrorAction.Continue }),
	closed: () => ({ action: lsclient.CloseAction.DoNotRestart, handled: true })
};

function createSessionClient(serverFile: string, outputChannel: vscode.LogOutputChannel, env?: NodeJS.ProcessEnv): lsclient.LanguageClient {
	const client = new lsclient.LanguageClient('session-generation', 'Session Generation', moduleServer(serverFile, env), {
		outputChannel,
		errorHandler: deterministicErrorHandler,
		initializationFailedHandler: () => false
	});
	(client as unknown as { $testMode?: boolean }).$testMode = true;
	return client;
}

function sessionTag(client: lsclient.LanguageClient): string | undefined {
	return (client.capabilities as ({ sessionTag?: string } | undefined))?.sessionTag;
}

function resultTag(result: lsclient.InitializeResult | undefined): string | undefined {
	return (result?.capabilities as ({ sessionTag?: string } | undefined))?.sessionTag;
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForProcessExit(pid: number, timeout: number = 5000): Promise<void> {
	const start = Date.now();
	while (processExists(pid)) {
		if (Date.now() - start > timeout) {
			throw new Error(`Process ${pid} (session server) did not exit within ${timeout} ms.`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function disposeClientQuietly(client: lsclient.LanguageClient, outputChannel: vscode.LogOutputChannel): Promise<void> {
	try {
		await client.dispose();
	} catch {
		// A client whose stop handshake fails (e.g. a crashing test server) is
		// already torn down by the session machinery.
	} finally {
		outputChannel.dispose();
	}
}

suite('Session generations', () => {

	test('restart binds a new generation and republishes only the new capabilities', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - identity', { log: true });
		const client = new lsclient.LanguageClient('session-identity', 'Session Identity', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		try {
			await client.start();
			assert.strictEqual(client.state, lsclient.State.Running);
			assert.strictEqual(client.session?.generation, 1, 'first launch is generation 1');
			const pid1 = client.serverProcess?.pid;
			assert.strictEqual(typeof pid1, 'number');
			const info1 = await client.sendRequest(SessionInfoRequest.type);
			assert.strictEqual(info1.pid, pid1);
			assert.strictEqual(sessionTag(client), `pid:${pid1}`, 'published capabilities belong to generation 1');
			assert.strictEqual(resultTag(client.initializeResult), `pid:${pid1}`);

			const result = await client.restartSession();
			assert.strictEqual(result.ok, true, `restart should succeed: ${String(result.error)}`);
			assert.strictEqual(result.outcome, lsclient.SessionOperationOutcome.Succeeded);
			assert.strictEqual(result.duplicate, false);
			assert.strictEqual(result.recoverable, true);
			assert.strictEqual(result.session?.generation, 2, 'restart creates generation 2');
			assert.strictEqual(result.previousSession?.generation, 1);
			assert.strictEqual(result.state, lsclient.State.Running);
			assert.strictEqual(client.session?.generation, 2);

			const pid2 = client.serverProcess?.pid;
			assert.strictEqual(typeof pid2, 'number');
			assert.notStrictEqual(pid2, pid1, 'the restart spawned a new server process');
			const info2 = await client.sendRequest(SessionInfoRequest.type);
			assert.strictEqual(info2.pid, pid2);
			assert.strictEqual(sessionTag(client), `pid:${pid2}`, 'capabilities are republished from the new generation');
			assert.strictEqual(resultTag(client.initializeResult), `pid:${pid2}`);

			await waitForProcessExit(pid1!, 5000);
			await client.stop();
			assert.strictEqual(client.state, lsclient.State.Stopped);
			assert.strictEqual(client.session, undefined, 'stopping retires the current generation');
			await waitForProcessExit(pid2!, 5000);
		} finally {
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('emits session change events for binding, readiness and retirement', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - events', { log: true });
		const client = new lsclient.LanguageClient('session-events', 'Session Events', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		const events: lsclient.SessionChangeEvent[] = [];
		const subscription = client.onDidChangeSession((event) => events.push(event));
		try {
			await client.start();
			await client.restartSession();
			await client.stop();

			const transitions = events.map(event => `${event.oldSession?.generation ?? '-'}->${event.newSession?.generation ?? '-'}:${event.phase}`);
			assert.ok(transitions.includes('-->1:launching'), `expected generation 1 launch, got ${transitions.join(', ')}`);
			assert.ok(transitions.includes('1->1:ready'), `expected generation 1 ready, got ${transitions.join(', ')}`);
			assert.ok(transitions.includes('1->-:stopped'), `expected generation 1 retirement, got ${transitions.join(', ')}`);
			assert.ok(transitions.includes('-->2:launching'), `expected generation 2 launch, got ${transitions.join(', ')}`);
			assert.ok(transitions.includes('2->2:ready'), `expected generation 2 ready, got ${transitions.join(', ')}`);
			assert.ok(transitions.includes('2->-:stopped'), `expected generation 2 retirement, got ${transitions.join(', ')}`);
		} finally {
			subscription.dispose();
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('concurrent restart submissions coalesce into one generation and distinguishable results', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - coalesce', { log: true });
		const client = new lsclient.LanguageClient('session-coalesce', 'Session Coalesce', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		try {
			await client.start();
			const pid1 = client.serverProcess?.pid;
			assert.strictEqual(typeof pid1, 'number');

			const results = await Promise.all([
				client.restartSession(),
				client.restartSession(),
				client.restartSession()
			]);

			const leaders = results.filter(r => !r.duplicate);
			const duplicates = results.filter(r => r.duplicate);
			assert.strictEqual(leaders.length, 1, 'exactly one submission runs the restart');
			assert.strictEqual(duplicates.length, 2, 'the other two calls join the in-flight operation');
			for (const result of results) {
				assert.strictEqual(result.ok, true);
				assert.strictEqual(result.session?.generation, 2, 'every caller observes the single new generation');
			}
			const leader = leaders[0];
			assert.strictEqual(leader.outcome, lsclient.SessionOperationOutcome.Succeeded);
			for (const duplicate of duplicates) {
				assert.strictEqual(duplicate.outcome, lsclient.SessionOperationOutcome.Duplicate);
				assert.strictEqual(duplicate.shared, leader, 'duplicate callers share the leader result');
				assert.strictEqual(duplicate.shared?.outcome, lsclient.SessionOperationOutcome.Succeeded);
			}
			assert.strictEqual(client.session?.generation, 2);
			assert.strictEqual(sessionTag(client), `pid:${client.serverProcess?.pid}`);
			const pid2 = client.serverProcess?.pid;
			assert.strictEqual(typeof pid2, 'number');

			await waitForProcessExit(pid1!, 5000);
			await client.stop();
			await waitForProcessExit(pid2!, 5000);
		} finally {
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('a failed initialize rolls capabilities back and the same client recovers on retry', async () => {
		const markerPath = path.join(os.tmpdir(), `uid1212-session-fail-once-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.marker`);
		const outputChannel = vscode.window.createOutputChannel('Session generation - rollback', { log: true });
		const client = createSessionClient('sessionFailOnceMarkerServer.js', outputChannel, { SESSION_FAIL_ONCE_MARKER: markerPath });
		try {
			assert.strictEqual(fs.existsSync(markerPath), false);
			const first = await client.restartSession();
			assert.strictEqual(first.ok, false);
			assert.strictEqual(first.outcome, lsclient.SessionOperationOutcome.Failed);
			assert.strictEqual(first.duplicate, false);
			assert.strictEqual(first.recoverable, true);
			assert.strictEqual(first.failureKind, lsclient.SessionFailureKind.Initialize,
				`expected initialize failure, got ${first.failureKind} exit=${JSON.stringify(first.exit)}`);
			assert.strictEqual(first.exit, undefined, 'the refusing server did not exit on its own');
			assert.ok(first.error, 'the underlying initialize error is carried for diagnostics');
			// The failed generation must not publish or retain capability state.
			assert.strictEqual(client.capabilities, undefined, 'capabilities are rolled back after a failed initialize');
			assert.strictEqual(client.initializeResult, undefined, 'initialize result is rolled back');
			// The first process created the marker before refusing.
			assert.strictEqual(fs.existsSync(markerPath), true);

			const second = await client.restartSession();
			assert.strictEqual(second.ok, true, `recovery restart should succeed: ${String(second.error)}`);
			assert.strictEqual(second.outcome, lsclient.SessionOperationOutcome.Succeeded);
			assert.strictEqual(second.session?.generation, 2);
			assert.strictEqual(second.failureKind, undefined);
			assert.ok(client.capabilities !== undefined, 'capabilities are published after the successful retry');
			assert.ok(resultTag(client.initializeResult)?.startsWith('pid:'), 'recovered session publishes its own tag');
			assert.strictEqual(client.state, lsclient.State.Running);

			await client.stop();
		} finally {
			try { fs.rmSync(markerPath, { force: true }); } catch { /* ignore */ }
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(20000);

	test('a non-zero process exit during initialize is classified as a process exit, not a protocol error', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - crash code', { log: true });
		const client = new lsclient.LanguageClient('session-crash-code', 'Session Crash Code', moduleServer('sessionCrashCodeServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler,
			initializationFailedHandler: () => false
		});
		try {
			const result = await client.restartSession();
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.outcome, lsclient.SessionOperationOutcome.Failed);
			assert.strictEqual(result.recoverable, true);
			assert.strictEqual(result.failureKind, lsclient.SessionFailureKind.ProcessExited,
				`expected process-exited classification, got ${result.failureKind}`);
			assert.ok(result.exit !== undefined, 'exit information is reported');
			assert.strictEqual(result.exit?.code, 42);
			assert.strictEqual(result.exit?.signal, null);
			// The protocol layer still observed the disposed connection; the
			// structured result lets callers prefer the exit code.
			assert.ok(result.error !== undefined);
			assert.strictEqual(client.capabilities, undefined);
		} finally {
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('an already cancelled restart leaves the current session running and reports cancelled', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - cancel', { log: true });
		const client = new lsclient.LanguageClient('session-cancel', 'Session Cancel', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		try {
			await client.start();
			const pid1 = client.serverProcess?.pid;
			assert.strictEqual(typeof pid1, 'number');
			const tagBefore = sessionTag(client);

			const cts = new vscode.CancellationTokenSource();
			cts.cancel();
			const result = await client.restartSession({ token: cts.token });
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.outcome, lsclient.SessionOperationOutcome.Cancelled);
			assert.strictEqual(result.duplicate, false);
			assert.strictEqual(result.recoverable, true);
			assert.strictEqual(result.session?.generation, 1, 'cancellation before teardown keeps generation 1');
			assert.strictEqual(client.state, lsclient.State.Running);
			assert.strictEqual(client.session?.generation, 1);
			assert.strictEqual(sessionTag(client), tagBefore, 'the running session capabilities are untouched');
			assert.strictEqual(client.serverProcess?.pid, pid1);

			await client.stop();
			await waitForProcessExit(pid1!, 5000);
			cts.dispose();
		} finally {
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('cancelling a coalesced duplicate call does not cancel the shared restart', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - duplicate cancel', { log: true });
		const client = new lsclient.LanguageClient('session-dup-cancel', 'Session Duplicate Cancel', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		const cts = new vscode.CancellationTokenSource();
		try {
			await client.start();
			const leader = client.restartSession();
			const duplicate = client.restartSession({ token: cts.token });
			cts.cancel();
			const [leaderResult, duplicateResult] = await Promise.all([leader, duplicate]);

			assert.strictEqual(leaderResult.ok, true);
			assert.strictEqual(leaderResult.outcome, lsclient.SessionOperationOutcome.Succeeded);
			assert.strictEqual(leaderResult.session?.generation, 2);
			assert.strictEqual(duplicateResult.outcome, lsclient.SessionOperationOutcome.Cancelled);
			assert.strictEqual(duplicateResult.duplicate, true);
			// The shared operation was not aborted by the duplicate caller's token.
			assert.strictEqual(client.state, lsclient.State.Running);
			assert.strictEqual(client.session?.generation, 2);

			await client.stop();
		} finally {
			cts.dispose();
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);

	test('the legacy restart() call keeps working and advances the session generation', async () => {
		const outputChannel = vscode.window.createOutputChannel('Session generation - legacy restart', { log: true });
		const client = new lsclient.LanguageClient('session-legacy-restart', 'Session Legacy Restart', moduleServer('sessionIdentityServer.js'), {
			outputChannel,
			errorHandler: deterministicErrorHandler
		});
		try {
			await client.start();
			const pid1 = client.serverProcess?.pid;
			assert.strictEqual(client.session?.generation, 1);

			await client.restart();

			assert.strictEqual(client.state, lsclient.State.Running);
			assert.strictEqual(client.session?.generation, 2);
			const pid2 = client.serverProcess?.pid;
			assert.notStrictEqual(pid2, pid1);
			const info = await client.sendRequest(SessionInfoRequest.type);
			assert.strictEqual(info.pid, pid2);
			assert.strictEqual(sessionTag(client), `pid:${pid2}`);

			await waitForProcessExit(pid1!, 5000);
			await client.stop();
			await waitForProcessExit(pid2!, 5000);
		} finally {
			await disposeClientQuietly(client, outputChannel);
		}
	}).timeout(15000);
});
