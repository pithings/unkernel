// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest preview, the page's side: a web server running in the guest
// (e.g. on port 8000) shown in this page, in an iframe or a tab, at
// <scope><id>/<port>/<path>. The service worker preview-sw.js (served by the
// embedder, registered here) relays those requests to this page; servePreview()
// answers the ones for its id with vm.fetch() on the guest's
// 127.0.0.1:<port>, and streams the body back in chunks. The message format
// is at the top of preview-sw.js.
//
// WebSockets never reach the service worker, so preview documents get the
// worker's shim (previewShim() in preview-sw.js), whose WebSocket asks this
// page over the BroadcastChannel "kw-vm-<id>" (message format there). Each
// socket is websocketOver() (js/core/ws.ts) over vm.connect() to the guest's
// 127.0.0.1:<port>. The guest's messages go out only while the document has
// credits (it acks each one it delivered), so a slow document holds the
// guest back through vsock credit instead of growing a queue here. Web Locks
// tell each side when the other is gone: the document holds "kw-ws-<id>"
// while its socket lives, this page "kw-vm-<id>" until close().
//
// Secure contexts only (service workers), and same-origin: the guest's
// pages can script this page, so trusted content only.
import type { ByteDuplex } from "../core/http.ts";
import { websocketOver, type GuestWebSocket } from "../core/ws.ts";

/** What the preview needs of a kernel handle: vm.fetch(), vm.connect(), and vm.exited if it has one. */
export interface PreviewGuest {
	fetch(input: string, init?: RequestInit): Promise<Response>;
	connect(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex>;
	/** Once it resolves, requests get 503 and the WebSockets end. */
	readonly exited?: Promise<unknown>;
}

export interface PreviewOptions {
	/** The URL of preview-sw.js (the package's `unkernel/preview-sw.js`), served from this page's origin. */
	serviceWorker: string | URL;
	/**
	 * The service worker's scope, a path of this origin (relative to this
	 * page, as register() takes it); preview URLs are <scope><id>/<port>/<path>.
	 * It must not contain this page. Default: `vm/` next to the service
	 * worker's script.
	 */
	scope?: string;
}

/** A guest's web servers, served to this page's iframes and tabs. */
export interface GuestPreview {
	/** Random per servePreview() call; part of every preview URL. */
	readonly id: string;
	/** The service worker's scope (a path ending in "/"). */
	readonly scope: string;
	/** The URL of a guest port's page: <scope><id>/<port><path> (path from "/", with the query; default "/"). */
	url(port: number, path?: string): string;
	/** Resolves once the service worker is active and previews load; rejects if it does not install. */
	ready(): Promise<void>;
	/** Stop answering: requests then fail as if no page ran the guest, and the WebSockets end. */
	close(): void;
}

/** Relayed requests running at once; the rest wait. Each guest connection forks a server process. */
const MAX_ACTIVE = 8;
/** Chunks sent ahead of the service worker's asking. */
const CREDITS = 4;
/** Not passed on to the guest: hop-by-hop, and what vm.fetch() sets itself. */
const SKIP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "accept-encoding"]);
/** WebSockets open at once: each is a guest connection and often a server process. */
const MAX_SOCKETS = 32;
/** Messages sent ahead of the document's acks. */
const WS_CREDITS = 16;
/** The guest's server must finish the handshake within this. */
const HANDSHAKE_MS = 30_000;
/** The tab came back after this long: look for a new service worker script again. */
const RECHECK_MS = 3600_000;

interface RelayRequest {
	t: "kw-vm-fetch";
	vmId: string;
	port: number;
	method: string;
	/** Path and query. */
	path: string;
	headers: [string, string][];
	body: ArrayBuffer | null;
}

type FromDoc =
	| { t: "ws-open"; id: string; port: number; path: string; protocols: string[] }
	| { t: "ws-send"; id: string; data: string | ArrayBuffer }
	| { t: "ws-ack"; id: string }
	| { t: "ws-close"; id: string; code?: number; reason?: string };

