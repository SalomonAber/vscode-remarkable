# Architecture and process guide

This document describes every runtime process in the extension: what starts it,
which components take part, and the decisions it makes along the way. Each
section pairs a diagram with the logic behind it, distilled from the source so
it can be read without the code open. File references point at the module that
owns the behaviour.

Diagrams are [Mermaid](https://mermaid.js.org/) and render on GitHub and in VS
Code's Markdown preview.

- [1. System overview](#1-system-overview)
- [2. Core concepts](#2-core-concepts)
- [3. Activation and shutdown](#3-activation-and-shutdown)
- [4. Commands](#4-commands)
- [5. The preview editor](#5-the-preview-editor)
- [6. The render pipeline](#6-the-render-pipeline)
- [7. Background cache warming](#7-background-cache-warming)
- [8. Cache cleanup and eviction](#8-cache-cleanup-and-eviction)
- [9. The MCP server](#9-the-mcp-server)
- [10. Configuration](#10-configuration)
- [11. Build, test and packaging](#11-build-test-and-packaging)
- [12. Invariants and design rules](#12-invariants-and-design-rules)
- [13. Known limitations](#13-known-limitations)

---

## 1. System overview

The extension is a read-only viewer: it never parses `.rm` strokes or draws PDF
pages itself. It hashes a `.rmdoc`, asks the external `reMder-client` to turn it
into a PDF, caches that PDF on disk, and shows it with a bundled pdf.js viewer.
A second entry point exposes the same cache to MCP clients.

```mermaid
flowchart TB
    subgraph UI["VS Code UI (local machine)"]
        CMDS["Commands, menus,<br/>Open With…"]
        WV["Webview<br/>media/preview.ts + pdf.js"]
        LLM["MCP client<br/>(chat / agent)"]
    end

    subgraph EH["Extension host (workspace machine)"]
        EXT["extension.ts<br/>activate, commands"]
        EP["RemarkableEditorProvider<br/>remarkable-editor.ts"]
        EC["EditorController<br/>one per source"]
        VSS["ViewStateStore<br/>view-state.ts"]
        CW["WorkspaceCacheWarmer<br/>cache-warmer.ts"]
        MP["McpServerDefinitionProvider<br/>mcp-provider.ts"]
        RS["RenderService<br/>render-service.ts"]
        FP["SourceFingerprintCache<br/>fingerprint.ts"]
        HASH["Canonical hash<br/>rmdoc.ts"]
        RC["RenderCache<br/>cache.ts"]
        RN["renderer.ts<br/>process runner"]
    end

    subgraph MCPP["MCP server process (dist/mcp-server.js)"]
        MS["McpServer<br/>view_remarkable_pdf"]
        MPS["McpPdfService<br/>mcp-pdf.ts"]
        RS2["RenderService + RenderCache<br/>(own instances)"]
    end

    subgraph EXTERNAL["External renderer"]
        CLI["reMder-client"]
        SRV["reMder-server"]
    end

    SRC[(".rmdoc files")]
    CACHE[("render-cache/<br/>KEY.pdf")]
    WSTATE[("workspaceState<br/>view positions")]

    CMDS --> EXT
    EXT --> EP
    EXT --> CW
    EXT --> MP
    EP --> EC
    EC -- "postMessage: loading / pdf / error" --> WV
    WV -- "retry / openOutput / viewState" --> EP
    EP --> VSS --> WSTATE
    EP --> RS
    CW --> RS
    RS --> FP --> HASH
    RS --> RC
    RC --> RN --> CLI --> SRV
    RC <--> CACHE
    WV -- "webview URI fetch" --> CACHE
    EP -. "stat / read / watch" .-> SRC
    CW -. "find / stat / read / watch" .-> SRC
    MP -- "stdio server definition" --> LLM
    LLM -- "spawns, stdio JSON-RPC" --> MS
    MS --> MPS --> RS2
    RS2 <--> CACHE
    RS2 --> CLI
    MPS -. "realpath / stat / read" .-> SRC
```

### Runtime processes

| Process | Started by | Lives in | Role |
|---|---|---|---|
| Extension host | VS Code, on `workspaceContains:**/*.rmdoc` or first use | Workspace machine (`extensionKind: workspace`) | Commands, editor provider, warmer, cache, renderer spawning |
| Webview | VS Code, one per preview tab | Local UI | pdf.js viewer; talks to the host only via `postMessage` |
| MCP server | The MCP client, from the definition the extension publishes | Workspace machine | Serves `view_remarkable_pdf` from the shared cache |
| `reMder-client` | `renderer.ts`, once per cache miss | Workspace machine, own process group | Converts `input.rmdoc` to `output.pdf` by talking to `reMder-server` |

### Module map

| Module | Responsibility |
|---|---|
| `extension.ts` | Wiring: builds the object graph, registers commands, editor, MCP provider, config listeners |
| `configuration.ts` | Settings read in several places: `remderPath`, the foreground/background renderer backend, and the clamped `renderTimeoutSeconds` and `cacheMaxSizeMB` |
| `output.ts` | Timestamped output-channel lines and error descriptions |
| `coalesce.ts` | Runs a task at most once at a time, folding overlapping requests into one follow-up (used for cache cleanup) |
| `remarkable-editor.ts` | Custom readonly editor: per-source state, watching and polling, render decisions, webview HTML |
| `editor-controller.ts` | VS Code-free fan-out to a source's views; generation counter; overlay tracking; message validation |
| `view-state.ts` | LRU-bounded, write-coalesced persistence of page/scroll/zoom per source |
| `render-service.ts` | "Give me a PDF for this source": fingerprint, cache key, cache lookup, per-instance render queue |
| `fingerprint.ts` | Session cache of `(size, mtime) → contentHash` |
| `rmdoc.ts` | Canonical content hash of a `.rmdoc` zip (minimal zip reader + JSON canonicalisation) |
| `cache.ts` | Cache key derivation, in-flight dedup, atomic writes, LRU cleanup, scratch reaping |
| `renderer.ts` | Spawns `reMder-client`, captures output, enforces the timeout, kills process groups |
| `cache-warmer.ts` | Discovers workspace `.rmdoc` files and renders missing entries one at a time |
| `mcp-provider.ts` | Publishes the stdio MCP server definition with serialized configuration |
| `mcp-server.ts` | MCP process entry point: config parsing, tool registration, shutdown handling |
| `mcp-pdf.ts` | MCP-side path resolution and workspace scoping; renders through its own `RenderService` |
| `media/preview.ts` | Webview: pdf.js viewer setup, serialized document loading, status overlay, position reporting |

---

## 2. Core concepts

These terms recur in every process below.

```mermaid
flowchart LR
    BYTES[".rmdoc bytes"] -->|"hashDocumentContents<br/>(rmdoc.ts)"| CH["contentHash<br/>sha256 of canonical view"]
    CH -->|"calculateCacheKeyForContentHash<br/>(cache.ts)"| KEY["cache key<br/>sha256('rmdoc-render-v3' + contentHash)"]
    KEY --> PDF["render-cache/KEY.pdf"]
    META["size + mtime"] -.->|"SourceFingerprintCache<br/>skips rehash when unchanged"| CH
```

| Concept | Meaning |
|---|---|
| **Content hash** | A SHA-256 over a *canonical* view of the bundle, so reading on the tablet (zoom, scroll, last page, pen, thumbnails, timestamps) does not change it. See [6.3](#63-canonical-content-hash). |
| **Cache key** | SHA-256 of `rmdoc-render-v3\0rmdoc-content-sha256\0` + content hash. The renderer executable deliberately does **not** contribute. Bumping the scheme string invalidates every entry. |
| **Cache entry** | `KEY.pdf`. It counts as valid when it is a regular file with size > 0. |
| **Scratch** | `KEY.pdf.TOKEN.tmp`, the partial output, and `KEY.pdf.TOKEN.tmp.input.rmdoc`, the snapshot handed to the renderer. `TOKEN` is random per render, so renders of one key in different processes never share files. |
| **Fingerprint** | `(size, mtime, contentHash)` per source URI, kept for the session. Metadata only decides whether to *rehash*; it is never part of the key. |
| **Backend / instance key** | `{ executable, instanceKey, timeoutMs }`. Renders with the same `instanceKey` (by default the executable string) run strictly one at a time. |
| **Presented** | Per source in the editor: the `{contentHash, pdfPath}` the open views currently have. |
| **Generation** | A monotonically increasing counter per source (`EditorController`) and per webview (`loadGeneration`). Only the newest request may update what is shown. |
| **Loading overlay** | The webview's status layer. The host tracks whether one is up (`loadingShown`), because a superseded refresh cannot take down the overlay it raised. |

---

## 3. Activation and shutdown

### Activation (`extension.ts › activate`)

```mermaid
sequenceDiagram
    autonumber
    participant VSC as VS Code
    participant EXT as activate()
    participant RC as RenderCache
    participant EP as EditorProvider
    participant CW as CacheWarmer
    participant MP as McpProvider

    VSC->>EXT: activate(context)
    EXT->>EXT: create Output channel "reMarkable Preview"
    EXT->>EXT: getCacheDirectory()<br/>globalStorageUri/render-cache if file-backed<br/>else $XDG_CACHE_HOME or ~/.cache/vscode-remarkable/render-cache
    EXT->>RC: new RenderCache(dir)
    EXT->>EXT: new RenderService(cache, new SourceFingerprintCache())
    EXT->>MP: new McpProvider(context, dir)
    EXT->>EXT: cleanup = coalesce(cleanupCache with provider.activePdfPaths())
    EXT->>EP: new EditorProvider(context, renders, dir, output, cleanup cb)
    Note over EP: loads persisted view states<br/>from workspaceState
    EXT->>CW: new CacheWarmer(renders, output, cleanup cb)
    Note over CW: creates **/*.rmdoc watcher
    EXT->>VSC: registerCustomEditorProvider(retainContextWhenHidden,<br/>supportsMultipleEditorsPerDocument)
    EXT->>VSC: registerMcpServerDefinitionProvider
    EXT->>VSC: register 4 commands
    EXT->>VSC: onDidChangeConfiguration, onDidChangeWorkspaceFolders
    EXT-)RC: cleanup() [fire and forget]
    EXT-)CW: scan() [fire and forget]
```

One `RenderService`, and therefore one `RenderCache` and one fingerprint cache, is
shared by the editor and the warmer. A document the warmer is rendering is
therefore a single in-flight promise that an editor opening the same document
simply awaits.

### Shutdown

```mermaid
flowchart TD
    A["VS Code deactivates the extension"] --> B["deactivate() → stopRunningRenderers()"]
    B --> C["SIGKILL every registered renderer's process group"]
    A --> D["context.subscriptions disposed"]
    D --> E["EditorProvider.dispose()"]
    E --> E1["stop() every source:<br/>clear debounce timer, clear poller,<br/>dispose watcher, drop state"]
    E --> E2["ViewStateStore.dispose() → flush() now"]
    D --> F["CacheWarmer.dispose()<br/>disposed = true, watcher off,<br/>timers cleared, queue cleared"]
    D --> G["McpProvider.dispose(), Output channel, registrations"]
```

Renderers are spawned `detached` (their own process group on POSIX), so nothing
takes them down with the extension host unless `stopRunningRenderers` does.

---

## 4. Commands

All four commands resolve their target the same way. They are reachable from the
command palette, the explorer context menu and the tab context menu. Open (with
Alt for to-the-side) and Refresh also sit in the editor title bar of a `.rmdoc`.

```mermaid
flowchart TD
    START(["Command invoked with optional resource"]) --> R["resolveSource:<br/>resource ?? activeTextEditor.uri ?? active tab's uri<br/>(text or custom editor tab)"]
    R --> EXTCHK{"extension is .rmdoc?"}
    EXTCHK -- no --> ERR1["Error: Select or open a .rmdoc file first."]
    EXTCHK -- yes --> WHICH{"Which command?"}

    WHICH -- "Open Preview /<br/>Open Preview to the Side" --> S1{"scheme == file?"}
    S1 -- no --> ERR2["Error: requires a file available<br/>to the extension host"]
    S1 -- yes --> OW["vscode.openWith(source, remarkablePreview.editor,<br/>Active or Beside)"]
    OW --> RCE["→ resolveCustomEditor (5.1)"]

    WHICH -- "Refresh Preview" --> OPEN{"provider.isOpen(source)?"}
    OPEN -- no --> OW
    OPEN -- yes --> REF["provider.refresh(source, force=true)<br/>→ render (5.3)"]

    WHICH -- "Export Rendered PDF" --> S2{"scheme == file?"}
    S2 -- no --> ERR2
    S2 -- yes --> PROG["withProgress 'Rendering NAME…'<br/>provider.pdfFor(source) → produce(force=false)"]
    PROG -- throws --> ERR3["Error: could not render the document"]
    PROG -- pdfPath --> SAVE["showSaveDialog<br/>default: source path with .pdf"]
    SAVE -- cancelled --> DONE(["done"])
    SAVE -- target --> COPY["workspace.fs.copy(pdfPath → target, overwrite)"]
    COPY -- throws --> ERR4["Error: could not write the PDF"]
    COPY -- ok --> LOG["log 'exported PDF'<br/>info message with 'Open' action"]
    LOG --> DONE
```

Export never touches an open preview's state. It goes through `produce`, which
is the same cached render path as the editor's, so an up-to-date cache entry is
copied without rendering.

---

## 5. The preview editor

`RemarkableEditorProvider` keeps one `SourceState` per source URI, shared by all
views (tabs) of that source:

```text
SourceState {
  controller : EditorController   // fan-out to views, generation, overlay flag
  panels     : Set<WebviewPanel>
  watcher    : FileSystemWatcher  // exactly this file, kept while the file is missing
  timer?     : debounce timeout   // 350 ms
  poller?    : interval           // 2 s, only while a panel is visible
  polling?   : re-entrancy guard
  missing?   : last poll could not stat the file
  metadata?  : last known {size, mtime}
  presented? : {contentHash, pdfPath} the views have
}
```

### 5.1 Opening a view (`resolveCustomEditor`)

```mermaid
sequenceDiagram
    autonumber
    participant VSC as VS Code
    participant EP as EditorProvider
    participant ST as SourceState
    participant WV as Webview

    VSC->>EP: resolveCustomEditor(document, panel)
    alt scheme != file
        EP-->>VSC: throw "requires a file available to the extension host"
    end
    EP->>ST: ensure(source)
    Note over ST: first view only: new EditorController,<br/>watcher on this exact file<br/>(change/create/delete → schedule)
    EP->>ST: panels.add(panel)
    EP->>WV: options: scripts on, localResourceRoots = media/, cacheDir
    EP->>WV: html(viewState from store, presented pdf URI if any)
    Note over WV: both seeded in HTML, because a message<br/>posted before the webview loads is dropped
    EP->>ST: controller.add(sink)  [sink rewrites pdf paths to webview URIs]
    EP->>WV: subscribe onDidReceiveMessage, onDidChangeViewState, onDidDispose
    EP->>EP: syncPolling(source)
    alt a sibling view already has a render (presented)
        EP-->>VSC: done: the new view shows it directly, siblings are untouched
    else nothing presented yet
        EP->>EP: render(source, force=false)  (5.3)
    end
```

**On panel dispose:** the panel's listeners unsubscribe themselves and the panel is
removed. If it was the last view, `stop(source)` clears the timer, poller and
watcher and drops the state. Otherwise `syncPolling` re-evaluates visibility.

**Webview HTML and CSP:** `default-src 'none'`; scripts only with a per-load
nonce; styles, fonts, images, workers and `connect-src` restricted to the webview
origin (plus `blob:`/`data:` where pdf.js needs them). Three globals are injected:
the worker URI, the remembered view state, and the initial PDF URI.

### 5.2 Detecting source changes

Two independent detectors feed one debounced `schedule()`. File watchers are
unreliable on some hosts, so a poller backs them up, but only while someone is
looking.

```mermaid
flowchart TD
    subgraph Detectors
        W["FileSystemWatcher on the exact file<br/>change / create / delete"]
        P["poll() every 2 s<br/>only while ≥1 panel is visible"]
    end

    P --> G{"already polling?"}
    G -- yes --> SKIP(["skip"])
    G -- no --> STAT["workspace.fs.stat(source)"]
    STAT -- ok --> CMP{"was missing, or<br/>size/mtime differ from last?"}
    CMP -- yes --> UPD1["store metadata, missing=false"] --> SCH
    CMP -- no --> UPD2["store metadata, missing=false"] --> SKIP
    STAT -- throws --> MISS{"already missing?"}
    MISS -- yes --> SKIP
    MISS -- no --> UPD3["missing=true, metadata=undefined"] --> SCH

    W --> SCH["schedule(source)"]
    SCH --> INV["renders.invalidate(source)<br/>forget fingerprint"]
    INV --> LOGS["log 'source changed; waiting for filesystem to stabilize'"]
    LOGS --> DEB["restart 350 ms debounce timer"]
    DEB -- fires --> AR{"autoRefresh?"}
    AR -- yes --> RENDER["render(source, force=false)  (5.3)"]
    AR -- no --> IDLE(["preview left as is"])
```

The first `poll()` only records a baseline. A change is reported when there is a
previous value to compare against, or when the file had been missing.

**Polling follows visibility** (`syncPolling`, called on open, on view-state
change, and on dispose of a non-last panel):

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Polling: some panel became visible<br/>(poll once now, then every 2 s)
    Polling --> Idle: no panel visible<br/>(clearInterval)
    Polling --> Polling: still visible
    Idle --> Idle: still hidden
    Polling --> [*]: last panel closed (stop)
    Idle --> [*]: last panel closed (stop)
```

Catching up is built in: the immediate `poll()` on becoming visible compares
against the metadata recorded before the tab was hidden.

### 5.3 Render decision (`EditorProvider.render`)

This is the heart of the editor. It decides whether the views are told anything
at all.

```mermaid
flowchart TD
    A(["render(source, force)"]) --> B{"state exists?<br/>(source has views)"}
    B -- no --> X(["return: never recreate state,<br/>it would leak a watcher"])
    B -- yes --> C["generation = controller.begin()"]
    C --> D{"force, or nothing presented?"}
    D -- yes --> E["controller.loading()<br/>overlay up in every view"]
    D -- no --> F
    E --> F["produce(source, force):<br/>stat → state.metadata, missing=false<br/>backend = remderPath + renderTimeoutMs<br/>RenderService.getOrRender (6.1)"]
    F -- "{contentHash, pdfPath}" --> G{"!force AND<br/>presented.contentHash == contentHash AND<br/>no overlay showing?"}
    G -- yes --> H(["log 'source unchanged; preview left in place'<br/>views untouched"])
    G -- no --> I{"controller.pdf(generation, pdfPath)<br/>is generation current?"}
    I -- no --> J(["log 'stale render completed'<br/>a newer render owns the views"])
    I -- yes --> K["broadcast pdf, overlay=false<br/>presented = {contentHash, pdfPath}"]
    K --> L["log 'preview refreshed'<br/>request cleanup (8)"]

    F -- throws --> M["log 'renderer failed: …'"]
    M --> N{"controller.error(generation, msg)<br/>is generation current?"}
    N -- yes --> O["views show the failure screen<br/>presented = undefined"]
    N -- no --> P
    O --> P{"FileNotFound?"}
    P -- yes --> Q["invalidate fingerprint<br/>(the watcher stays and sees the file<br/>come back, even with polling off)"]
    P -- no --> R(["done"])
    Q --> R
```

Why the rules are shaped this way:

- **Overlay only when the pages will certainly change.** A forced refresh, or a
  view with nothing yet, shows "Loading…". An auto-refresh keeps the old pages
  on screen while it works.
- **Identical content is a no-op.** Reading a document on the tablet rewrites
  the file every few seconds. The canonical hash maps those rewrites to the same
  key, and skipping the reload keeps that saving in the UI.
- **…unless an overlay is up.** A forced refresh that was superseded raised an
  overlay it can no longer clear. Whichever render ends up current must reload
  the viewer, even onto identical pages.
- **Errors clear `presented`.** The views now show the failure screen, so the
  next successful render, even an identical one, must be delivered.

### 5.4 Controller state (`EditorController`)

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Blank
    Blank --> Overlay: loading()
    Overlay --> Showing: pdf(current gen)
    Overlay --> Failed: error(current gen)
    Showing --> Overlay: loading() (forced refresh)
    Showing --> Showing: pdf(current gen) (auto refresh, content changed)
    Failed --> Overlay: loading() (retry or any render, presented is unset)
    Overlay --> Overlay: pdf/error with stale gen (ignored)

    note right of Overlay
        loadingShown = true
        begin() bumps the generation;
        only the newest may post pdf/error
    end note
```

`pdf()` and `error()` return `false` for a stale generation and send nothing.
Both clear the overlay flag when they do send: the failure screen is a resting
state with its own Retry button.

### 5.5 Host ↔ webview protocol

```mermaid
sequenceDiagram
    participant EP as EditorProvider / Controller
    participant WV as Webview (preview.ts)

    Note over EP,WV: Host → webview (EditorMessage)
    EP->>WV: {type: 'loading'}
    WV->>WV: show "Loading reMarkable preview…"
    EP->>WV: {type: 'pdf', uri: webview-URI of KEY.pdf}
    WV->>WV: showPdf(uri) (5.6)
    EP->>WV: {type: 'error', message}
    WV->>WV: "Rendering failed" + Retry + Open Output Log

    Note over EP,WV: Webview → host (IncomingEditorMessage, validated)
    WV->>EP: {type: 'retry'}
    EP->>EP: render(source, force=true)
    WV->>EP: {type: 'openOutput'}
    EP->>EP: output.show()
    WV->>EP: {type: 'viewState', page, scale, top, left}
    EP->>EP: viewStates.remember(source, …) (5.7)
```

Incoming messages are validated strictly: `retry` and `openOutput` must carry no
other keys, and `viewState` must have exactly its five keys with a non-empty
`scale`, finite numbers, and `page ≥ 1`. Anything else is logged and ignored.

### 5.6 Webview startup and PDF loading (`media/preview.ts`)

```mermaid
flowchart TD
    subgraph Boot["Script start (synchronous)"]
        Q0["queued = initialPdf ? [pdf message] : []"]
        Q1["deliver = push onto queue"]
        Q2["subscribe window 'message' → deliver"]
        Q3["set workerSrc; expose globalThis.pdfjsLib"]
        Q0 --> Q1 --> Q2 --> Q3
    end
    Q3 --> S["start(): dynamic import pdf_viewer.mjs<br/>(needs globalThis.pdfjsLib first)"]
    S --> V["create EventBus, PDFLinkService (external links target=_blank),<br/>PDFFindController, PDFViewer (stub l10n, links on, forms off)"]
    V --> RD["replace deliver with the real handler;<br/>drain the queue in order"]

    RD --> MSG{"message.type"}
    MSG -- loading --> ST["showStatus('Loading…')<br/>pagesReady=false"]
    MSG -- error --> SE["showError(message)"]
    MSG -- pdf --> SP["showPdf(uri):<br/>gen = ++loadGeneration<br/>loads = loads.then(load(uri, gen))"]

    SP --> L1["detach(): viewer.setDocument(null),<br/>linkService.setDocument(null),<br/>await previous.destroy()"]
    L1 --> L2{"gen still current?"}
    L2 -- no --> LX(["abandon"])
    L2 -- yes --> L3["pdfjsLib.getDocument(uri)"]
    L3 -- error --> L4{"gen current?"} -- yes --> SE
    L3 -- doc --> L5{"gen still current?"}
    L5 -- no --> L6(["destroy doc, abandon"])
    L5 -- yes --> L7["attach to viewer, linkService, findController"]
    L7 --> PI["'pagesinit' event:<br/>scale = remembered or 'page-width'<br/>scroll to remembered page/top/left<br/>pagesReady = true, hide status"]
```

Loads are **serialized** through the `loads` promise chain, and each one fully
**detaches** the previous document first. pdf.js keeps page mapping in
module-global state, and attaching a new document over an old one corrupts it,
which would leave the overlay up for good. The generation check after each await
lets a newer `pdf` message supersede an older one without both attaching.

**Zoom:** `Ctrl`+wheel (and pinch, which arrives as `Ctrl`+wheel) calls
`viewer.updateScale` anchored at the cursor. It is ignored until `pagesReady`.

### 5.7 View position persistence

```mermaid
sequenceDiagram
    participant PV as pdf.js viewer
    participant WV as preview.ts
    participant EP as EditorProvider
    participant VS as ViewStateStore
    participant M as workspaceState

    PV->>WV: 'updateviewarea' (continuous while scrolling/zooming)
    alt pages not ready (loading or error screen)
        WV->>WV: ignore: keeps the remembered position intact
    else
        WV->>WV: view = {page, scale: currentScaleValue, top, left}
        WV->>WV: report(): first event arms a 250 ms timer,<br/>later events just update `view`
        WV->>EP: {type:'viewState', …latest view}
    end
    EP->>VS: remember(source, state)
    VS->>VS: move key to the end (most recent),<br/>evict oldest while size > 200
    VS->>VS: arm a 1 s flush timer if none is pending
    VS->>M: update('remarkablePreview.viewState', all states)
    Note over VS,M: dispose() flushes immediately.<br/>On load, entries failing validation are dropped.
```

On the next open, the stored state is injected into the HTML and applied on
`pagesinit` — or, for a tab restored with the window whose container is still
0×0 at that point, once a `ResizeObserver` first sees it with a size. The same
observer refits `page-width` and redraws on every later resize. A `retainContextWhenHidden` tab keeps its live scroll position
anyway. Persistence covers closed tabs and restarts.

---

## 6. The render pipeline

Every consumer (editor, export, warmer, MCP) asks `RenderService.getOrRender`
for a PDF. That call layers four mechanisms, each guarding a different cost:

```mermaid
flowchart LR
    A["Fingerprint cache<br/>avoid rehashing"] --> B["Content-hash key<br/>avoid re-rendering<br/>unchanged documents"]
    B --> C["In-flight map<br/>avoid concurrent duplicate<br/>renders of one key"]
    C --> D["Per-instance queue<br/>never run two renders<br/>against one reMder"]
    D --> E["Process runner<br/>timeout, group kill"]
```

### 6.1 `RenderService.getOrRender`

```mermaid
flowchart TD
    A(["getOrRender({source, metadata, read, backend, force, log})"]) --> B{"force?"}
    B -- yes --> B1["fingerprints.forget(source)"] --> C
    B -- no --> C["fp = fingerprints.get(source, metadata, read)"]
    C --> C1["log 'content hash reused from fingerprint'<br/>or 'content rehashed'"]
    C1 --> D["key = cacheKey(fp.contentHash)<br/>cached = cache.hasValidEntry(key)"]
    D --> E{"!cached AND fp.reused?"}
    E -- yes --> E1["Don't render on a guess:<br/>bytes = read(); contentHash = hash(bytes)<br/>fingerprints.remember(source, metadata, contentHash)<br/>key = cacheKey(contentHash)<br/>cached = hasValidEntry(key)"] --> F
    E -- no --> F["log 'cache hit' / 'cache miss'<br/>(+ 'forced refresh; re-rendering anyway')"]
    F --> G["pdfPath = cache.getOrRender(key, op, force)  (6.4)"]
    G --> H(["return {contentHash, pdfPath}"])

    subgraph op["op(temporaryPath), run only on an actual miss"]
        O1["snapshot = bytes already read ?? read()"]
        O1 --> O2["enqueueRender(backend.instanceKey, …)  (6.5)"]
        O2 --> O3["log 'renderer started'<br/>renderSnapshot(executable, snapshot, tmp, timeout) (6.6)<br/>log 'renderer completed'"]
    end
    G -.-> op
```

The renderer is always handed the **exact bytes** whose hash produced the key, as
a snapshot written next to the scratch PDF. If the source changes mid-render, the
cache entry still describes what was drawn.

### 6.2 Fingerprint cache

```text
get(uri, {size, mtime}, read):
    prev = map[uri]
    if prev and prev.size == size and prev.mtime == mtime:
        return prev + {reused: true}                 # no I/O
    bytes = read()
    fp = remember(uri, {size, mtime}, hashDocumentContents(bytes))
    return fp + {reused: false, contents: bytes}     # bytes reused by the renderer

remember(uri, {size, mtime}, contentHash): map[uri] = {size, mtime, contentHash}
forget(uri): delete map[uri]
```

`forget` is called by every change signal (editor `schedule`, warmer
`schedule`/`forget`, forced refresh, file-not-found), so a known change always
rehashes even if size and mtime happen to match. `RenderService` calls
`remember` after re-checking a reused fingerprint (6.1). A guess found wrong is
corrected once, not re-checked on every later open.

### 6.3 Canonical content hash

`hashDocumentContents` (`rmdoc.ts`) fingerprints *what will be drawn*, not the
zip file.

```mermaid
flowchart TD
    A(["bytes"]) --> B["readMembers: locate End-of-Central-Directory<br/>(comment length must reach EOF),<br/>follow zip64 only when fields are saturated,<br/>walk central directory"]
    B -- "not a zip we understand" --> OP(["sha256('rmdoc-canonical-v1\0opaque\0' + bytes)"])
    B -- members --> C["hash.update('rmdoc-canonical-v1\0bundle\0')<br/>sort members by name (code-point order)"]
    C --> D{"classify(name)"}
    D -- "ignored:<br/>directories, .thumbnails/, __MACOSX/,<br/>*.local, *.tombstone, *.DS_Store" --> NEXT
    D -- "json: *.content, *.metadata" --> J["inflate (stored/deflate) and JSON.parse"]
    J -- fails --> BY
    J -- ok --> K{"scope"}
    K -- ".metadata" --> KM["keep only allow-listed top-level keys:<br/>visibleName"]
    K -- ".content" --> KC["drop deny-listed top-level keys:<br/>customZoom*, zoomMode, extraMetadata,<br/>lastOpenedPage, sizeInBytes"]
    KM --> CJ
    KC --> CJ["canonicalJson: keys sorted, no whitespace;<br/>in .content also, at any depth:<br/>• unwrap {timestamp, value} CRDT envelopes to value<br/>• drop lastOpened, modifed, modified, uuids"]
    CJ --> HJ["update('\0member\0' + name + '\0json\0' + canonical)"] --> NEXT
    D -- "bytes: everything else<br/>(.rm strokes, PDFs, EPUBs, .pagedata…)" --> BY["update('\0member\0' + name + '\0bytes\0' + size + '\0' + crc32)<br/>from the central directory, no inflation"] --> NEXT
    NEXT{"more members?"} -- yes --> D
    NEXT -- no --> Z(["hex digest"])
```

Design choices encoded here:

- **Deny-list for `.content`, allow-list for `.metadata`.** An unknown `.content`
  key counts as render-relevant (a needless miss is cheaper than a stale
  preview). `.metadata` is almost all sync bookkeeping, so only the title counts.
- **CRC-32 instead of inflating.** The central directory already records a CRC of
  each member's uncompressed bytes. Hashing `size + crc32` keeps rehashing a large
  bundle cheap and ignores compression method, timestamps and member order.
- **CRDT envelopes matched by shape** (`exactly {timestamp, value}`), so new
  envelope-wrapped fields in `formatVersion: 2` are handled without listing them.
- **Fallback.** Anything that is not a readable zip is hashed opaquely, under a
  different prefix.

### 6.4 `RenderCache.getOrRender`: dedup and atomic write

```mermaid
flowchart TD
    A(["getOrRender(key, op, force)"]) --> B{"render in flight for key?"}
    B -- "yes, not forced" --> SHARE(["return the in-flight promise"])
    B -- "yes, forced" --> CHAIN["operation = inFlight.then(restart, restart)<br/>queue behind it, even behind its failure"]
    B -- no --> NOW["operation = restart()"]
    CHAIN --> SET
    NOW --> SET["inFlight[key] = operation<br/>on settle: delete if still ours"]
    SET --> R

    subgraph R["restart → render(key, op, force)"]
        R0["tmp = KEY.pdf.TOKEN.tmp<br/>(random TOKEN, unique to this render)"] --> R1
        R1["mkdir cache dir"] --> R2{"!force AND KEY.pdf valid?"}
        R2 -- yes --> R3["markUsed: utimes(now)<br/>→ LRU ordering"] --> R4(["return KEY.pdf"])
        R2 -- no --> R6["op(tmp)"]
        R6 --> R7{"tmp is a non-empty file?"}
        R7 -- no --> R8["throw 'Renderer completed without producing a PDF.'"]
        R7 -- yes --> R9["rename tmp → KEY.pdf (atomic)"] --> R4
        R6 -- throws --> R10["rm tmp, rethrow"]
        R8 --> R10
    end
```

A forced refresh is never answered with the render it is trying to get past, but
it also never runs concurrently with it. Readers never observe a partial
`KEY.pdf`, because only a complete, non-empty output is renamed into place.

The in-flight map only deduplicates within one process. The MCP server, or
another window sharing the cache directory, can render the same key at the same
time. Each render's scratch name is unique, so neither touches the other's
files. Both complete, and whichever renames last leaves its equivalent PDF in
place.

### 6.5 Per-instance serialization

`reMder` handles one document at a time, so `RenderService` keeps a promise
*tail* per `instanceKey`:

```text
enqueueRender(instanceKey, job):
    operation = (tails[instanceKey] ?? resolved).then(job)
    tail      = operation, with errors swallowed     # one failure never blocks the queue
    tails[instanceKey] = tail
    when tail settles and is still the latest: delete tails[instanceKey]
    return operation                                  # caller still sees the job's error
```

```mermaid
sequenceDiagram
    participant Ed as Editor (doc A)
    participant Wa as Warmer (doc B)
    participant MCP as MCP process (doc C)
    participant Q as tails["reMder-client"]
    participant R as reMder-client

    Ed->>Q: enqueue A
    Q->>R: render A
    Wa->>Q: enqueue B (same executable → same queue)
    Note over Q: B waits for A
    R-->>Q: A done
    Q->>R: render B
    Note over MCP: separate process, separate RenderService:<br/>its renders are NOT serialized with these
    MCP->>R: render C (concurrently)
```

Setting `backgroundRemderPath` to a different executable gives the warmer its own
queue, so background warming stops delaying foreground previews. It must point at
a separate reMder instance with isolated VM state and ports. Queues are keyed by
the command string, so a different spelling of the foreground client (an absolute
path, a symlink) also gets its own queue, and its renders then run against the
primary instance alongside the editor's. The README and the setting's
description warn about this.

### 6.6 Renderer process lifecycle (`renderer.ts`)

```text
renderSnapshot(exe, bytes, out, {timeoutMs}):
    in = out + ".input.rmdoc"
    write bytes → in
    try:   renderDocument(exe, in, out)       # argv: [in, out], no shell
    finally: rm in

renderDocument:
    result = spawnProcess(exe, [in, out], timeoutMs)
    if result.exitCode != 0:
        throw RendererError("exit code N: <stderr or stdout, whitespace-collapsed, ≤500 chars>"
                            or "signal SIG…")
```

`spawnProcess` runs the child in its own process group (`detached` on POSIX).
`reMder-client` is a script that starts `ssh`, and a leftover `ssh` would hold the
pipes open after the script exits. stdout and stderr are each captured up to
16 KiB.

```mermaid
stateDiagram-v2
    [*] --> Running: spawn (detached group)<br/>register kill() in runningRenderers
    Running --> Closed: 'close' (not expired)<br/>stop timers, deregister
    Running --> Closed: stopRunningRenderers()<br/>(deactivate / MCP shutdown)<br/>SIGKILL → group, deregister, then 'close'
    Running --> StartFailed: 'error' (e.g. ENOENT)
    Running --> Terminating: timeout elapsed<br/>SIGTERM → process group<br/>arm 5 s escalation
    Terminating --> TimedOut: 'exit' or 'close' arrives,<br/>or the child had already exited<br/>destroy pipes, reject timeout
    Terminating --> Escalated: 5 s grace elapsed<br/>SIGKILL → group, deregister,<br/>destroy pipes, reject timeout
    TimedOut --> Escalated: 5 s grace elapsed<br/>(escalation always runs)<br/>SIGKILL → group, deregister
    Closed --> [*]: resolve {exitCode, signal, stdout, stderr}<br/>renderDocument throws unless exit code 0
    StartFailed --> [*]: reject "Failed to start EXE"
    Escalated --> [*]: rejected with<br/>"did not finish within Ns and was stopped"
```

Notes:

- The timeout is reported *as a timeout*, not as the signal the child died on,
  so it does not read like a renderer crash.
- After expiry the SIGKILL escalation fires even when the pipes have already
  closed. Pipes closing says nothing about a grandchild that ignored SIGTERM.
- Signalling uses `kill(-pid)`. `ESRCH` means the group is already gone. On
  Windows, or if group signalling fails otherwise, only the child is signalled.
- `renderTimeoutSeconds` is clamped to 10–3600 s (default 300).

---

## 7. Background cache warming

`WorkspaceCacheWarmer` renders every workspace `.rmdoc` whose entry is missing,
one at a time, so previews open instantly.

```mermaid
flowchart TD
    subgraph Triggers
        T1["activate → scan()"]
        T2["config change: remderPath,<br/>backgroundRemderPath, prewarmCache → scan()"]
        T3["watcher **/*.rmdoc: create / change"]
        T4["watcher **/*.rmdoc: delete"]
    end

    T1 --> SCAN["findFiles('**/*.rmdoc')<br/>filter prewarmCache enabled (per resource)<br/>log 'queued N file(s)'"]
    T2 --> SCAN
    SCAN --> ENQ

    T3 --> SCH["schedule: invalidate fingerprint,<br/>reset that file's debounce timer"]
    SCH --> EN1{"enabled for this file?"}
    EN1 -- no --> DROP["remove from queue"]
    EN1 -- yes --> DEB["500 ms debounce"] --> ENQ
    T4 --> FORGET["forget: invalidate fingerprint,<br/>remove from queue, clear timer"]

    ENQ["enqueue: if not disposed and enabled,<br/>queue.set(uri) (a Map, so duplicates collapse)<br/>→ process()"]
    ENQ --> PR{"already processing?"}
    PR -- yes --> WAIT(["the running loop will pick it up"])
    PR -- no --> LOOP

    subgraph LOOP["process() loop: single consumer"]
        L1{"queue non-empty and not disposed?"} -- no --> L9(["processing = false"])
        L1 -- yes --> L2["take the oldest entry"]
        L2 --> L3{"still enabled?"} -- no --> L1
        L3 -- yes --> L4["stat; rendererBackend(source, 'background')<br/>= backgroundRemderPath || remderPath, with timeout"]
        L4 --> L5["RenderService.getOrRender (no force)<br/>logs prefixed 'background'"]
        L5 -- ok --> L6["log 'background cache ready'<br/>request cleanup (8)"] --> L1
        L5 -- error --> L7["log 'background cache failed: …'<br/>never shown to the user as an error"] --> L1
    end
```

Warmer renders do not force, so a cache hit costs one hash at most, and a
fingerprint hit costs only a `stat`. Because the warmer shares the editor's
`RenderService`, an editor opening a document mid-warm joins the same in-flight
render.

---

## 8. Cache cleanup and eviction

Cleanup is requested after activation, after every render the editor presents,
and after every file the warmer finishes. Failures are swallowed: cleanup never
blocks a preview.

Requests are **coalesced** (`coalesce.ts`). Each run lists and stats the whole
directory, and a scan of an already-warm cache finishes document after document
within moments. So at most one run is active, and all requests that arrive
during it share a single follow-up run. Protected paths are read when a run
starts, so the follow-up sees the latest previews.

```mermaid
flowchart LR
    REQ(["request"]) --> Q1{"follow-up already queued?"}
    Q1 -- yes --> J1(["join it"])
    Q1 -- no --> Q2{"run active?"}
    Q2 -- no --> RUN["start a run now"]
    Q2 -- yes --> Q3["queue one follow-up<br/>after the active run settles"]
```

```mermaid
flowchart TD
    A(["cleanupCache(cache, provider.activePdfPaths())"]) --> B["maxBytes = clamp(cacheMaxSizeMB, ≥1, default 500) × 1 MiB"]
    B --> C["readdir(cacheDirectory)"]
    C --> S

    subgraph S["Reap abandoned scratch"]
        S1["for each KEY.pdf[.TOKEN].tmp[.input.rmdoc]<br/>(the bare form is left by older versions)"] --> S2{"KEY in flight in this process?"}
        S2 -- yes --> S5(["keep"])
        S2 -- no --> S3{"mtime older than 2 h?"}
        S3 -- no --> S5
        S3 -- yes --> S4["rm"]
    end

    S --> D["candidates = *.pdf files<br/>minus protected (paths currently presented in previews)<br/>minus keys in flight"]
    D --> E["sort candidates by mtime ascending<br/>(touched on every hit → least recently used first)"]
    E --> F["total = Σ candidate sizes + Σ protected sizes"]
    F --> G{"total > maxBytes?"}
    G -- no --> H(["done; log count if anything removed"])
    G -- yes --> I["rm oldest candidate; total -= size"] --> G
```

- **Protected PDFs count toward the total but are never deleted.** If the active
  previews alone exceed the cap, every unprotected entry may be evicted.
- **The 2-hour scratch grace** exceeds the maximum render timeout (1 h). Other VS
  Code windows share the directory, and this window cannot see their in-flight
  renders, so only scratch too old to be anyone's live render is removed.
- **LRU, not LRC.** `markUsed` bumps a hit's mtime, so a document reopened daily
  is not evicted alongside one rendered once and forgotten.

---

## 9. The MCP server

### 9.1 Publishing and launching

```mermaid
sequenceDiagram
    autonumber
    participant EXT as Extension host
    participant MP as McpProvider
    participant VSC as VS Code MCP registry
    participant CL as MCP client
    participant MS as node dist/mcp-server.js

    VSC->>MP: provideMcpServerDefinitions()
    alt no file-backed workspace folder
        MP-->>VSC: []
    else
        MP->>MP: config = {cacheDirectory, version,<br/>workspaces: [{root, remderPath, renderTimeoutMs}] per folder}
        MP-->>VSC: McpStdioServerDefinition(process.execPath, [dist/mcp-server.js],<br/>env REMARKABLE_PREVIEW_MCP_CONFIG = JSON(config), cwd = first folder)
    end
    CL->>MS: spawn with env, stdio transport
    MS->>MS: readConfiguration(): parse + zod-validate env JSON
    alt invalid or missing
        MS->>MS: stderr "could not start", exitCode 1
    end
    MS->>MS: stopRenderersOnShutdown()
    MS->>CL: serveStdio(McpServer 'remarkable-preview',<br/>instructions = use view_remarkable_pdf for any .rmdoc)

    Note over EXT,MP: remderPath / renderTimeoutSeconds changes<br/>and workspace folder changes → refresh()<br/>→ onDidChangeMcpServerDefinitions
```

Configuration travels as one environment variable, so the MCP process needs no
VS Code API. It reads settings frozen at definition time, and refreshes when they
change.

### 9.2 Tool call: `view_remarkable_pdf`

```mermaid
sequenceDiagram
    participant CL as MCP client
    participant MS as McpServer
    participant PS as McpPdfService
    participant RS as RenderService (MCP process)
    participant FS as Filesystem / cache

    CL->>MS: tools/call view_remarkable_pdf {path}
    MS->>PS: render(path)
    PS->>PS: resolveSource(path, workspaces) (9.3)
    PS->>FS: stat(sourcePath)
    PS->>RS: getOrRender({source: file URL, metadata, read,<br/>backend: workspace.remderPath + timeout})
    RS->>FS: KEY.pdf (hit) or render (miss, 6.x)
    RS-->>PS: {contentHash, pdfPath}
    PS->>FS: readFile(pdfPath)
    PS-->>MS: {bytes, name: SOURCE.pdf,<br/>uri: remarkable-preview://render/HASH/SOURCE.pdf}
    MS-->>CL: content: [{type: resource, mimeType: application/pdf, blob: base64}]
```

The tool is annotated `readOnlyHint`, `idempotentHint`, and not `openWorldHint`.
The client receives the PDF itself, with no text or image conversion. The cache
key scheme and directory match the editor's, so a document already previewed or
warmed is a hit.

### 9.3 Path resolution and workspace scoping

```mermaid
flowchart TD
    A(["requested"]) --> B{"blank?"} -- yes --> E1["'A .rmdoc path is required.'"]
    B -- no --> C{"any workspaces?"} -- no --> E2["'No file-backed workspace is available.'"]
    C -- yes --> D["file: URL → path"]
    D --> F{"absolute?"}
    F -- yes --> G["candidates = [path]"]
    F -- no --> H["candidates = path resolved against every workspace root"]
    G --> I
    H --> I["for each candidate: realpath, keep if a regular file<br/>(deduplicated; case-insensitive on Windows)"]
    I --> J{"how many?"}
    J -- 0 --> E3["'Document not found'"]
    J -- ">1" --> E4["'ambiguous across workspace folders'"]
    J -- 1 --> K{"real path ends in .rmdoc?"} -- no --> E5["'Only .rmdoc documents can be rendered.'"]
    K -- yes --> L["realpath every root; keep roots that strictly contain the file"]
    L --> M{"any?"} -- no --> E6["'outside the current workspace'"]
    M -- yes --> N(["deepest root wins → its remderPath and timeout"])
```

Resolving symlinks before both the extension check and the containment check
means a link cannot smuggle in a non-`.rmdoc` file or one outside the workspace.

### 9.4 MCP shutdown

Renderers run in their own process groups and would outlive the server, so
`stopRunningRenderers` is wired to every exit path:

```mermaid
flowchart LR
    A["stdin 'end' / 'close'<br/>(client went away)"] --> K["stopRunningRenderers()"]
    B["process 'exit'"] --> K
    C["SIGTERM / SIGINT / SIGHUP"] --> K2["stopRunningRenderers()<br/>then re-raise the signal<br/>with default disposition"]
```

---

## 10. Configuration

| Setting | Scope | Read when | Live reaction |
|---|---|---|---|
| `remderPath` | machine | every editor render / export; warmer fallback; MCP definition | `warmer.scan()` + MCP refresh |
| `backgroundRemderPath` | machine | every warmer job | `warmer.scan()` |
| `renderTimeoutSeconds` | machine | every render (clamped 10–3600, default 300) | MCP refresh |
| `autoRefresh` | resource | when the 350 ms change debounce fires | none needed, read lazily |
| `prewarmCache` | resource | scan, schedule, enqueue, and each dequeue | `warmer.scan()` |
| `cacheMaxSizeMB` | machine | every cleanup (≥1, default 500) | none needed, read lazily |

```mermaid
flowchart LR
    CHG(["onDidChangeConfiguration"]) --> P1{"remderPath?"} -- yes --> A1["warmer.scan()"] & A2["mcpProvider.refresh()"]
    CHG --> P2{"renderTimeoutSeconds?"} -- yes --> A2
    CHG --> P3{"backgroundRemderPath?"} -- yes --> A1
    CHG --> P4{"prewarmCache?"} -- yes --> A1
    WF(["onDidChangeWorkspaceFolders"]) --> A2
```

Rescanning after a renderer change is cheap: the cache key ignores the renderer,
so existing entries remain hits and only the missing ones render.

---

## 11. Build, test and packaging

```mermaid
flowchart TD
    subgraph Dev["Developer loop"]
        NIX["nix develop<br/>nodejs_22 + reMder (client & server)"] --> SRV["reMder-server (separate terminal)"]
        F5["F5 'Run Extension'"] --> WATCH["default build task 'watch'<br/>= watch:tsc (type check) + watch:esbuild"]
    end

    subgraph Build["node esbuild.js [--production] [--watch]"]
        B1["src/extension.ts → dist/extension.js<br/>(cjs, node, 'vscode' external)"]
        B2["src/mcp-server.ts → dist/mcp-server.js<br/>(cjs, node)"]
        B3["media/preview.ts → media/preview.js<br/>(iife, browser)"]
        B4["copy pdfjs-dist pdf.worker.mjs + pdf_viewer.css<br/>→ media/pdfjs/"]
    end

    subgraph Scripts["npm scripts"]
        S1["compile = check-types + lint + esbuild"]
        S2["package = check-types + lint + esbuild --production (minified)"]
        S3["test: pretest = compile-tests (tsc → out/) + compile + lint<br/>then node --test out/test/*.test.js"]
    end

    subgraph Release["nix build"]
        N1["buildNpmPackage → vsce package → .vsix<br/>(vscode:prepublish runs package)"]
        N2["vscode-utils.buildVscodeExtension(.vsix)<br/>salomonaber.vscode-remarkable"]
        N1 --> N2
    end

    WATCH --> Build
    S1 --> Build
    S2 --> Build
    N1 --> S2
```

`.vscodeignore` keeps sources, tests, maps and build config out of the `.vsix`.
The shipped bundle is `dist/`, `media/` (including the committed `preview.js`
and pdf.js assets), `package.json`, the README and the changelog. `docs/` is
excluded as well.

Tests run on Node's built-in runner. The VS Code-free modules (`cache`,
`fingerprint`, `rmdoc`, `renderer`, `render-service`, `editor-controller`,
`view-state`, `mcp-pdf`, `mcp-server`) are tested directly. `test/processes.ts`
asserts that killed renderer process trees actually disappear.

---

## 12. Invariants and design rules

These are the rules the processes above rely on, gathered in one place.

**Caching**

1. The cache key is a function of document content only, never of file metadata
   or the renderer binary.
2. A cache entry is only ever created by atomic rename of a complete, non-empty
   output. A partial `KEY.pdf` is never visible.
3. The renderer always receives the exact bytes the key was computed from.
4. A reused fingerprint is a guess. Before rendering on its strength, the source
   is reread and rehashed, and the result replaces the guess.
5. At most one render per key per process. A forced render queues behind, never
   beside, an in-flight one.
6. At most one render per renderer instance (command string) per process.
7. Every render writes scratch under a name no other render uses, in any
   process.
8. Eviction is LRU by mtime, skips presented and in-flight entries, and only
   touches scratch older than any possible render. At most one cleanup runs at a
   time.

**Preview**

9. Only the newest render (generation) may change what views show.
10. A view is reloaded only when its content hash changed, when it is showing the
   loading overlay, or when it last showed an error.
11. A new view of an already-presented source gets that render through its HTML
    and never causes sibling views to reload.
12. State for a source, including its file watcher, exists exactly as long as it
    has at least one view, whether or not the file currently exists.
13. Polling runs only while at least one view of the source is visible.
14. The webview attaches at most one pdf.js document at a time, and loads are
    strictly sequential.

**Processes**

15. Every spawned renderer is registered until it exits and is killed as a whole
    process group on timeout, deactivate, or MCP shutdown.
16. A renderer that exceeds its timeout gets SIGTERM, then SIGKILL 5 s later,
    unconditionally.

**Security**

17. The webview loads nothing from the network. Scripts run by nonce only, and
    resources are limited to `media/` and the cache directory.
18. MCP only serves real `.rmdoc` files inside a file-backed workspace folder,
    after symlink resolution.
19. Webview messages are shape-validated before use.

---

## 13. Known limitations

- **Deduplication and the render queue are per process.** The extension host
  and the MCP server, or two VS Code windows sharing the cache directory, can
  render the same key at once. Per-render scratch names (6.4) make that safe,
  but the work is done twice. MCP renders are also not serialized with the
  editor's against a shared reMder instance (6.5). Fixing either would need a
  lock across processes, which so far has not been worth its complexity.
