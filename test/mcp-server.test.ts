import * as assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { assertGone } from './processes';

const SERVER = path.join(__dirname, '..', 'src', 'mcp-server.js');

// The MCP server is its own process, so the extension's deactivate never reaches
// its renders. Each way it can go away has to stop them itself, or the renderer's
// ssh outlives it exactly as it used to outlive a timed-out render.
for (const [shutdown, stop] of [
	['the client closing stdin', (server: ChildProcess) => { server.stdin!.end(); }],
	['SIGTERM', (server: ChildProcess) => { server.kill('SIGTERM'); }],
] as const) {
	test(`an MCP server shut down by ${shutdown} takes its running render with it`, { skip: process.platform === 'win32' }, async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-mcp-shutdown-'));
		let server: ChildProcess | undefined;
		try {
			const workspacePath = path.join(directory, 'workspace');
			const pidFile = path.join(directory, 'grandchild.pid');
			const executable = path.join(directory, 'reMder-client');
			await fs.mkdir(workspacePath);
			await fs.writeFile(path.join(workspacePath, 'note.rmdoc'), 'rmdoc contents');
			await fs.writeFile(executable, `#!/bin/sh\nsleep 1000 &\necho $! > '${pidFile}'\nwait\n`, { mode: 0o755 });
			server = spawn(process.execPath, [SERVER], {
				stdio: ['pipe', 'pipe', 'inherit'],
				env: {
					...process.env,
					REMARKABLE_PREVIEW_MCP_CONFIG: JSON.stringify({
						cacheDirectory: path.join(directory, 'cache'),
						version: '0.0.0',
						workspaces: [{ root: workspacePath, remderPath: executable, renderTimeoutMs: 60_000 }],
					}),
				},
			});
			const exited = new Promise<NodeJS.Signals | null>(resolve => server!.once('exit', (_code, signal) => resolve(signal)));
			for (const message of [
				{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
				{ jsonrpc: '2.0', method: 'notifications/initialized' },
				{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'view_remarkable_pdf', arguments: { path: 'note.rmdoc' } } },
			]) {
				server.stdin!.write(`${JSON.stringify(message)}\n`);
			}
			const pid = await waitForPid(pidFile);

			stop(server);
			const signal = await Promise.race([
				exited,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the MCP server did not exit')), 5_000)),
			]);
			if (shutdown === 'SIGTERM') { assert.equal(signal, 'SIGTERM'); }
			await assertGone(pid);
		} finally {
			if (server && server.exitCode === null && server.signalCode === null) { server.kill('SIGKILL'); }
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
}

async function waitForPid(file: string, withinMs = 10_000): Promise<number> {
	const deadline = Date.now() + withinMs;
	for (;;) {
		const pid = Number(await fs.readFile(file, 'utf8').catch(() => ''));
		if (pid > 0) { return pid; }
		if (Date.now() > deadline) { assert.fail('the renderer never started'); }
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}
