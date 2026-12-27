/**
 * CWSP-crx — Content Script Entry
 *
 * Injected into http(s) pages at document_start (never file://).
 * Handles:
 *  - Overlay + toast initialization
 *  - Copy-as-* operations (LaTeX, MathML, Markdown, HTML)
 *  - Snip & recognize (rect selection → capture → AI)
 *  - Rect-selector global registration
 *  - CRX result pipeline delivery (notifications)
 *  - Coordinate / element tracking for context-menu operations
 */

import { showToast, initOverlay } from "boot/ts/overlay";
import { copyAsHTML, copyAsMathML, copyAsMarkdown, copyAsTeX } from "core/document/Conversion";
import { isUserScopePath, toUserRelativePath } from "@fest-lib/core";

// Content-script modules
import "./copy";           // COPY_HACK handler
import "./paste-cwsp";     // CWSP_PASTE_INSERT (Paste by CWSP context menu)
import "./rect-selector";  // global crxSnipSelectRect
import "./snip";           // START_SNIP / SOLVE_AND_ANSWER / WRITE_CODE / EXTRACT_CSS / CUSTOM_INSTRUCTION

// ---------------------------------------------------------------------------
// Init overlay & broadcast receivers
// ---------------------------------------------------------------------------

const isFileMarkdownPage = (): boolean => {
    try {
        const href = String(globalThis?.location?.href || "");
        if (!href.startsWith("file:")) return false;
        const pathname = String(globalThis?.location?.pathname || "");
        return /\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)(?:$|[?#])/i.test(pathname);
    } catch {
        return false;
    }
};

// ---------------------------------------------------------------------------
// Installed related PWA discovery (navigator.getInstalledRelatedApps)
// ---------------------------------------------------------------------------

type InstalledRelatedAppRow = {
    platform?: string;
    id?: string;
    url?: string;
    version?: string;
};

const reportInstalledRelatedApps = async (): Promise<void> => {
    try {
        const nav = navigator as Navigator & {
            getInstalledRelatedApps?: () => Promise<InstalledRelatedAppRow[]>;
        };
        if (typeof nav.getInstalledRelatedApps !== "function") return;
        const related = await nav.getInstalledRelatedApps();
        if (!Array.isArray(related) || !related.length) return;

        let manifestName = "";
        let manifestStartUrl = "";
        let manifestIconUrl = "";
        try {
            const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
            if (link?.href) {
                const response = await fetch(link.href, { credentials: "omit", cache: "force-cache" });
                if (response.ok) {
                    const manifest = (await response.json()) as {
                        name?: string;
                        short_name?: string;
                        start_url?: string;
                        icons?: Array<{ src?: string; sizes?: string }>;
                    };
                    const resolveUrl = (value: unknown): string => {
                        const raw = String(value || "").trim();
                        if (!raw) return "";
                        try {
                            return new URL(raw, link.href).href;
                        } catch {
                            return "";
                        }
                    };
                    manifestName = String(manifest.short_name || manifest.name || "").trim();
                    manifestStartUrl = resolveUrl(manifest.start_url);
                    const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
                    const bestIcon = icons.find((icon) => /192|512/.test(String(icon?.sizes || ""))) || icons[0];
                    manifestIconUrl = resolveUrl(bestIcon?.src);
                }
            }
        } catch {
            /* manifest optional */
        }

        const pageTitle =
            String(
                document.querySelector('meta[name="application-name"]')?.getAttribute("content") ||
                    document.title ||
                    ""
            ).trim() || "App";
        const pageIcon =
            document.querySelector<HTMLLinkElement>('link[rel~="icon" i]')?.href ||
            document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href ||
            "";

        const apps = related
            .map((row) => {
                const platform = String(row?.platform || "webapp").toLowerCase();
                const rawId = String(row?.id || "").trim();
                const rawUrl = String(row?.url || "").trim();
                const candidateUrl = [manifestStartUrl, rawUrl, rawId].find((u) =>
                    /^https?:\/\//i.test(String(u || ""))
                );
                const launchUrl = String(candidateUrl || "").trim();
                let fallbackName = pageTitle;
                if (launchUrl && fallbackName === "App") {
                    try {
                        fallbackName = new URL(launchUrl).hostname;
                    } catch {
                        /* keep */
                    }
                }
                let fallbackIcon = manifestIconUrl || pageIcon;
                if (!fallbackIcon && launchUrl) {
                    try {
                        fallbackIcon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(
                            new URL(launchUrl).hostname
                        )}&sz=64`;
                    } catch {
                        /* ignore */
                    }
                }
                const idKey = rawId || rawUrl || launchUrl;
                if (!idKey) return null;
                return {
                    id: `related:${platform}:${idKey}`,
                    name: manifestName || fallbackName,
                    launchUrl: launchUrl || undefined,
                    iconUrl: fallbackIcon || undefined,
                    source: "related" as const,
                    origin: location.origin
                };
            })
            .filter(Boolean);
        if (!apps.length) return;
        chrome.runtime.sendMessage({ type: "crx:related-apps", apps }, () => {
            void chrome.runtime.lastError;
        });
    } catch {
        /* getInstalledRelatedApps may be unavailable or denied */
    }
};

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
        globalThis.setTimeout(() => void reportInstalledRelatedApps(), 250);
    }, { once: true });
} else {
    globalThis.setTimeout(() => void reportInstalledRelatedApps(), 250);
}

// Overlay: injects shared styles + toast/clipboard receivers only; DOM nodes are created on demand.
// WHY: file:// markdown is a unique origin — skip overlay so we do not trigger nested file loads.
if (!isFileMarkdownPage()) initOverlay();

// ---------------------------------------------------------------------------
// Coordinate / element tracking (for context-menu hit-testing)
// ---------------------------------------------------------------------------

const coordinate: [number, number] = [0, 0];
let lastElement: HTMLElement | null = null;
let selectionNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let lastSelectionKey = "0";
const notifySelectionState = () => {
    const selectedText = (typeof window != "undefined" ? window : globalThis)?.getSelection?.()?.toString?.() || "";
    const trimmed = selectedText.trim();
    const hasSelection = Boolean(trimmed);
    const length = trimmed.length;
    const nextKey = `${hasSelection ? "1" : "0"}-${length}`;
    if (nextKey === lastSelectionKey) return;
    lastSelectionKey = nextKey;
    try {
        if (!chrome?.runtime?.id) return;
        chrome.runtime.sendMessage({ type: "crx-selection-change", hasSelection, length }, () => {
            if (chrome.runtime.lastError) {
                // Ignore when content script belongs to a stale extension context.
                return;
            }
        });
    } catch {
        // ignore
    }
};

document.addEventListener("selectionchange", () => {
    if (selectionNotifyTimer) clearTimeout(selectionNotifyTimer);
    selectionNotifyTimer = setTimeout(() => notifySelectionState(), 120);
});
setTimeout(() => notifySelectionState(), 120);

const maybeRedirectFileMarkdownToViewer = () => {
    try {
        const href = String(globalThis?.location?.href || "");
        if (!href.startsWith("file:")) return;
        const pathname = String(globalThis?.location?.pathname || "");
        if (!/\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)(?:$|[?#])/i.test(pathname)) return;
        if (globalThis?.sessionStorage?.getItem("crx-file-markdown-redirected") === "1") return;
        const maxAttempts = 8;
        const attemptDelayMs = 120;
        let attempts = 0;
        const sendWhenReady = () => {
            attempts += 1;
            const text = (document?.body?.innerText || document?.documentElement?.innerText || "").trim();
            if (!text) {
                if (attempts < maxAttempts) {
                    globalThis.setTimeout(sendWhenReady, attemptDelayMs);
                }
                return;
            }
            globalThis?.sessionStorage?.setItem?.("crx-file-markdown-redirected", "1");
            chrome.runtime.sendMessage({ type: "crx:file-markdown-open", url: href, text }, () => {
                if (chrome.runtime.lastError) {
                    // Keep quiet in stale contexts / disabled runtime.
                    return;
                }
            });
        };
        sendWhenReady();
    } catch {
        /* ignore */
    }
};

if (document.readyState === "loading") {
    globalThis.setTimeout(maybeRedirectFileMarkdownToViewer, 0);
    document.addEventListener("DOMContentLoaded", () => {
        globalThis.setTimeout(maybeRedirectFileMarkdownToViewer, 40);
    }, { once: true });
} else {
    globalThis.setTimeout(maybeRedirectFileMarkdownToViewer, 0);
    globalThis.setTimeout(maybeRedirectFileMarkdownToViewer, 120);
}

const savePosition = (e: PointerEvent | MouseEvent) => {
    coordinate[0] = e.clientX;
    coordinate[1] = e.clientY;
    lastElement = e.target as HTMLElement | null;
};

document.addEventListener("pointerdown", savePosition, { passive: true, capture: true });
document.addEventListener("pointerup", savePosition, { passive: true, capture: true });
document.addEventListener("click", savePosition as EventListener, { passive: true, capture: true });
document.addEventListener("contextmenu", (e) => {
    savePosition(e);
    lastElement = (e.target as HTMLElement) || lastElement;
}, { passive: true, capture: true });

// ---------------------------------------------------------------------------
// Copy-as-* operations (context menu → content script)
// ---------------------------------------------------------------------------

const copyOps = new Map<string, (el: HTMLElement) => unknown>([
    ["copy-as-latex", copyAsTeX],
    ["copy-as-mathml", copyAsMathML],
    ["copy-as-markdown", copyAsMarkdown],
    ["copy-as-html", copyAsHTML],
]);

const toUserFsPath = (rawPath: string): string => {
    const value = String(rawPath || "").trim();
    if (!isUserScopePath(value)) return "";
    return toUserRelativePath(value);
};

const encodeArrayBufferBase64 = (buffer: ArrayBuffer): string => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
};

const listUserFsDirectory = async (path: string) => {
    const relPath = toUserFsPath(path);
    if (relPath === "" && path !== "/user/" && path !== "/user") return { ok: false, error: "Invalid /user path" };

    let dir = await navigator.storage.getDirectory();
    for (const part of relPath.split("/").filter(Boolean)) {
        dir = await dir.getDirectoryHandle(part, { create: false });
    }

    const entries: Array<{ name: string; kind: "file" | "directory" }> = [];
    for await (const [name, handle] of dir.entries()) {
        entries.push({ name, kind: handle.kind as "file" | "directory" });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, path, entries };
};

const readUserFsFile = async (path: string) => {
    const relPath = toUserFsPath(path);
    if (!relPath || relPath.endsWith("/")) return { ok: false, error: "Invalid file path" };

    const parts = relPath.split("/").filter(Boolean);
    const filename = parts.pop();
    if (!filename) return { ok: false, error: "Missing filename" };

    let dir = await navigator.storage.getDirectory();
    for (const part of parts) {
        dir = await dir.getDirectoryHandle(part, { create: false });
    }
    const fileHandle = await dir.getFileHandle(filename, { create: false });
    const file = await fileHandle.getFile();
    const base64 = encodeArrayBufferBase64(await file.arrayBuffer());
    return {
        ok: true,
        path,
        file: {
            name: file.name,
            type: file.type || "application/octet-stream",
            size: file.size,
            lastModified: file.lastModified,
            base64
        }
    };
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // Selection query
    if (msg?.type === "highlight-selection") {
        sendResponse({ selection: (typeof window != "undefined" ? window : globalThis)?.getSelection()?.toString?.() ?? "" });
        return true;
    }

    // Copy-as-* operations
    if (typeof msg?.type === "string" && copyOps.has(msg.type)) {
        (async () => {
            const op = copyOps.get(msg.type)!;
            const target =
                lastElement ||
                (document.elementFromPoint(coordinate[0], coordinate[1]) as HTMLElement | null) ||
                document.body;

            try {
                const mayTranslate = msg.type === "copy-as-markdown" || msg.type === "copy-as-html";
                if (mayTranslate) showToast("Processing...");
                await op(target);
                showToast("Copied");
                sendResponse({ ok: true });
            } catch (e) {
                console.warn("[Content] Copy operation failed:", e);
                showToast("Failed to copy");
                sendResponse({ ok: false });
            }
        })();
        return true;
    }

    if (msg?.type === "crx-user-fs-bridge" || msg?.type === "request:crx-user-fs-bridge") {
        (async () => {
            try {
                const bridgeData = (msg?.data && typeof msg.data === "object") ? msg.data : msg;
                const action = String(bridgeData?.action || "").trim();
                const path = String(bridgeData?.path || "").trim();
                if (action === "list") {
                    sendResponse(await listUserFsDirectory(path));
                    return;
                }
                if (action === "read-file") {
                    sendResponse(await readUserFsFile(path));
                    return;
                }
                sendResponse({ ok: false, error: `Unknown action: ${action}` });
            } catch (error) {
                sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
            }
        })();
        return true;
    }

    return false;
});

// ---------------------------------------------------------------------------
// Rect-selector for CRX-Snip (triggered by popup)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "crx-snip-select-rect") return false;

    (async () => {
        try {
            // WHY: the content bundle loads via dynamic import after document_start;
            // rect-selector registers on DOMContentLoaded (needs document.body).
            // One 100ms wait loses the race on slow pages — poll until ready.
            const getSelector = () => (typeof window != "undefined" ? window : globalThis)?.crxSnipSelectRect;
            for (let waited = 0; !getSelector() && waited < 2000; waited += 100) {
                await new Promise((r) => setTimeout(r, 100));
            }
            if (!getSelector()) throw new Error("Rect selector not available");
            const rect = await getSelector();
            // WHY: the SW-side crop needs the page's devicePixelRatio to map
            // CSS-px selection coords onto the device-px screenshot (HiDPI/zoom).
            // INVARIANT: rect stays pure {x,y,width,height}; dprHint goes beside
            // it — rects may reach captureVisibleTab options, where Chrome
            // rejects unknown keys ("Unexpected property: 'dprHint'").
            const dprHint = (typeof devicePixelRatio === "number" && devicePixelRatio > 0) ? devicePixelRatio : 1;
            sendResponse({ rect, dprHint });
        } catch (e) {
            sendResponse({ rect: null, error: e instanceof Error ? e.message : String(e) });
        }
    })();
    return true;
});

// ---------------------------------------------------------------------------
// CRX result pipeline delivery (page notifications)
// ---------------------------------------------------------------------------

const showPageNotification = (message: string, type: "success" | "error" | "info" = "info") => {
    try {
        const prefix = type === "error" ? "❌ " : type === "success" ? "✅ " : "";
        showToast({ message: `${prefix}${message}`, kind: type === "error" ? "error" : type === "success" ? "success" : "info", duration: 4200 });
    } catch {
        if ("Notification" in (typeof window != "undefined" ? window : globalThis) && Notification.permission === "granted") {
            new Notification("CWSP-crx", { body: message, icon: chrome.runtime.getURL("icons/icon.png") });
        }
    }
};

// BroadcastChannel listener
const resultBC = new BroadcastChannel("rs-content-script");
resultBC.onmessage = ({ data }) => {
    if (data?.type === "crx-result-delivered" && data.result?.type === "processed" && typeof data.result.content === "string") {
        const preview = data.result.content.length > 60 ? data.result.content.slice(0, 60) + "..." : data.result.content;
        showPageNotification(`📋 Copied to clipboard!\n${preview}`, "success");
    }
};

// chrome.runtime listener (SW → content script)
chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "crx-result-delivered" && msg.result?.type === "processed" && typeof msg.result.content === "string") {
        const preview = msg.result.content.length > 60 ? msg.result.content.slice(0, 60) + "..." : msg.result.content;
        showPageNotification(`📋 Copied to clipboard!\n${preview}`, "success");
    }
});
