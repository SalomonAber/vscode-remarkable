import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';

const OUTPUT_LIMIT = 16 * 1024;

/** How long a renderer asked to stop gets before it is killed outright. */
const TERMINATION_GRACE_MS = 5_000;

export interface ProcessResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

export type ProcessRunner = (executable: string, args: readonly string[], timeoutMs?: number) => Promise<ProcessResult>;

export interface RenderOptions {
	/**
	 * Stop the renderer if it has not finished by then. Without one, a client that
	 * never returns — a wedged reMder instance, a stuck VM — leaves its promise
	 * pending forever, which keeps the cache entry in flight, blocks every other
	 * document behind it in the per-instance queue, and cannot be refreshed out of.
	 */
	timeoutMs?: number;
	runner?: ProcessRunner;
}

export class RendererError extends Error {
	public constructor(public readonly summary: string, public readonly result?: ProcessResult) {
		super(summary);
		this.name = 'RendererError';
	}
}

export async function renderDocument(executable: string, inputPath: string, outputPath: string, options: RenderOptions = {}): Promise<ProcessResult> {
	const { runner = spawnProcess, timeoutMs } = options;
	const result = await runner(executable, [inputPath, outputPath], timeoutMs);
	if (result.exitCode !== 0) {
		const status = result.exitCode === null ? `signal ${result.signal ?? 'unknown'}` : `exit code ${result.exitCode}`;
		const detail = summarizeOutput(result.stderr || result.stdout);
		throw new RendererError(detail ? `${status}: ${detail}` : status, result);
	}
	return result;
}

/** Render an immutable source snapshot so the cache key always describes the rendered bytes. */
export async function renderSnapshot(executable: string, contents: Uint8Array, outputPath: string, options: RenderOptions = {}): Promise<ProcessResult> {
	const inputPath = `${outputPath}.input.rmdoc`;
	try {
		await fs.writeFile(inputPath, contents);
		return await renderDocument(executable, inputPath, outputPath, options);
	} finally {
		await fs.rm(inputPath, { force: true });
	}
}

/** Process groups are POSIX-only; elsewhere a renderer can only be stopped as a single process. */
const USE_PROCESS_GROUPS = process.platform !== 'win32';

/** Kills every renderer still running, so none outlives the extension that started it. */
const runningRenderers = new Set<() => void>();

export function stopRunningRenderers(): void {
	for (const stop of [...runningRenderers]) { stop(); }
}

async function spawnProcess(executable: string, args: readonly string[], timeoutMs?: number): Promise<ProcessResult> {
	return new Promise((resolve, reject) => {
		// Its own process group, so stopping it reaches what it started too: reMder-client
		// is a script that runs ssh as a child, and an ssh left behind keeps the output
		// pipes open after the script itself is gone.
		const child = spawn(executable, [...args], { shell: false, windowsHide: true, detached: USE_PROCESS_GROUPS });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let stdoutLength = 0;
		let stderrLength = 0;
		let expiry: ReturnType<typeof setTimeout> | undefined;
		let escalation: ReturnType<typeof setTimeout> | undefined;
		let expired = false;
		let exited = false;
		let settled = false;
		const stopTimers = () => {
			if (expiry) { clearTimeout(expiry); }
			if (escalation) { clearTimeout(escalation); }
		};
		const kill = () => { signalRenderer(child, 'SIGKILL'); runningRenderers.delete(kill); };
		runningRenderers.add(kill);
		const rejectExpired = () => {
			if (settled) { return; }
			settled = true;
			// Whatever survived the group signal may still hold the pipes, and "close"
			// waits for every holder; the render is over either way.
			child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
			// Said as a timeout rather than as the signal it exited on, which would
			// read as the renderer having crashed on its own.
			reject(new RendererError(`${executable} did not finish within ${describeLimit(timeoutMs!)} and was stopped.`));
		};
		if (timeoutMs !== undefined && timeoutMs > 0) {
			expiry = setTimeout(() => {
				expired = true;
				// Asked politely first, so a client that can still unwind gets to tell
				// its renderer to stop rather than being severed from it.
				signalRenderer(child, 'SIGTERM');
				escalation = setTimeout(() => { kill(); rejectExpired(); }, TERMINATION_GRACE_MS);
				if (exited) { rejectExpired(); }
			}, timeoutMs);
		}
		child.stdout.on('data', (chunk: Buffer) => {
			if (stdoutLength < OUTPUT_LIMIT) {
				stdout.push(chunk.subarray(0, OUTPUT_LIMIT - stdoutLength));
				stdoutLength += chunk.length;
			}
		});
		child.stderr.on('data', (chunk: Buffer) => {
			if (stderrLength < OUTPUT_LIMIT) {
				stderr.push(chunk.subarray(0, OUTPUT_LIMIT - stderrLength));
				stderrLength += chunk.length;
			}
		});
		child.once('error', error => {
			stopTimers();
			runningRenderers.delete(kill);
			if (settled) { return; }
			settled = true;
			reject(new RendererError(`Failed to start ${executable}: ${error.message}`));
		});
		child.once('exit', () => {
			exited = true;
			if (expired) { rejectExpired(); }
		});
		child.once('close', (exitCode, signal) => {
			if (expired) {
				// The escalation still goes ahead: the pipes closing says nothing about a
				// grandchild that shrugged off SIGTERM, only that it let go of them.
				rejectExpired();
				return;
			}
			stopTimers();
			runningRenderers.delete(kill);
			if (settled) { return; }
			settled = true;
			resolve({
				exitCode,
				signal,
				stdout: Buffer.concat(stdout).toString('utf8'),
				stderr: Buffer.concat(stderr).toString('utf8'),
			});
		});
	});
}

function signalRenderer(child: ChildProcess, signal: NodeJS.Signals): void {
	if (USE_PROCESS_GROUPS && child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch (error) {
			// The whole group is already gone.
			if ((error as NodeJS.ErrnoException).code === 'ESRCH') { return; }
		}
	}
	child.kill(signal);
}

function describeLimit(timeoutMs: number): string {
	return timeoutMs >= 1_000 ? `${Math.round(timeoutMs / 1_000)}s` : `${timeoutMs}ms`;
}

function summarizeOutput(output: string): string {
	const normalized = output.trim().replace(/\s+/g, ' ');
	return normalized.length > 500 ? `${normalized.slice(0, 497)}...` : normalized;
}
