import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { coalesce } from '../src/coalesce';

function gated() {
	let runs = 0;
	let active = 0;
	let overlapped = false;
	const releases: (() => void)[] = [];
	const task = coalesce(async () => {
		runs += 1;
		active += 1;
		overlapped ||= active > 1;
		await new Promise<void>(resolve => releases.push(resolve));
		active -= 1;
	});
	const releaseNext = async () => {
		while (!releases.length) { await new Promise(resolve => setImmediate(resolve)); }
		releases.shift()!();
	};
	return { task, releaseNext, get runs() { return runs; }, get overlapped() { return overlapped; } };
}

test('calls arriving during a run share a single follow-up run', async () => {
	// A scan of a warm cache finishes document after document within moments,
	// and each one asks for a cleanup that lists and stats the whole directory.
	const subject = gated();
	const first = subject.task();
	const queued = [subject.task(), subject.task(), subject.task()];
	assert.equal(queued[0], queued[1]);
	assert.equal(queued[1], queued[2]);

	await subject.releaseNext();
	await first;
	await subject.releaseNext();
	await Promise.all(queued);

	assert.equal(subject.runs, 2);
	assert.equal(subject.overlapped, false);
});

test('a call after everything settled starts a fresh run', async () => {
	const subject = gated();
	const first = subject.task();
	await subject.releaseNext();
	await first;
	const second = subject.task();
	await subject.releaseNext();
	await second;

	assert.equal(subject.runs, 2);
});

test('a call made as a run settles waits for the follow-up instead of overlapping it', async () => {
	const subject = gated();
	const first = subject.task();
	const queued = subject.task();
	// Called the moment the first run settles: nothing is running any more, but
	// the follow-up has not started yet. Asking then must join it rather than
	// start a run of its own beside it.
	const late = first.then(() => subject.task());
	await subject.releaseNext();
	await subject.releaseNext();
	await Promise.all([queued, late]);

	assert.equal(subject.runs, 2);
	assert.equal(subject.overlapped, false);
});

test('a failed run does not prevent the follow-up', async () => {
	let runs = 0;
	const task = coalesce(async () => {
		runs += 1;
		await new Promise(resolve => setImmediate(resolve));
		if (runs === 1) { throw new Error('first run failed'); }
	});
	const first = task();
	const queued = task();
	await assert.rejects(first, /first run failed/);
	await queued;
	assert.equal(runs, 2);
});
