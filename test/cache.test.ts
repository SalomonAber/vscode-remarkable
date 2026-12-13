import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { calculateCacheKeyForContentHash, getCachePath, RenderCache } from '../src/cache';

test('cache key changes when the content hash changes', () => {
	assert.notEqual(calculateCacheKeyForContentHash('first'), calculateCacheKeyForContentHash('second'));
});

test('an identical content hash produces an identical cache key', () => {
	assert.equal(calculateCacheKeyForContentHash('same'), calculateCacheKeyForContentHash('same'));
});

test('cache path is confined to the cache directory', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-cache-path-'));
	try {
		const key = 'a'.repeat(64);
		const cachePath = getCachePath(directory, key);
		assert.equal(path.dirname(cachePath), directory);
		assert.equal(path.basename(cachePath), `${key}.pdf`);
		assert.throws(() => getCachePath(directory, '../escape'));
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('successful render is promoted atomically into the cache', async () => {
	await withCache(async (cache, directory) => {
		const key = 'b'.repeat(64);
		let scratch = '';
		const result = await cache.getOrRender(key, async temporaryPath => {
			scratch = temporaryPath;
			assert.equal(path.dirname(temporaryPath), directory);
			assert.match(path.basename(temporaryPath), new RegExp(`^${key}\\.pdf\\.[a-f0-9]+\\.tmp$`));
			await fs.writeFile(temporaryPath, '%PDF-rendered');
		});
		assert.equal(await fs.readFile(result, 'utf8'), '%PDF-rendered');
		await assert.rejects(fs.stat(scratch));
		assert.deepEqual(await fs.readdir(directory), [path.basename(result)]);
	});
});

test('renders of one key in separate processes do not share scratch', async () => {
	await withCache(async (cache, directory) => {
		// `inFlight` cannot see across processes: the MCP server, or another window on
		// the same cache directory, can be rendering the same document at the same
		// time. Neither may clear or claim the other's partial output.
		const peerProcess = new RenderCache(directory);
		const key = 'b'.repeat(64);
		let announced: (() => void) | undefined;
		let release: (() => void) | undefined;
		const peerWritingScratch = new Promise<void>(resolve => { announced = resolve; });
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const scratch: string[] = [];
		const slow = peerProcess.getOrRender(key, async temporaryPath => {
			scratch.push(temporaryPath);
			const handle = await fs.open(temporaryPath, 'w');
			await handle.write('%PDF-peer-page-1');
			announced?.();
			await blocked;
			await handle.write('%PDF-peer-page-2');
			await handle.close();
		});
		await peerWritingScratch;
		const fast = await cache.getOrRender(key, async temporaryPath => {
			scratch.push(temporaryPath);
			await fs.writeFile(temporaryPath, '%PDF-here');
		});
		release?.();

		assert.notEqual(scratch[0], scratch[1]);
		assert.equal(await slow, fast);
		assert.equal(await fs.readFile(fast, 'utf8'), '%PDF-peer-page-1%PDF-peer-page-2');
		assert.deepEqual(await fs.readdir(directory), [path.basename(fast)]);
	});
});

test('normal open uses the cache and refresh replaces it', async () => {
	await withCache(async cache => {
		const key = 'e'.repeat(64);
		let renders = 0;
		const render = async (temporaryPath: string) => {
			renders += 1;
			await fs.writeFile(temporaryPath, `%PDF-${renders}`);
		};
		const firstPath = await cache.getOrRender(key, render);
		await cache.getOrRender(key, render);
		assert.equal(renders, 1);
		await cache.getOrRender(key, render, true);
		assert.equal(renders, 2);
		assert.equal(await fs.readFile(firstPath, 'utf8'), '%PDF-2');
	});
});

test('failed render leaves no valid cache entry', async () => {
	await withCache(async (cache, directory) => {
		const key = 'c'.repeat(64);
		await assert.rejects(cache.getOrRender(key, async temporaryPath => {
			await fs.writeFile(temporaryPath, 'partial');
			throw new Error('render failed');
		}), /render failed/);
		assert.deepEqual(await fs.readdir(directory), []);
	});
});

test('a failed forced refresh preserves the last known-good cache entry', async () => {
	await withCache(async cache => {
		const key = 'f'.repeat(64);
		const existing = await cache.getOrRender(key, async temporaryPath => { await fs.writeFile(temporaryPath, '%PDF-known-good'); });
		await assert.rejects(cache.getOrRender(key, async temporaryPath => {
			await fs.writeFile(temporaryPath, '%PDF-incomplete');
			throw new Error('renderer failed');
		}, true), /renderer failed/);
		assert.equal(await fs.readFile(existing, 'utf8'), '%PDF-known-good');
	});
});

test('concurrent rendering for one key is deduplicated', async () => {
	await withCache(async cache => {
		const key = 'd'.repeat(64);
		let renders = 0;
		let releaseRender: (() => void) | undefined;
		const blocked = new Promise<void>(resolve => { releaseRender = resolve; });
		const render = async (temporaryPath: string) => {
			renders += 1;
			await blocked;
			await fs.writeFile(temporaryPath, '%PDF-shared');
		};
		const first = cache.getOrRender(key, render);
		const second = cache.getOrRender(key, render);
		releaseRender?.();
		const [firstPath, secondPath] = await Promise.all([first, second]);
		assert.equal(renders, 1);
		assert.equal(firstPath, secondPath);
	});
});

test('cache cleanup removes oldest unused entries first', async () => {
	await withCache(async (cache, directory) => {
		const oldPath = getCachePath(directory, '1'.repeat(64));
		const newPath = getCachePath(directory, '2'.repeat(64));
		await fs.writeFile(oldPath, '%PDF-old');
		await fs.writeFile(newPath, '%PDF-new');
		await fs.utimes(oldPath, new Date(1_000), new Date(1_000));
		await fs.utimes(newPath, new Date(2_000), new Date(2_000));
		assert.deepEqual(await cache.cleanup(8), [oldPath]);
		await assert.rejects(fs.stat(oldPath));
		await fs.stat(newPath);
	});
});

test('serving an entry from the cache moves it to the back of the eviction queue', async () => {
	await withCache(async (cache, directory) => {
		const reopened = '6'.repeat(64);
		const forgotten = '7'.repeat(64);
		const render = (contents: string) => async (temporaryPath: string) => { await fs.writeFile(temporaryPath, contents); };
		await cache.getOrRender(reopened, render('%PDF-warm'));
		await cache.getOrRender(forgotten, render('%PDF-cold'));
		const reopenedPath = getCachePath(directory, reopened);
		const forgottenPath = getCachePath(directory, forgotten);
		await fs.utimes(reopenedPath, new Date(1_000), new Date(1_000));
		await fs.utimes(forgottenPath, new Date(2_000), new Date(2_000));

		// Rendered first, but served since, so it is now the newer of the two.
		await cache.getOrRender(reopened, render('%PDF-unused'));
		assert.deepEqual(await cache.cleanup('%PDF-warm'.length), [forgottenPath]);
		assert.equal(await fs.readFile(reopenedPath, 'utf8'), '%PDF-warm');
	});
});

test('cache cleanup clears scratch left behind by a killed render', async () => {
	await withCache(async (cache, directory) => {
		const abandoned = getCachePath(directory, '8'.repeat(64));
		// Per-render scratch, and the shared name an earlier version used.
		const scratch = [
			`${abandoned}.0123abcd.tmp`, `${abandoned}.0123abcd.tmp.input.rmdoc`,
			`${abandoned}.tmp`, `${abandoned}.tmp.input.rmdoc`,
		];
		const stranded = new Date(Date.now() - 3 * 60 * 60 * 1_000);
		for (const file of scratch) {
			await fs.writeFile(file, 'partial');
			await fs.utimes(file, stranded, stranded);
		}

		// Nothing is over the cap, so only the rubble should go.
		assert.deepEqual((await cache.cleanup(1024 * 1024)).sort(), [...scratch].sort());
		assert.deepEqual(await fs.readdir(directory), []);
	});
});

test('cache cleanup leaves scratch another window is still writing alone', async () => {
	await withCache(async (cache, directory) => {
		// One cache instance per window, one directory under globalStorage for all of
		// them: a peer's live render is in no `inFlight` map this window can see, and
		// deleting the partial PDF out from under it fails a render that was fine.
		const peerWindow = new RenderCache(directory);
		const key = 'a'.repeat(64);
		let announced: (() => void) | undefined;
		let release: (() => void) | undefined;
		const scratchWritten = new Promise<void>(resolve => { announced = resolve; });
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const inFlight = peerWindow.getOrRender(key, async temporaryPath => {
			const handle = await fs.open(temporaryPath, 'w');
			await handle.write('%PDF-page-1');
			announced?.();
			await blocked;
			await handle.write('%PDF-page-2');
			await handle.close();
		});
		await scratchWritten;

		assert.deepEqual(await cache.cleanup(1024 * 1024), []);
		release?.();
		assert.match(await fs.readFile(await inFlight, 'utf8'), /^%PDF-page-1/);
	});
});

test('a forced refresh during a render does not settle for that render', async () => {
	await withCache(async cache => {
		const key = 'a'.repeat(64);
		let renders = 0;
		let started: (() => void) | undefined;
		let release: (() => void) | undefined;
		const didStart = new Promise<void>(resolve => { started = resolve; });
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const render = async (temporaryPath: string) => {
			renders += 1;
			if (renders === 1) { started?.(); await blocked; }
			await fs.writeFile(temporaryPath, `%PDF-${renders}`);
		};
		// The background warmer is already rendering this document, possibly with the
		// renderer the refresh exists to get past, so the refresh has to wait its turn
		// rather than be answered with the very render it is refusing.
		const warming = cache.getOrRender(key, render, false);
		await didStart;
		const refreshed = cache.getOrRender(key, render, true);
		release?.();
		const [warm, fresh] = await Promise.all([warming, refreshed]);

		assert.equal(renders, 2);
		assert.equal(warm, fresh);
		assert.equal(await fs.readFile(fresh, 'utf8'), '%PDF-2');
	});
});

test('cache cleanup leaves the scratch of a render still in flight alone', async () => {
	await withCache(async cache => {
		const key = '9'.repeat(64);
		let release: (() => void) | undefined;
		let reportScratch: (() => void) | undefined;
		let scratch = '';
		const blocked = new Promise<void>(resolve => { release = resolve; });
		// The cache opens the directory before it calls the renderer, so the scratch
		// has to announce itself rather than be waited for by a turn of the event loop.
		const scratchWritten = new Promise<void>(resolve => { reportScratch = resolve; });
		const inFlight = cache.getOrRender(key, async temporaryPath => {
			scratch = temporaryPath;
			await fs.writeFile(temporaryPath, '%PDF-partial');
			await fs.writeFile(`${temporaryPath}.input.rmdoc`, 'PK-source-snapshot');
			reportScratch?.();
			await blocked;
			await fs.writeFile(temporaryPath, '%PDF-complete');
		});
		await scratchWritten;

		assert.deepEqual(await cache.cleanup(1024 * 1024), []);
		await fs.stat(scratch);
		await fs.stat(`${scratch}.input.rmdoc`);
		release?.();
		assert.equal(await fs.readFile(await inFlight, 'utf8'), '%PDF-complete');
	});
});

test('cache cleanup preserves active and in-flight entries', async () => {
	await withCache(async (cache, directory) => {
		const activePath = getCachePath(directory, '3'.repeat(64));
		const removablePath = getCachePath(directory, '4'.repeat(64));
		await fs.writeFile(activePath, '%PDF-active');
		await fs.writeFile(removablePath, '%PDF-old');
		await fs.utimes(removablePath, new Date(1_000), new Date(1_000));
		const key = '5'.repeat(64);
		let release: (() => void) | undefined;
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const inFlight = cache.getOrRender(key, async temporaryPath => { await blocked; await fs.writeFile(temporaryPath, '%PDF-in-flight'); });
		await new Promise(resolve => setImmediate(resolve));
		await cache.cleanup(1, new Set([activePath]));
		await fs.stat(activePath);
		await assert.rejects(fs.stat(removablePath));
		release?.();
		await inFlight;
	});
});

async function withCache(run: (cache: RenderCache, directory: string) => Promise<void>): Promise<void> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-cache-'));
	try {
		await run(new RenderCache(directory), directory);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
}