interface Sock {
	readonly abort: AbortController;
	ws: GuestWebSocket | null;
	credits: number;
	wake: (() => void) | null;
	/** The document is gone or closed it before it opened: nothing more goes to it. */
	dropped: boolean;
}

/** Why previews cannot run here, or undefined. */
export function previewBlocker(): string | undefined {
	if (typeof navigator === "undefined" || !navigator.serviceWorker || globalThis.isSecureContext === false)
		return "the preview needs service workers, which need a secure context (https or localhost)";
	return undefined;
}

/**
 * Serve the guest's web servers to this page: register the service worker
 * (`options.serviceWorker`, the package's preview-sw.js on this origin) and
 * answer its requests for this preview's id. Throws where previewBlocker()
 * says why.
 */
export function servePreview(vm: PreviewGuest, options: PreviewOptions): GuestPreview {
	const blocker = previewBlocker();
	if (blocker) throw new Error(`servePreview: ${blocker}`);
	const swUrl = new URL(options.serviceWorker, location.href);
	swUrl.hash = ""; // a worker's scriptURL has none
	if (swUrl.origin !== location.origin) throw new Error(`servePreview: the service worker must be on this page's origin, not ${swUrl.origin}`);
	// A scope given resolves against this page, as register() does; the default sits next to the script.
	const scope = options.scope === undefined ? scopePath("servePreview", "vm/", swUrl) : scopePath("servePreview", options.scope, location.href);
	const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");

	let running = true, closed = false, active = 0;
	const waiting: Array<() => void> = [];
	const socks = new Map<string, Sock>();
	/** Each relayed request's stop: close() ends them. */
	const relays = new Set<() => void>();
	// No BroadcastChannel: previews without WebSockets (the shim gives up too).
	const chan = typeof BroadcastChannel === "function" ? new BroadcastChannel(`kw-vm-${id}`) : null;
	let releasePage: () => void = () => {};

	const post = (m: object) => { try { chan?.postMessage(m); } catch { /* closed */ } };
	const wakeSock = (s: Sock) => { const w = s.wake; s.wake = null; w?.(); };
	const slot = (): Promise<void> => {
		if (active < MAX_ACTIVE) { active++; return Promise.resolve(); }
		return new Promise((r) => waiting.push(() => { active++; r(); }));
	};
	const release = () => { active--; waiting.shift()?.(); };

	/** Every socket ends (1006 to the documents). */
	function endSockets() {
		for (const [sid, s] of socks) {
			post({ t: "ws-closed", id: sid, code: 1006, reason: "", wasClean: false });
			drop(s);
		}
		socks.clear();
	}

	/** The document no longer listens: end the guest side. */
	function drop(s: Sock) {
		if (s.dropped) return;
		s.dropped = true;
		wakeSock(s);
		if (s.ws) s.ws.close();
		else s.abort.abort();
	}

	function onRelay(e: MessageEvent) {
		const d = e.data as Partial<RelayRequest> | null;
		const port = e.ports[0];
		// Another preview's (another kernel, another tab): its own page answers.
		if (closed || !port || d?.t !== "kw-vm-fetch" || d.vmId !== id) return;
		port.postMessage({ t: "accept" });
		void serve(d as RelayRequest, port);
	}

	async function serve(r: RelayRequest, port: MessagePort) {
		const abort = new AbortController();
		let cancelled = false, credits = CREDITS;
		let wake: (() => void) | null = null;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		const stop = () => {
			cancelled = true;
			abort.abort();
			void reader?.cancel().catch(() => {}); // a PreviewGuest's stream may not follow the signal
			const w = wake;
			wake = null;
			w?.();
		};
		port.onmessage = (e: MessageEvent<{ t?: string }>) => {
			if (e.data?.t === "more") credits++;
			else if (e.data?.t === "cancel") stop();
			const w = wake;
			wake = null;
			w?.();
		};
		// close(): the worker gets an error (a 502, or an error in the body) and the guest's response is dropped.
		const closeStop = () => {
			if (!cancelled) port.postMessage({ t: "error", status: 502, message: "The preview was closed." });
			stop();
		};
		relays.add(closeStop);
		await slot();
		try {
			if (cancelled) return;
			if (!running) { port.postMessage({ t: "error", status: 503, message: "The kernel is not running: reboot it, then open the preview again." }); return; }
			const headers = new Headers();
			for (const [k, v] of r.headers) {
				if (SKIP.has(k.toLowerCase())) continue;
				try { headers.append(k, v); } catch { /* a value Headers refuses */ }
			}
			headers.set("accept-encoding", "identity"); // a synthesized response is not decoded by the browser
			const guest = `http://localhost:${r.port}`;
			if (headers.has("origin")) headers.set("origin", guest); // as the guest's server sees itself (CSRF checks)
			let res: Response;
			try {
				res = await vm.fetch(guest + r.path, { method: r.method, headers, body: r.body, redirect: "manual", signal: abort.signal });
			} catch (e) {
				if (!cancelled) port.postMessage({ t: "error", status: 502, message: `Nothing answered on the guest's port ${r.port} (${(e as Error)?.message ?? e}). Is a server listening there?` });
				return;
			}
			if (cancelled) { void res.body?.cancel().catch(() => {}); return; }
			port.postMessage({ t: "head", status: res.status, statusText: res.statusText, headers: [...res.headers] });
			reader = res.body?.getReader();
			if (reader) {
				for (;;) {
					while (credits <= 0 && !cancelled) await new Promise<void>((w) => { wake = w; });
					if (cancelled) { void reader.cancel().catch(() => {}); return; }
					const { done, value } = await reader.read();
					if (cancelled) return;
					if (done) break;
					if (!value?.byteLength) continue;
					const copy = value.slice(); // its own ArrayBuffer to transfer (the stream's may be shared or reused)
					credits--;
					port.postMessage({ t: "chunk", data: copy.buffer }, [copy.buffer]);
				}
			}
			if (!cancelled) port.postMessage({ t: "end" });
		} catch (e) {
			if (!cancelled) port.postMessage({ t: "error", status: 502, message: `The guest's response failed: ${(e as Error)?.message ?? e}` });
		} finally {
			relays.delete(closeStop);
			release();
			port.close();
		}
	}

	function onDoc(d: FromDoc | null) {
		if (!d || typeof d.id !== "string") return;
		const s = socks.get(d.id);
		switch (d.t) {
			case "ws-open":
				if (!s) void openSocket(d);
				break;
			case "ws-send":
				if (!s?.ws) break;
				if (typeof d.data === "string") void s.ws.send(d.data).then(() => post({ t: "ws-sent", id: d.id, n: new TextEncoder().encode(d.data as string).length }));
				else if (d.data instanceof ArrayBuffer) { const n = d.data.byteLength; void s.ws.send(new Uint8Array(d.data)).then(() => post({ t: "ws-sent", id: d.id, n })); }
				break;
			case "ws-ack":
				if (s) { s.credits++; wakeSock(s); }
				break;
			case "ws-close":
				if (!s) break;
				if (s.ws && d.code !== undefined && !s.dropped) {
					try { s.ws.close(d.code, d.reason ?? ""); } catch { s.ws.close(); }
				} else if (s.ws && !s.dropped) s.ws.close();
				else drop(s); // before it opened: the document already reported the failure
				break;
		}
	}

	async function openSocket(d: Extract<FromDoc, { t: "ws-open" }>) {
		const sid = d.id;
		const fail = (message: string) => post({ t: "ws-error", id: sid, message });
		if (!Number.isInteger(d.port) || d.port < 1 || d.port > 65535 || typeof d.path !== "string" || !d.path.startsWith("/")) return fail("a bad WebSocket request");
		if (!running) return fail("the kernel is not running: reboot it, then reload the preview");
		if (socks.size >= MAX_SOCKETS) return fail(`too many WebSockets into the guest (at most ${MAX_SOCKETS} at once)`);
		const s: Sock = { abort: new AbortController(), ws: null, credits: WS_CREDITS, wake: null, dropped: false };
		socks.set(sid, s);
		post({ t: "ws-accept", id: sid });
		// Granted once the document lets go of it: it closed the socket, or it is gone.
		navigator.locks?.request(`kw-ws-${sid}`, () => drop(s)).catch(() => {});

		const guest = `http://localhost:${d.port}`;
		let ws: GuestWebSocket;
		try {
			ws = await websocketOver((port, o) => vm.connect(port, o), `ws://localhost:${d.port}${d.path}`, {
				protocols: Array.isArray(d.protocols) ? d.protocols.map(String) : [],
				headers: { origin: guest }, // as the guest's server sees itself (origin checks)
				signal: AbortSignal.any([s.abort.signal, AbortSignal.timeout(HANDSHAKE_MS)]),
			});
		} catch (e) {
			socks.delete(sid);
			if (!s.dropped) fail(`${(e as Error)?.message ?? e}`.replace(/^websocketOver: /, "") + ` (the guest's port ${d.port})`);
			return;
		}
		if (s.dropped) { ws.close(); socks.delete(sid); return; }
		s.ws = ws;
		post({ t: "ws-opened", id: sid, protocol: ws.protocol });

		const reader = ws.messages.getReader();
		try {
			for (;;) {
				while (s.credits <= 0 && !s.dropped) await new Promise<void>((r) => { s.wake = r; });
				if (s.dropped) break;
				const { done, value } = await reader.read();
				if (done) break;
				s.credits--;
				const data = typeof value === "string" ? value
					: value.byteOffset === 0 && value.byteLength === value.buffer.byteLength ? value.buffer : value.slice().buffer;
				post({ t: "ws-msg", id: sid, data });
			}
		} catch { /* the stream does not error; a closed one ends the loop */ }
		const c = await ws.closed;
		if (socks.get(sid) === s) socks.delete(sid);
		if (!s.dropped) post({ t: "ws-closed", id: sid, ...c });
	}

	if (chan) chan.onmessage = (e: MessageEvent<FromDoc | null>) => onDoc(e.data);
	// Held until close(): documents waiting for it learn that this page is gone.
	navigator.locks?.request(`kw-vm-${id}`, () => closed ? undefined : new Promise<void>((r) => { releasePage = r; })).catch(() => {});
	const sw = navigator.serviceWorker;
	sw.addEventListener("message", onRelay);
	sw.startMessages(); // this page is not controlled (it is outside the scope)
	const registered = register("servePreview", sw, swUrl, scope);
	registered.catch(() => {}); // reported by ready()
	const onExit = () => { running = false; endSockets(); };
	vm.exited?.then(onExit, onExit);
	// Loads of this page are outside the scope, so the browser's own update check on navigation never
	// runs: look again whenever the tab is shown an hour after the last look.
	let checkedAt = Date.now();
	const onVisible = () => {
		if (document.visibilityState !== "visible" || Date.now() - checkedAt < RECHECK_MS) return;
		checkedAt = Date.now();
		sw.getRegistration(location.origin + scope).then((r) => {
			if (!r || new URL(r.scope).pathname !== scope) console.warn(`servePreview: no service worker registered at ${scope} to update`);
			else return r.update().catch(() => {}); // offline: the active one stays
		}).catch(() => {});
	};
	registered.then(() => { if (!closed) globalThis.document?.addEventListener("visibilitychange", onVisible); }, () => {});

	return {
		id,
		scope,
		url: (port, path = "/") => `${scope}${id}/${port}${path}`,
		ready: () => registered,
		close() {
			if (closed) return;
			closed = true;
			running = false;
			sw.removeEventListener("message", onRelay);
			globalThis.document?.removeEventListener("visibilitychange", onVisible);
			for (const stopRelay of [...relays]) stopRelay();
			endSockets();
			// After the sockets' ws-closed went out: a released lock tells the documents too, as a failure.
			setTimeout(() => { chan?.close(); releasePage(); }, 0);
		},
	};
}

