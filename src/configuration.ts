import * as vscode from 'vscode';
import { createRendererBackend, RendererBackend } from './render-service';

/**
 * The settings read from more than one place, with their defaults kept in one
 * spot and the clamping a hand-edited `settings.json` needs — `getConfiguration`
 * hands back whatever is written there, schema or no schema.
 */

const DEFAULT_REMDER_PATH = 'reMder-client';
const DEFAULT_RENDER_TIMEOUT_SECONDS = 300;
const MIN_RENDER_TIMEOUT_SECONDS = 10;
/** Kept well under `SCRATCH_GRACE_MS` in `cache.ts`, so a live render is never mistaken for rubble. */
const MAX_RENDER_TIMEOUT_SECONDS = 3_600;
const DEFAULT_CACHE_MAX_SIZE_MB = 500;

export function remderPath(scope?: vscode.Uri): string {
	return vscode.workspace.getConfiguration('remarkablePreview', scope).get<string>('remderPath', DEFAULT_REMDER_PATH);
}

/**
 * The client a render for `scope` goes through, and how long it may take.
 * Background warming uses its own client when one is configured, so that it
 * renders beside the editor instead of queueing in front of it.
 */
export function rendererBackend(scope: vscode.Uri, purpose: 'foreground' | 'background' = 'foreground'): RendererBackend {
	const background = purpose === 'background'
		? vscode.workspace.getConfiguration('remarkablePreview', scope).get<string>('backgroundRemderPath', '').trim()
		: '';
	return createRendererBackend(background || remderPath(scope), { timeoutMs: renderTimeoutMs(scope) });
}

export function renderTimeoutMs(scope?: vscode.Uri): number {
	const seconds = vscode.workspace.getConfiguration('remarkablePreview', scope)
		.get<number>('renderTimeoutSeconds', DEFAULT_RENDER_TIMEOUT_SECONDS);
	return clamp(seconds, MIN_RENDER_TIMEOUT_SECONDS, MAX_RENDER_TIMEOUT_SECONDS, DEFAULT_RENDER_TIMEOUT_SECONDS) * 1_000;
}

export function cacheMaxSizeBytes(): number {
	const megabytes = vscode.workspace.getConfiguration('remarkablePreview')
		.get<number>('cacheMaxSizeMB', DEFAULT_CACHE_MAX_SIZE_MB);
	return clamp(megabytes, 1, Number.MAX_SAFE_INTEGER, DEFAULT_CACHE_MAX_SIZE_MB) * 1024 * 1024;
}

function clamp(value: number, low: number, high: number, fallback: number): number {
	return Math.min(high, Math.max(low, Number.isFinite(value) ? value : fallback));
}
