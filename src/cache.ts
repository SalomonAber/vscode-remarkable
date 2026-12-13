import { createHash, randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type RenderOperation = (temporaryPath: string) => Promise<void>;

/**
 * Bump to discard every existing entry on purpose. Keys describe the document
 * and nothing else: the renderer used to contribute a hash of its executable,
 * but `reMder-client` is a generated wrapper script whose bytes move whenever
 * one of its dependencies is rebuilt, so that hash invalidated the whole cache
 * on days when nothing about rendering had changed. A renderer that really does
 * start drawing differently is rare enough to handle with a forced refresh.
 *
 * v3: the content hash started dropping the bookkeeping `formatVersion: 2` nests
 * inside `cPages`. Only version 2 documents really rehash, but keeping part of
 * the cache under the previous canonicalisation to save one re-render apiece is
 * a poor trade for leaving two generations of key in the same directory.
 */
const CACHE_KEY_SCHEME = 'rmdoc-render-v3';

/**
 * Scratch a render writes beside its final path: the partial PDF, and the
 * snapshot of the source handed to the renderer. Each render names its own,
 * because `inFlight` only deduplicates within one process: the MCP server, or
 * another window sharing this directory, may be rendering the same key, and a
 * shared name let each delete the other's partial output and input snapshot.
 * The bare `KEY.pdf.tmp` an earlier version wrote is still recognised as rubble.
 */
const SCRATCH_PATTERN = /^([a-f0-9]{64})\.pdf(?:\.[a-f0-9]+)?\.tmp(\.input\.rmdoc)?$/;

/**
 * How long scratch must sit untouched before cleanup treats it as rubble.
 * `inFlight` only knows the renders *this* window started, and the cache
 * directory is shared by every window of the same install — so a peer's live
 * render looks abandoned from here, and deleting its partial PDF out from under
 * it fails that render with a complaint about the renderer. Comfortably longer
 * than the longest run `renderTimeoutSeconds` will allow, so only genuinely
 * stranded scratch ever gets old enough to qualify.
 */
const SCRATCH_GRACE_MS = 2 * 60 * 60 * 1_000;

export function calculateCacheKeyForContentHash(contentHash: string): string {
	const hash = createHash('sha256');
	hash.update(`${CACHE_KEY_SCHEME}\0rmdoc-content-sha256\0`);
	hash.update(contentHash);
	return hash.digest('hex');
}

export function getCachePath(cacheDirectory: string, cacheKey: string): string {
	if (!/^[a-f0-9]{64}$/.test(cacheKey)) {
		throw new Error('Invalid render cache key.');
	}
	return path.join(cacheDirectory, `${cacheKey}.pdf`);
}

export class RenderCache {
	private readonly inFlight = new Map<string, Promise<string>>();

	public constructor(private readonly cacheDirectory: string) {}

	public getOrRender(cacheKey: string, render: RenderOperation, force = false): Promise<string> {
		const activeRender = this.inFlight.get(cacheKey);
		if (activeRender && !force) {
			return activeRender;
		}
		// A forced refresh is how you get past a render that may no longer be right,
		// so answering it with the one already in flight would hand back exactly what
		// it is refusing. Queue behind that render instead — and behind its failure
		// too, which is the other thing a refresh is usually trying to get past.
		const restart = () => this.render(cacheKey, render, force);
		const operation = activeRender ? activeRender.then(restart, restart) : restart();
		this.inFlight.set(cacheKey, operation);
		const clearInFlight = () => {
			if (this.inFlight.get(cacheKey) === operation) {
				this.inFlight.delete(cacheKey);
			}
		};
		void operation.then(clearInFlight, clearInFlight);
		return operation;
	}

	public hasValidEntry(cacheKey: string): Promise<boolean> {
		return isValidCacheEntry(getCachePath(this.cacheDirectory, cacheKey));
	}

	/** Best effort throughout: whatever it managed to remove is reported even if it then gave up. */
	public async cleanup(maxSizeBytes: number, protectedPaths: ReadonlySet<string> = new Set()): Promise<string[]> {
		const removed: string[] = [];
		try {
			const entries = await fs.readdir(this.cacheDirectory, { withFileTypes: true });
			removed.push(...await this.removeAbandonedScratch(entries));
			const files = (await Promise.all(entries
				.filter(entry => entry.isFile() && entry.name.endsWith('.pdf'))
				.map(async entry => {
					const filePath = path.join(this.cacheDirectory, entry.name);
					return { filePath, stat: await fs.stat(filePath) };
				})))
				.filter(entry => !protectedPaths.has(entry.filePath) && !this.inFlight.has(path.basename(entry.filePath, '.pdf')))
				.sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs);
			let total = files.reduce((sum, entry) => sum + entry.stat.size, 0)
				+ (await this.protectedSize(protectedPaths));
			for (const entry of files) {
				if (total <= maxSizeBytes) {
					break;
				}
				await fs.rm(entry.filePath, { force: true });
				total -= entry.stat.size;
				removed.push(entry.filePath);
			}
		} catch {}
		return removed;
	}

	/**
	 * A render clears its own scratch as it succeeds or fails, but a process
	 * killed mid-render cannot, and what it strands is a source-sized copy of the
	 * bundle that the size cap never counted because it is not a `.pdf`. Scratch
	 * belonging to no render in flight here, and untouched for long enough that no
	 * other window can still be writing it, is therefore rubble.
	 */
	private async removeAbandonedScratch(entries: readonly Dirent[]): Promise<string[]> {
		const removed: string[] = [];
		const abandonedBefore = Date.now() - SCRATCH_GRACE_MS;
		for (const entry of entries) {
			const scratch = SCRATCH_PATTERN.exec(entry.name);
			if (!entry.isFile() || !scratch || this.inFlight.has(scratch[1])) {
				continue;
			}
			const filePath = path.join(this.cacheDirectory, entry.name);
			try {
				if ((await fs.stat(filePath)).mtimeMs > abandonedBefore) {
					continue;
				}
			} catch {
				continue;
			}
			await fs.rm(filePath, { force: true });
			removed.push(filePath);
		}
		return removed;
	}

	private async protectedSize(protectedPaths: ReadonlySet<string>): Promise<number> {
		let size = 0;
		for (const filePath of protectedPaths) {
			try { size += (await fs.stat(filePath)).size; } catch {}
		}
		return size;
	}

	private async render(cacheKey: string, render: RenderOperation, force: boolean): Promise<string> {
		const finalPath = getCachePath(this.cacheDirectory, cacheKey);
		const temporaryPath = `${finalPath}.${randomBytes(8).toString('hex')}.tmp`;
		await fs.mkdir(this.cacheDirectory, { recursive: true });
		if (!force && await isValidCacheEntry(finalPath)) {
			await markUsed(finalPath);
			return finalPath;
		}
		try {
			await render(temporaryPath);
			if (!await isValidCacheEntry(temporaryPath)) {
				throw new Error('Renderer completed without producing a PDF.');
			}
			await fs.rename(temporaryPath, finalPath);
			return finalPath;
		} catch (error) {
			await fs.rm(temporaryPath, { force: true });
			throw error;
		}
	}
}

/**
 * Eviction orders by modification time, which a render sets once and a hit never
 * moved — so a document reopened every morning looked exactly as cold as one
 * rendered once and forgotten, and a library larger than the cap evicted both
 * alike. Touching an entry as it is served makes that order least-recently-used.
 * Best effort: a filesystem that will not record the time is a reason to evict
 * imprecisely, not to fail a render that has already succeeded.
 */
async function markUsed(filePath: string): Promise<void> {
	const now = new Date();
	try {
		await fs.utimes(filePath, now, now);
	} catch {}
}

async function isValidCacheEntry(filePath: string): Promise<boolean> {
	try {
		const stat = await fs.stat(filePath);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}