/** A scope as the browser registers it: a path of this origin ending in "/", which must not contain this page. */
function scopePath(what: string, scope: string | URL, base: string | URL): string {
	const u = new URL(scope, base);
	if (u.origin !== location.origin || u.search || u.hash) throw new Error(`${what}: the scope must be a path of this page's origin, not ${String(scope)}`);
	const path = u.pathname.replace(/\/?$/, "/");
	if (location.pathname.startsWith(path)) throw new Error(`${what}: the scope ${path} must not contain this page (${location.pathname})`);
	return path;
}

/** Register the worker; resolves once a worker of this script URL is active at the scope. */
async function register(what: string, sw: ServiceWorkerContainer, url: URL, scope: string): Promise<void> {
	// Not navigator.serviceWorker.ready: the scope does not control this page, so it never resolves.
	// The scope as an absolute URL: a path starting with "//" would name a host.
	const r = await sw.register(url, { scope: location.origin + scope, updateViaCache: "none" });
	// register() with an unchanged URL does not look for a new script, and loads of this page are
	// outside the scope, so nothing else would: look now, before previews load, so that an older
	// worker answers none of them. Offline, the active one stays.
	if (r.active?.scriptURL === url.href) await r.update().catch(() => {});
	// A new script installs and activates at once (skipWaiting).
	for (;;) {
		const w = r.installing ?? r.waiting ?? r.active;
		if (!w) throw new Error(`${what}: the service worker did not install`);
		await new Promise<void>((resolve) => {
			const check = () => {
				if (w.state !== "activated" && w.state !== "redundant") return;
				w.removeEventListener("statechange", check);
				resolve();
			};
			w.addEventListener("statechange", check);
			check();
		});
		// A newer one took its place meanwhile (another tab's update): wait for that one.
		if (w.state === "redundant" && (r.installing ?? r.waiting)) continue;
		// A failed update leaves the active worker of the same script.
		if (r.active?.scriptURL === url.href) return;
		throw new Error(`${what}: the service worker ${url.pathname} ${w.state === "redundant" ? "failed to install" : `is not the one active at ${scope}`}`);
	}
}

