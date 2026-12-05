/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createConnection, Connection, InitializeParams, InitializeResult } from 'vscode-languageserver/node';

/**
 * A server whose initialize result carries the identity of the process it runs
 * in. Every client session generation spawns a fresh process, so the
 * `sessionTag` lets tests assert that capabilities are republished from the new
 * generation instead of reused from the old one.
 */
const connection: Connection = createConnection();

connection.onInitialize((_params: InitializeParams): InitializeResult => {
	return {
		capabilities: {
			executeCommandProvider: {
				commands: ['sessionIdentity.command']
			},
			// Custom (non-protocol) field survives the client's capability copy.
			...({ sessionTag: `pid:${process.pid}` } as object)
		} as InitializeResult['capabilities']
	};
});

connection.onRequest('testing/sessionInfo', () => {
	return { pid: process.pid, sessionTag: `pid:${process.pid}` };
});

connection.onShutdown(() => {
	// Graceful shutdown: the default connection exits after exit notification.
});

connection.listen();
