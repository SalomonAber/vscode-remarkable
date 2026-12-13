import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { RenderCache } from '../src/cache';
import { SourceFingerprintCache } from '../src/fingerprint';
import { createRendererBackend, RendererBackend, RenderRequest, RenderService } from '../src/render-service';
import { bundle, content, metadata, page } from './rmdoc-bundle';

function request(
	source: string,
	contents: Uint8Array,
	executable = 'reMder-client',
	mtime = 100,
	backend: RendererBackend = createRendererBackend(executable),
): RenderRequest {
	return {
		source,
		metadata: { size: contents.length, mtime },
		read: async () => contents,
		backend,
	};
}

test('background and interactive requests share the same cached render', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const contents = Buffer.from('rmdoc contents');
		const warmed = await service.getOrRender(request('file:///workspace/note.rmdoc', contents));
		const opened = await service.getOrRender(request('file:///workspace/note.rmdoc', contents));

		assert.equal(renders, 1);
		assert.equal(opened.pdfPath, warmed.pdfPath);
		assert.equal(opened.contentHash, warmed.contentHash);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('changed source metadata and contents create a new warmed render', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-change-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const source = 'file:///workspace/note.rmdoc';
		const first = Buffer.from('first');
		const second = Buffer.from('second');
		const initial = await service.getOrRender(request(source, first));
		service.invalidate(source);
		const changed = await service.getOrRender(request(source, second, 'reMder-client', 200));

		assert.equal(renders, 2);
		assert.notEqual(changed.pdfPath, initial.pdfPath);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('reading a document on the tablet reuses the cached render', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-reopened-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const source = 'file:///workspace/note.rmdoc';
		const strokes = page('%RM-strokes-page-1');
		const drawn = bundle([strokes, content({ customZoomScale: 1 }), metadata({ lastOpened: '1700000000000' })]);
		// Scrolling rewrites the saved viewport and the open timestamp, so the file
		// the watcher sees is bigger, newer and byte-different without the drawing
		// having changed. A re-export repacks the members on top of that.
		const scrolled = bundle(
			[metadata({ lastOpened: '1700000900000', lastOpenedPage: 7 }), content({ customZoomScale: 2.5, zoomMode: 'customFit' }), { ...strokes, stored: true }],
			{ comment: 'exported again' },
		);

		const first = await service.getOrRender(request(source, drawn, 'reMder-client', 100));
		service.invalidate(source);
		const second = await service.getOrRender(request(source, scrolled, 'reMder-client', 200));

		assert.notEqual(Buffer.compare(drawn, scrolled), 0);
		assert.equal(renders, 1);
		assert.equal(second.pdfPath, first.pdfPath);
		assert.equal(second.contentHash, first.contentHash);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('a forced refresh reports the cache honestly and renders again', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-forced-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const source = 'file:///workspace/note.rmdoc';
		const contents = Buffer.from('rmdoc contents');
		await service.getOrRender(request(source, contents));
		const logs: string[] = [];
		const refreshed = await service.getOrRender({ ...request(source, contents), force: true, log: message => logs.push(message) });

		assert.equal(renders, 2);
		// The entry was there and was good; this render passed it over on purpose,
		// which is a thing to say about the refresh and not about the cache.
		assert.deepEqual(logs.filter(message => message.startsWith('cache ')), ['cache hit']);
		assert.ok(logs.includes('forced refresh; re-rendering anyway'));
		assert.equal(await fs.readFile(refreshed.pdfPath, 'utf8'), '%PDF-2');
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('an entry evicted under the size cap is rendered again on the next open', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-evicted-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const source = 'file:///workspace/note.rmdoc';
		const contents = Buffer.from('rmdoc contents');
		const first = await service.getOrRender(request(source, contents));
		// Eviction leaves the remembered fingerprint describing a file whose render
		// is gone. The source itself never moved, so nothing invalidates it, and the
		// reread behind a reused fingerprint is what recovers.
		await fs.rm(first.pdfPath, { force: true });
		const reopened = await service.getOrRender(request(source, contents));

		assert.equal(renders, 2);
		assert.equal(reopened.pdfPath, first.pdfPath);
		assert.equal(reopened.contentHash, first.contentHash);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('a render reads the source once, however the content hash was arrived at', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-reads-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => { renders += 1; await fs.writeFile(outputPath, '%PDF'); },
		);
		const contents = Buffer.from('rmdoc contents');
		let reads = 0;
		const open = () => service.getOrRender({
			source: 'file:///workspace/note.rmdoc',
			metadata: { size: contents.length, mtime: 100 },
			read: async () => { reads += 1; return contents; },
			backend: createRendererBackend('reMder-client'),
		});

		const first = await open();
		// An eviction sends the next open back to the file, because a reused
		// fingerprint is only a guess that nothing changed. That read is the one the
		// render needs anyway, so it is handed on as the snapshot rather than repeated.
		await fs.rm(first.pdfPath, { force: true });
		await open();
		// A hit reads nothing at all.
		await open();

		assert.equal(renders, 2);
		assert.equal(reads, 2);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('a fingerprint found wrong on rereading is corrected rather than doubted on every open', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-corrected-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => { renders += 1; await fs.writeFile(outputPath, '%PDF'); },
		);
		let contents = Buffer.from('first');
		let reads = 0;
		const open = () => service.getOrRender({
			source: 'file:///workspace/note.rmdoc',
			metadata: { size: 5, mtime: 100 },
			read: async () => { reads += 1; return contents; },
			backend: createRendererBackend('reMder-client'),
		});

		const first = await open();
		// Rewritten at the same size within one mtime tick, with no watcher event to
		// invalidate it, and the old render evicted: the remembered hash is now wrong,
		// and the reread behind the cache miss is what finds that out.
		contents = Buffer.from('other');
		await fs.rm(first.pdfPath, { force: true });
		const second = await open();
		assert.notEqual(second.contentHash, first.contentHash);
		// The corrected hash is a hit, so this open reads nothing.
		const third = await open();

		assert.equal(third.contentHash, second.contentHash);
		assert.equal(reads, 2);
		assert.equal(renders, 2);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('different client commands targeting one renderer instance are serialized', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-serial-'));
	let releaseFirst = () => {};
	try {
		let firstStarted = () => {};
		const firstDidStart = new Promise<void>(resolve => { firstStarted = resolve; });
		const firstCanFinish = new Promise<void>(resolve => { releaseFirst = resolve; });
		const started: string[] = [];
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, contents, outputPath) => {
				const document = Buffer.from(contents).toString('utf8');
				started.push(document);
				if (document === 'first') {
					firstStarted();
					await firstCanFinish;
				}
				await fs.writeFile(outputPath, `%PDF-${document}`);
			},
		);
		const first = Buffer.from('first');
		const second = Buffer.from('second');
		const firstRequest = request('file:///workspace/first.rmdoc', first, 'first-client', 100,
			createRendererBackend('first-client', { instanceKey: 'shared-instance' }));
		const firstRender = service.getOrRender(firstRequest);
		await firstDidStart;
		const secondRequest = request('file:///workspace/second.rmdoc', second, 'second-client', 100,
			createRendererBackend('second-client', { instanceKey: 'shared-instance' }));
		const secondRender = service.getOrRender(secondRequest);
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepEqual(started, ['first']);
		releaseFirst();
		await Promise.all([firstRender, secondRender]);
		assert.deepEqual(started, ['first', 'second']);
	} finally {
		releaseFirst();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('separate renderer instances can render concurrently and share cached renders', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-instances-'));
	let releaseForeground = () => {};
	try {
		let foregroundStarted = () => {};
		const foregroundDidStart = new Promise<void>(resolve => { foregroundStarted = resolve; });
		const foregroundCanFinish = new Promise<void>(resolve => { releaseForeground = resolve; });
		const started: string[] = [];
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (executable, contents, outputPath) => {
				started.push(executable);
				if (executable === 'foreground-client') {
					foregroundStarted();
					await foregroundCanFinish;
				}
				await fs.writeFile(outputPath, `%PDF-${Buffer.from(contents).toString('utf8')}`);
			},
		);
		const foregroundContents = Buffer.from('foreground');
		const foregroundRender = service.getOrRender(request('file:///workspace/foreground.rmdoc', foregroundContents, 'foreground-client'));
		await foregroundDidStart;
		const backgroundContents = Buffer.from('background');
		const backgroundRequest = request('file:///workspace/background.rmdoc', backgroundContents, 'background-client', 100,
			createRendererBackend('background-client'));
		await service.getOrRender(backgroundRequest);

		assert.deepEqual(started, ['foreground-client', 'background-client']);
		releaseForeground();
		await foregroundRender;

		const warmed = await service.getOrRender(request('file:///workspace/background.rmdoc', backgroundContents, 'foreground-client'));
		assert.equal(started.length, 2);
		assert.match(warmed.pdfPath, /\.pdf$/);
	} finally {
		releaseForeground();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test('a rebuilt renderer reuses the cached render', async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remarkable-render-service-rebuilt-'));
	try {
		let renders = 0;
		const service = new RenderService(
			new RenderCache(directory),
			new SourceFingerprintCache(),
			async (_executable, _contents, outputPath) => {
				renders += 1;
				await fs.writeFile(outputPath, `%PDF-${renders}`);
			},
		);
		const source = 'file:///workspace/note.rmdoc';
		const contents = Buffer.from('rmdoc contents');
		// The client is a wrapper script, so a dependency bump gives it a new path
		// and new bytes without changing how anything is drawn. Keys describe the
		// document only, so yesterday's render still answers today's open.
		const before = await service.getOrRender(request(source, contents, '/nix/store/aaa-reMder-client/bin/reMder-client'));
		service.invalidate(source);
		const after = await service.getOrRender(request(source, contents, '/nix/store/bbb-reMder-client/bin/reMder-client'));

		assert.equal(renders, 1);
		assert.equal(after.pdfPath, before.pdfPath);
		assert.equal(after.contentHash, before.contentHash);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});
