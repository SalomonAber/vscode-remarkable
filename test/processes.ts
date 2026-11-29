import * as assert from 'node:assert/strict';

/** Waits for a process to disappear; an orphan is reaped by init, which may take a moment. */
export async function assertGone(pid: number, withinMs = 2_000): Promise<void> {
	assert.ok(Number.isInteger(pid) && pid > 0, `invalid pid ${pid}`);
	const deadline = Date.now() + withinMs;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
			return;
		}
		if (Date.now() > deadline) {
			process.kill(pid, 'SIGKILL');
			assert.fail(`process ${pid} is still running`);
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}
