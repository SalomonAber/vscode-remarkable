/**
 * Wraps a task so that calls arriving while it runs share one follow-up run
 * rather than each starting their own. Every caller still gets a run that began
 * after it asked, so nothing requested is skipped — only repeated.
 */
export function coalesce(task: () => Promise<void>): () => Promise<void> {
	let running: Promise<void> | undefined;
	let next: Promise<void> | undefined;
	const start = (): Promise<void> => {
		const run = task().finally(() => { if (running === run) { running = undefined; } });
		running = run;
		return run;
	};
	return () => {
		if (next) { return next; }
		if (!running) { return start(); }
		next = running.catch(() => undefined).then(() => { next = undefined; return start(); });
		return next;
	};
}