/**
 * A preview document followed a root-relative link or redirect out of
 * <scope><id>/<port>/, which the service worker cannot catch (navigations
 * outside its scope reach the server, which may answer with the embedding
 * page): the way back under the prefix, or null. Call it before booting a
 * kernel and go there instead. `scope` is the preview's `scope`, an
 * absolute path. Known from the iframe's data-kw-preview attribute (its
 * preview's <scope><id>/<port>/), else from the referrer.
 */
export function previewEscape(scope: string): string | null {
	// Relative to what? This page is the escaped one, not the embedder: only an absolute path is
	// unambiguous. Normalized as register() normalizes it (/my app/ is /my%20app/).
	const u = new URL(scope, location.origin);
	if (!scope.startsWith("/") || u.origin !== location.origin) throw new TypeError(`previewEscape: the scope must be an absolute path such as "/vm/" (the preview's \`scope\`), not ${JSON.stringify(scope)}`);
	scope = u.pathname.replace(/\/?$/, "/");
	if (location.pathname.startsWith(scope)) return null;
	let from = "";
	try { from = (window.frameElement as HTMLElement | null)?.dataset.kwPreview ?? ""; } catch { /* a cross-origin parent */ }
	if (!from && document.referrer) {
		try {
			const u = new URL(document.referrer);
			if (u.origin === location.origin) from = u.pathname;
		} catch { /* not a URL */ }
	}
	const re = new RegExp(`^${scope.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\w-]+/\\d+(?=/)`);
	const m = re.exec(from);
	return m ? m[0] + location.pathname + location.search + location.hash : null;
}
