/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';

import { createConnection, InitializeError, ResponseError } from 'vscode-languageserver/node';

/**
 * A server that refuses initialization on its FIRST launch (the first process
 * for a test marker) and accepts it on every later launch. The marker path is
 * passed through the `SESSION_FAIL_ONCE_MARKER` environment variable so the
 * client can point a single test at a unique file.
 *
 * Each session generation spawns a fresh process; the marker file is the only
 * cross-generation state and lets a test prove that a failed restart result is
 * recoverable by retrying the same client.
 */
const markerPath = process.env['SESSION_FAIL_ONCE_MARKER'];
const alreadyFailed = markerPath !== undefined && fs.existsSync(markerPath);
if (markerPath !== undefined && !alreadyFailed) {
	try {
		fs.writeFileSync(markerPath, String(process.pid));
	} catch {
		// If the marker cannot be written the server keeps refusing; the test
		// will surface the failed result.
	}
}

const connection = createConnection();
connection.onInitialize(() => {
	if (!alreadyFailed) {
		return new ResponseError<InitializeError>(1, 'Session marker initialization refused', { retry: false });
	}
	return {
		capabilities: {
			executeCommandProvider: {
				commands: ['sessionMarker.command']
			},
			...({ sessionTag: `pid:${process.pid}` } as object)
		}
	};
});
connection.listen();
