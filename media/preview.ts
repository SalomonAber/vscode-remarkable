import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';

/**
 * The reading surface. pdf.js's PDFViewer component brings the text and
 * annotation layers (so links are clickable and text is selectable), page
 * virtualisation and Ctrl+F, but no chrome of its own — the preview stays a
 * plain vertical run of pages with a status overlay for loading and failures.
 */

/** Enough to put the reader back exactly where they were, across reloads and restarts. */
interface ViewState {
	page: number;
	/** `currentScaleValue`, so a fitting mode like `page-width` survives as itself. */
	scale: string;
	top: number;
	left: number;
}

type HostMessage = { type?: string; uri?: string; message?: string };

declare const acquireVsCodeApi: () => { postMessage(message: unknown): void };
declare global {
	interface Window {
		__remarkableWorkerUri: string;
		__remarkableViewState: ViewState | null;
		/** Set when a sibling view already had this document rendered; see below. */
		__remarkableInitialPdf: string | null;
	}
}

const status = document.getElementById('status')!;
const defaultScale = 'page-width';
const reportDelayMs = 250;

const vscode = acquireVsCodeApi();
// A render the host already had sits at the head of the queue rather than arriving
// as a message, because a message posted while this webview is still loading is
// dropped. Anything the host posts afterwards queues behind it and, being newer,
// supersedes it the same way any refresh does.
const queued: HostMessage[] = window.__remarkableInitialPdf
	? [{ type: 'pdf', uri: window.__remarkableInitialPdf }]
	: [];
let deliver: (message: HostMessage) => void = message => { queued.push(message); };
let reportTimer: ReturnType<typeof setTimeout> | undefined;
let pagesReady = false;
/** Best known position: restored from the host, then kept current as the reader moves. */
let view: ViewState | undefined = window.__remarkableViewState ?? undefined;

// Subscribe before the viewer exists. The host posts the first PDF as soon as the
// webview loads, and the component below can only be brought in asynchronously.
window.addEventListener('message', event => deliver(event.data as HostMessage));

