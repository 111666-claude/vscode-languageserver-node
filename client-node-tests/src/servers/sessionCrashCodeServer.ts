/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createConnection } from 'vscode-languageserver/node';

/**
 * A server that exits with a distinctive non-zero code while handling the
 * initialize request, before any initialize response is sent. Used to assert
 * that a restart result classifies the process exit code separately from the
 * JSON-RPC "connection disposed" error.
 */
const connection = createConnection();
connection.onInitialize(() => {
	process.exit(42);
});
connection.listen();