pdfjsLib.GlobalWorkerOptions.workerSrc = window.__remarkableWorkerUri;
// The viewer component is a webpack bundle that destructures the library off the
// global object at its top level instead of importing it, so it can only be
// loaded after this assignment — hence the dynamic import in start(). pdf.js also
// sets this itself, but relying on that side effect would make the ordering
// incidental rather than stated.
(globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjsLib;

void start();

async function start(): Promise<void> {
	const { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } = await import('pdfjs-dist/web/pdf_viewer.mjs');
	let loaded: PDFDocumentProxy | undefined;
	let loadGeneration = 0;
	let loads: Promise<void> = Promise.resolve();

	const eventBus = new EventBus();
	const linkService = new PDFLinkService({
		eventBus,
		// VS Code opens http(s) anchors in the system browser, so external links
		// work as long as they carry a target the webview will not navigate itself.
		externalLinkTarget: LinkTarget.BLANK,
		externalLinkRel: 'noopener noreferrer nofollow',
	});
	const findController = new PDFFindController({ eventBus, linkService });
	const container = document.getElementById('viewerContainer') as HTMLDivElement;
	const viewer = new PDFViewer({
		container,
		viewer: document.getElementById('viewer') as HTMLDivElement,
		eventBus,
		linkService,
		findController,
		// Draws link annotations without turning form fields into live inputs; the
		// preview is read-only.
		annotationMode: pdfjsLib.AnnotationMode.ENABLE,
		removePageBorders: true,
		// PDFViewer would otherwise build a GenericL10n that fetches locale bundles,
		// which a webview under this CSP cannot do.
		l10n: {
			getLanguage: () => 'en-us',
			getDirection: () => 'ltr',
			get: async (_ids: unknown, _args?: unknown, fallback?: string) => fallback ?? '',
			translate: async () => undefined,
			pause: () => undefined,
			resume: () => undefined,
		},
	});
	linkService.setViewer(viewer);

	const hasSize = (): boolean => container.clientWidth > 0 && container.clientHeight > 0;
	/** Pages are in but the container had no size to fit or position them against. */
	let awaitingSize = false;
	const present = (): void => {
		awaitingSize = false;
		viewer.currentScaleValue = view?.scale || defaultScale;
		if (view) {
			// The destination shape pdf.js uses itself to restore a remembered position.
			viewer.scrollPageIntoView({ pageNumber: view.page, destArray: [null, { name: 'XYZ' }, view.left, view.top, null] });
		}
		pagesReady = true;
		status.classList.add('hidden');
	};

	// A tab restored with the window loads before VS Code lays it out, so its
	// pages can arrive while the container is still 0×0: the fit fails, and the
	// viewer — which leaves watching its container's size to the embedder — never
	// draws a page once space does appear. Fitting and positioning wait for a size.
	eventBus.on('pagesinit', () => { if (hasSize()) { present(); } else { awaitingSize = true; } });

	new ResizeObserver(() => {
		if (!hasSize()) { return; }
		if (awaitingSize) { present(); return; }
		if (!pagesReady) { return; }
		// Refit modes like `page-width` to the new size, as pdf.js's own app does,
		// and draw whatever pages the resize has brought into view.
		viewer.currentScaleValue = viewer.currentScaleValue;
		viewer.update();
	}).observe(container);

	eventBus.on('updateviewarea', ({ location }: { location?: { pageNumber: number; top: number; left: number } }) => {
		// Loading and failure states reset the view area; the remembered position
		// has to survive that, so only a reader-driven move counts.
		if (!pagesReady || !location) { return; }
		view = { page: location.pageNumber, scale: viewer.currentScaleValue, top: location.top, left: location.left };
		report();
	});

	document.getElementById('app')!.addEventListener('wheel', event => {
		if (!event.ctrlKey || !pagesReady) { return; }
		event.preventDefault();
		// Hand the anchoring to pdf.js so the point under the cursor stays put.
		viewer.updateScale({ scaleFactor: Math.exp(-event.deltaY * 0.01), origin: [event.clientX, event.clientY] });
	}, { passive: false });

	// pdf.js keeps its page mapping in module-global state, so only one document
	// may be attached at a time. Attaching a freshly loaded document on top of an
	// older one clears that mapping *after* the new document has registered its
	// page count, so every page request on it fails — inside pdf.js, where the
	// rejection is only logged, leaving the preview on its loading overlay for
	// good. Detach before loading, and serialise refreshes so two loads cannot
	// interleave and clobber each other's mapping either.
	const detach = async (): Promise<void> => {
		const previous = loaded;
		loaded = undefined;
		pagesReady = false;
		awaitingSize = false;
		// The typings insist on a document; pdf.js takes null as the teardown.
		(viewer as { setDocument(pdfDocument: PDFDocumentProxy | null): void }).setDocument(null);
		linkService.setDocument(null);
		await previous?.destroy();
	};

	const load = async (uri: string, generation: number): Promise<void> => {
		await detach();
		if (generation !== loadGeneration) { return; }
		try {
			const pdfDocument = await pdfjsLib.getDocument(uri).promise;
			if (generation !== loadGeneration) { void pdfDocument.destroy(); return; }
			loaded = pdfDocument;
			viewer.setDocument(pdfDocument);
			linkService.setDocument(pdfDocument, null);
			findController.setDocument(pdfDocument);
		} catch (error) {
			if (generation === loadGeneration) { showError(error instanceof Error ? error.message : 'PDF viewer failed to load the rendered file.'); }
		}
	};

	const showPdf = (uri: string): void => {
		const generation = ++loadGeneration;
		loads = loads.catch(() => undefined).then(() => load(uri, generation));
	};

	deliver = message => {
		// Whatever screen this puts up stays up until the next PDF, not the next resize.
		if (message.type === 'loading' || message.type === 'error') { awaitingSize = false; }
		if (message.type === 'loading') { showStatus(text('p', 'Loading reMarkable preview…')); }
		if (message.type === 'error') { showError(message.message || 'Unknown rendering error'); }
		if (message.type === 'pdf' && typeof message.uri === 'string') { showPdf(message.uri); }
	};
	for (const message of queued.splice(0)) { deliver(message); }
}

function showStatus(...contents: readonly HTMLElement[]): void {
	pagesReady = false;
	status.replaceChildren(...contents);
	status.classList.remove('hidden');
}

function showError(message: string): void {
	const retry = text('button', 'Retry'); retry.addEventListener('click', () => vscode.postMessage({ type: 'retry' }));
	const log = text('button', 'Open Output Log'); log.addEventListener('click', () => vscode.postMessage({ type: 'openOutput' }));
	const detail = text('p', message); detail.className = 'detail';
	showStatus(text('h2', 'Rendering failed'), detail, retry, log);
}

function text(tag: string, contents: string): HTMLElement { const element = document.createElement(tag); element.textContent = contents; return element; }

/** Moving reports continuously; the host only needs the resting position. */
function report(): void {
	if (reportTimer) { return; }
	reportTimer = setTimeout(() => {
		reportTimer = undefined;
		if (view) { vscode.postMessage({ type: 'viewState', ...view }); }
	}, reportDelayMs);
}
