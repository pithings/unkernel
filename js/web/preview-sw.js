// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The guest preview's service worker (unkernel/preview-sw.js): serve this
// file from your own origin and pass its URL to servePreview() (preview.ts,
// which registers it). It answers <scope><vmId>/<port>/<path> by relaying
// the request to the page that runs that kernel, which calls vm.fetch() on
// the guest's 127.0.0.1:<port> and streams the response back. A preview
// document's own requests outside the scope (root-relative: /style.css,
// Vite's /@vite/client) go to its guest port too. Everything else goes to
// the network as if there were no worker.
//
// WebSockets never reach a service worker, so HTML documents it relays get
// <script src="<this script>?unkernel-ws=<vmId>/<port>"> right after their
// doctype. This worker answers that URL with previewShim() below, whose
// WebSocket talks to the page over a BroadcastChannel (preview.ts).
//
// Stateless on purpose: browsers stop idle service workers, so every fetch
// asks the open windows again. Each window that is not itself a preview
// gets the request with a MessagePort of its own; the page that owns the
// vmId answers "accept" on it, the others ignore it. Over the accepted port
// (no transferable streams: Safari lacks them):
//   page -> here: {t:"accept"}, then {t:"head", status, statusText, headers},
//                 {t:"chunk", data: ArrayBuffer}..., {t:"end"} or {t:"error", status, message}
//   here -> page: {t:"more"} (the body stream wants a chunk), {t:"cancel"}
// The page may send a few chunks ahead (credits, preview.ts), so a chunk
// is not a round trip each.
//
// A plain script, not a module, and not part of the TypeScript build, so
// that every engine with service workers runs it as it is. Another service
// worker may importScripts() it; the scope is then that worker's, and the
// function around it keeps its names out of that worker's.

(() => {
	"use strict";

	/** The scope's path, e.g. /vm/: preview URLs are under it. */
	const SCOPE = new URL(self.registration.scope).pathname.replace(/\/?$/, "/");
	const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	/** <scope><vmId>/<port>[/<path>] */
	const PREVIEW_RE = new RegExp(`^${escapeRe(SCOPE)}([A-Za-z0-9_-]{1,64})/(\\d{1,5})(/.*)?$`);
	/** A page must accept within this, else 502 (no page runs that kernel any more). */
	const ACCEPT_MS = 5000;
	/** The guest must send the status line and headers within this, else 504. */
	const HEAD_MS = 60000;
	/**
	 * The page is usually cross-origin isolated (COOP same-origin, COEP
	 * require-corp), so a document in its iframe must declare COEP too.
	 * require-corp, not credentialless: Safari does not implement
	 * credentialless, and an iframe without a COEP it knows is blocked there.
	 * The cost: a guest page's cross-origin subresources (a CDN) load only if
	 * they send CORP or CORS.
	 */
	const COEP = "require-corp";
	/** Not passed on from the guest: hop-by-hop, and what the browser computes itself. */
	const DROP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "set-cookie", "set-cookie2",
		"cross-origin-embedder-policy", "cross-origin-resource-policy", "cross-origin-opener-policy"]);
	const NULL_BODY = new Set([101, 103, 204, 205, 304]);
	/** The WebSocket shim's query parameter on this script's URL: ?unkernel-ws=<vmId>/<port>. */
	const SHIM_PARAM = "unkernel-ws";
	const SHIM_ARG_RE = /^([A-Za-z0-9_-]{1,64})\/(\d{1,5})$/;
	/** How far into a document the doctype is looked for before the shim goes at the start. */
	const SNIFF_BYTES = 1024;

	// A new worker takes over at once: the relay's messages stay compatible.
	self.addEventListener("install", () => { self.skipWaiting(); });
	self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });

	self.addEventListener("fetch", (event) => {
		const url = new URL(event.request.url);
		if (url.origin !== location.origin) return; // cross-origin: the network, as usual
		if (url.pathname === location.pathname && url.searchParams.has(SHIM_PARAM)) {
			event.respondWith(shimScript(url.searchParams.get(SHIM_PARAM)));
			return;
		}
		const m = PREVIEW_RE.exec(url.pathname);
		if (!m) {
			// A preview document's root-relative request: to its guest port. Its
			// clientId is that document (or a worker it started); a navigation has none.
			if (event.clientId && event.request.mode !== "navigate") event.respondWith(fromPreview(event, url));
			return; // otherwise not a preview URL: the network, as if there were no worker
		}
		// <scope><id>/<port> without the slash: relative URLs in the page need it.
		if (m[3] === undefined) event.respondWith(Response.redirect(new URL(`${url.pathname}/${url.search}`, url).href, 308));
		else event.respondWith(relay(event, m[1], Number(m[2]), m[3] + url.search));
	});

	/** A request of a document this worker controls: relayed if that document is a preview, else from the network. */
	async function fromPreview(event, url) {
		const client = await self.clients.get(event.clientId);
		const m = client && PREVIEW_RE.exec(new URL(client.url).pathname);
		if (!m || m[3] === undefined) return fetch(event.request);
		return relay(event, m[1], Number(m[2]), url.pathname + url.search);
	}

	function text(status, msg) {
		return new Response(`${msg}\n`, {
			status,
			headers: {
				"content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
				"cross-origin-embedder-policy": COEP, "cross-origin-resource-policy": "same-origin",
			},
		});
	}

	/** The WebSocket shim for one preview document: previewShim() with its vmId, port and this scope. */
	function shimScript(arg) {
		const m = SHIM_ARG_RE.exec(arg ?? "");
		if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) return text(400, `Bad ${SHIM_PARAM}: expected <vmId>/<port>.`);
		return new Response(`(${previewShim})(${JSON.stringify(m[1])}, ${Number(m[2])}, ${JSON.stringify(SCOPE)});\n`, {
			headers: {
				"content-type": "text/javascript; charset=utf-8", "cache-control": "no-store",
				"cross-origin-embedder-policy": COEP, "cross-origin-resource-policy": "same-origin",
			},
		});
	}

	/** A redirect to the guest itself (http://localhost:<port>/x) or to /x, kept under the prefix. */
	function relocate(v, prefix, port) {
		if (v.startsWith("/") && !v.startsWith("//")) return prefix + v;
		if (!/^https?:\/\//i.test(v)) return v; // relative to the request: already under the prefix
		try {
			const u = new URL(v);
			const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
			if (local && u.protocol === "http:" && (u.port || "80") === String(port)) return prefix + u.pathname + u.search + u.hash;
		} catch { /* not a URL: as it is */ }
		return v;
	}

	async function relay(event, vmId, port, path) {
		const req = event.request;
		const prefix = `${SCOPE}${vmId}/${port}`;
		if (port < 1 || port > 65535) return text(400, `Bad port in ${prefix}/`);
		const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
		const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		const pages = all.filter((c) => !new URL(c.url).pathname.startsWith(SCOPE));
		const gone = `No open page runs VM ${vmId}: the preview needs the page that started it, in this browser. ` +
			"Each boot gets a new id, so after a reload open the preview again from the page.";
		if (!pages.length) return text(502, gone);

		let finish;
		const done = new Promise((r) => { finish = r; });
		event.waitUntil(done); // keep this worker alive while the body streams
		return new Promise((resolve) => {
			let owner = null, timer = 0, ctrl = null, wake = null;
			const ports = [];
			const settle = (res) => { clearTimeout(timer); resolve(res); };
			const end = () => { clearTimeout(timer); for (const p of ports) p.close(); finish(); };
			const msg = { t: "kw-vm-fetch", vmId, port, method: req.method, path, headers: [...req.headers], body };
			for (const c of pages) {
				const ch = new MessageChannel();
				ports.push(ch.port1);
				ch.port1.onmessage = (e) => onMessage(ch.port1, e.data);
				c.postMessage(msg, [ch.port2]);
			}
			timer = setTimeout(() => { settle(text(502, gone)); end(); }, ACCEPT_MS);

			function onMessage(p, d) {
				if (!d || typeof d.t !== "string") return;
				if (!owner) {
					if (d.t !== "accept") return;
					owner = p;
					for (const q of ports) if (q !== p) q.close();
					ports.length = 0;
					ports.push(p);
					clearTimeout(timer);
					timer = setTimeout(() => { p.postMessage({ t: "cancel" }); settle(text(504, `The guest's port ${port} did not answer within ${HEAD_MS / 1000} s.`)); end(); }, HEAD_MS);
					return;
				}
				if (p !== owner) return;
				if (d.t === "head") head(d);
				else if (d.t === "chunk" && ctrl) ctrl.enqueue(new Uint8Array(d.data));
				else if (d.t === "end") { ctrl?.close(); ctrl = null; end(); }
				else if (d.t === "error") {
					if (ctrl) { ctrl.error(new Error(d.message)); ctrl = null; }
					else settle(text(d.status || 502, d.message || "The relay failed."));
					end();
				}
				if (wake) { const w = wake; wake = null; w(); }
			}

			function head(d) {
				if (d.status < 200 || d.status > 599) { owner.postMessage({ t: "cancel" }); settle(text(502, `The guest sent status ${d.status}.`)); end(); return; }
				const headers = new Headers();
				for (const [k, v] of d.headers) {
					const n = k.toLowerCase();
					if (DROP.has(n)) continue;
					try { headers.append(k, n === "location" ? relocate(v, prefix, port) : v); } catch { /* a value the browser refuses */ }
				}
				headers.set("cross-origin-embedder-policy", COEP);
				headers.set("cross-origin-resource-policy", "same-origin");
				let stream = null;
				if (!NULL_BODY.has(d.status) && req.method !== "HEAD") {
					stream = new ReadableStream({
						start(c) { ctrl = c; },
						// Resolves when the next message comes, so the stream does not pull again at once.
						pull() { owner.postMessage({ t: "more" }); return new Promise((r) => { wake = r; }); },
						cancel() { owner.postMessage({ t: "cancel" }); ctrl = null; end(); },
					});
					if (wantsShim(req, d.status, headers)) {
						stream = stream.pipeThrough(shimInjector(shimTag(vmId, port, headers)));
						headers.delete("content-length");
					}
				}
				let res;
				try { res = new Response(stream, { status: d.status, statusText: d.statusText, headers }); }
				catch { res = new Response(stream, { status: d.status, headers }); } // a reason phrase the browser refuses
				settle(res);
				if (!stream) { owner.postMessage({ t: "cancel" }); end(); }
			}
		});
	}

	/**
	 * The WebSocket shim goes into documents only: a navigation answered with
	 * HTML that is neither partial nor encoded (accept-encoding is identity,
	 * but a server may ignore it).
	 */
	function wantsShim(req, status, headers) {
		if (req.mode !== "navigate" || status < 200 || status > 299 || status === 206) return false;
		if (headers.has("content-encoding")) return false;
		return /^\s*text\/html\b/i.test(headers.get("content-type") ?? "");
	}

	/**
	 * The shim's tag, with the guest's CSP nonce if it has one (a nonce-only
	 * script-src blocks it otherwise): from the directive that governs scripts.
	 */
	function shimTag(vmId, port, headers) {
		const src = new URL(location.href);
		src.search = `?${SHIM_PARAM}=${vmId}/${port}`;
		// Each policy (comma-separated) on its own; within one, the first directive of a name counts.
		let nonce;
		for (const policy of (headers.get("content-security-policy") ?? "").split(",")) {
			const directives = new Map(policy.split(";").map((d) => {
				const [name = "", ...values] = d.trim().split(/\s+/);
				return [name.toLowerCase(), values.join(" ")];
			}).reverse());
			const scripts = directives.get("script-src-elem") ?? directives.get("script-src") ?? directives.get("default-src") ?? "";
			nonce ??= /'nonce-([A-Za-z0-9+/_=-]+)'/i.exec(scripts)?.[1];
		}
		return `<script src="${src.pathname}${src.search}"${nonce ? ` nonce="${nonce}"` : ""}></script>`;
	}

	/**
	 * Where the tag goes in a document's first bytes: right after the doctype
	 * (it then parses into <head>, and a doctype after it would mean quirks
	 * mode), else at the start, after a UTF-8 BOM. -1: wait for more bytes.
	 */
	function shimOffset(b, end) {
		const s = String.fromCharCode(...b.subarray(0, Math.min(b.length, SNIFF_BYTES)));
		const bom = s.startsWith("\xEF\xBB\xBF") ? 3 : 0;
		// A comment's body holds no "-->", so a run of comments matches one way
		// only and a long run without a doctype fails in linear time.
		const m = /^(?:\s|<!--(?:[^-]|-(?!->))*-->)*<!doctype[^>]*>/i.exec(s.slice(bom));
		if (m) return bom + m[0].length;
		if (end || b.length >= SNIFF_BYTES) return bom;
		// Still on a BOM, whitespace, a comment or a doctype not yet complete: wait.
		if (!bom && "\xEF\xBB\xBF".startsWith(s)) return -1;
		const rest = s.slice(bom).replace(/^(?:\s|<!--(?:[^-]|-(?!->))*-->)*/, "");
		const open = rest.startsWith("<!--") || (rest.length < 9 ? "<!doctype".startsWith(rest.toLowerCase()) || "<!--".startsWith(rest) : /^<!doctype/i.test(rest));
		return open ? -1 : bom;
	}

	/** A body transform that inserts `tag` once, at shimOffset(). */
	function shimInjector(tag) {
		const bytes = new TextEncoder().encode(tag);
		let head = new Uint8Array(0), done = false;
		const emit = (c, at) => {
			done = true;
			const out = new Uint8Array(head.length + bytes.length);
			out.set(head.subarray(0, at));
			out.set(bytes, at);
			out.set(head.subarray(at), at + bytes.length);
			head = null;
			c.enqueue(out);
		};
		return new TransformStream({
			transform(chunk, c) {
				if (done) { c.enqueue(chunk); return; }
				const all = new Uint8Array(head.length + chunk.length);
				all.set(head);
				all.set(chunk, head.length);
				head = all;
				const at = shimOffset(head, false);
				if (at >= 0) emit(c, at);
			},
			flush(c) { if (!done) emit(c, shimOffset(head, true)); },
		});
	}

	/**
	 * The WebSocket shim, run in a preview document (this worker serves its
	 * source, shimScript()). Not called here: it must not use anything outside
	 * itself. It replaces window.WebSocket with a class of the same API whose
	 * connections to the guest (ws://localhost:<port>, this origin's
	 * <scope><vmId>/<port>/…, or another same-origin URL: the document's own
	 * port) run through the page that owns the kernel: over the BroadcastChannel
	 * "kw-vm-<vmId>", where preview.ts opens them with websocketOver()
	 * (js/core/ws.ts) on the guest's loopback. Other URLs get the browser's own
	 * WebSocket.
	 *
	 * Messages (`id` is the socket's, random):
	 *   here -> page: ws-open {id, port, path, protocols}, ws-send {id, data},
	 *                 ws-ack {id} (a message was delivered: one more credit), ws-close {id, code, reason}
	 *   page -> here: ws-accept {id}, ws-opened {id, protocol}, ws-msg {id, data},
	 *                 ws-sent {id, n} (bytes written to the guest), ws-closed {id, code, reason, wasClean},
	 *                 ws-error {id, message} (the connection failed: error, then close 1006)
	 * Teardown by Web Locks: this document holds "kw-ws-<id>" while the socket
	 * is open, so the page learns when the document is gone; the page holds
	 * "kw-vm-<vmId>", so this document learns when the page is gone.
	 */
	function previewShim(vmId, docPort, scope) {
		"use strict";
		const Native = window.WebSocket;
		if (!vmId || !Native || !(docPort > 0) || typeof BroadcastChannel !== "function" || Native.__kwPreview) return;

		const PREVIEW_RE = new RegExp(`^${scope.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([A-Za-z0-9_-]{1,64})/(\\d{1,5})(/.*)?$`);
		/** The page must take the socket within this, else it fails (no page runs this kernel, or an old one). */
		const ACCEPT_MS = 5000;
		const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
		const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
		const enc = new TextEncoder();
		const chan = new BroadcastChannel(`kw-vm-${vmId}`);
		/** id -> socket */
		const sockets = new Map();
		const locks = navigator.locks;
		let watchingPage = false;

		chan.onmessage = (e) => {
			const d = e.data;
			const s = d && typeof d.id === "string" && sockets.get(d.id);
			if (s) s._fromPage(d);
		};
		const post = (m) => { try { chan.postMessage(m); } catch { /* a closed channel */ } };

		/** Once a socket is open: the page's lock is granted to us when the page is gone, which ends every socket. */
		function watchPage() {
			if (watchingPage || !locks) return;
			watchingPage = true;
			locks.request(`kw-vm-${vmId}`, () => {
				watchingPage = false;
				for (const s of [...sockets.values()]) s._end(1006, "", false, "the page that runs this kernel is gone");
			}).catch(() => { watchingPage = false; });
		}
		// The document goes away (navigation, closed tab, the back-forward cache): its sockets end.
		addEventListener("pagehide", () => {
			for (const s of [...sockets.values()]) { post({ t: "ws-close", id: s._id }); s._end(1001, "", false); }
		});

		/** The guest port and path a WebSocket URL reaches, or null: not the guest. */
		function target(u) {
			if (u.host === location.host) {
				const m = PREVIEW_RE.exec(u.pathname);
				if (!m) return { port: docPort, path: u.pathname + u.search }; // root-relative: this document's port
				return m[1] === vmId ? { port: Number(m[2]), path: (m[3] ?? "/") + u.search } : null;
			}
			if (LOCAL.has(u.hostname)) return { port: Number(u.port) || (u.protocol === "wss:" ? 443 : 80), path: u.pathname + u.search };
			return null;
		}

		const domError = (msg, name) => new DOMException(msg, name);
		const byteLength = (d) => typeof d === "string" ? enc.encode(d).length : d instanceof Blob ? d.size : d.byteLength;
		const newId = () => typeof crypto.randomUUID === "function" ? crypto.randomUUID()
			: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

		class WebSocket extends EventTarget {
			#url;
			#origin;
			#state = 0;
			#protocol = "";
			#binaryType = "blob";
			#buffered = 0;
			#timer = 0;
			#release = null;
			/** Sends wait behind a Blob being read, to keep their order. */
			#chain = null;

			constructor(url, protocols) {
				let u;
				try { u = new URL(String(url), document.baseURI); } catch { throw domError(`Failed to construct 'WebSocket': The URL '${url}' is invalid.`, "SyntaxError"); }
				if (u.protocol === "http:") u.protocol = "ws:";
				else if (u.protocol === "https:") u.protocol = "wss:";
				if (u.protocol !== "ws:" && u.protocol !== "wss:") throw domError(`Failed to construct 'WebSocket': The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${u.protocol}' is not allowed.`, "SyntaxError");
				if (u.hash) throw domError(`Failed to construct 'WebSocket': The URL contains a fragment identifier ('${u.hash}').`, "SyntaxError");
				const t = target(u);
				// Not the guest: the browser's own (instanceof still holds: Symbol.hasInstance below).
				if (!t) return protocols === undefined ? new Native(u.href) : new Native(u.href, protocols);
				const list = protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols].map(String);
				for (const p of list) if (!TOKEN.test(p)) throw domError(`Failed to construct 'WebSocket': The subprotocol '${p}' is invalid.`, "SyntaxError");
				if (new Set(list).size !== list.length) throw domError("Failed to construct 'WebSocket': The subprotocol is duplicated.", "SyntaxError");
				if (!(t.port >= 1 && t.port <= 65535)) throw domError(`Failed to construct 'WebSocket': Bad port in '${u.href}'.`, "SyntaxError");
				super();
				this.#url = u.href;
				this.#origin = u.origin;
				this._id = newId();
				sockets.set(this._id, this);
				const open = () => {
					if (this.#state !== 0) return;
					post({ t: "ws-open", id: this._id, port: t.port, path: t.path, protocols: list });
					this.#timer = setTimeout(() => this._end(1006, "", false, "no page took the connection (reload the page that runs this kernel)"), ACCEPT_MS);
				};
				// Held while the socket lives, so the page learns when this document is gone.
				if (locks) {
					// Closed before the lock came: nothing to hold.
					locks.request(`kw-ws-${this._id}`, () => this.#state !== 0 ? undefined : new Promise((r) => { this.#release = r; open(); })).catch(() => open());
				} else queueMicrotask(open);
			}

			static [Symbol.hasInstance](o) { return Function.prototype[Symbol.hasInstance].call(this, o) || o instanceof Native; }

			get url() { return this.#url; }
			get readyState() { return this.#state; }
			get protocol() { return this.#protocol; }
			get extensions() { return ""; }
			get bufferedAmount() { return this.#buffered; }
			get binaryType() { return this.#binaryType; }
			set binaryType(v) { if (v === "blob" || v === "arraybuffer") this.#binaryType = v; }

			send(data) {
				if (this.#state === 0) throw domError("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
				if (typeof data !== "string" && !(data instanceof Blob) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) data = String(data);
				this.#buffered += byteLength(data);
				if (this.#state !== 1) return; // closing or closed: counted, not sent
				const go = (d) => { if (this.#state === 1) post({ t: "ws-send", id: this._id, data: d }); };
				const copy = (d) => typeof d === "string" ? d
					: d instanceof ArrayBuffer ? d.slice(0) : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
				if (data instanceof Blob || this.#chain) {
					const prev = this.#chain ?? Promise.resolve();
					const mine = prev.then(async () => go(data instanceof Blob ? await data.arrayBuffer() : copy(data)));
					this.#chain = mine;
					mine.finally(() => { if (this.#chain === mine) this.#chain = null; });
				} else go(copy(data));
			}

			close(code, reason) {
				if (code !== undefined) {
					code = Number(code);
					if (code !== 1000 && !(code >= 3000 && code <= 4999)) throw domError(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, "InvalidAccessError");
				}
				reason = reason === undefined ? "" : String(reason);
				if (enc.encode(reason).length > 123) throw domError("Failed to execute 'close' on 'WebSocket': The close reason must not be greater than 123 UTF-8 bytes.", "SyntaxError");
				if (this.#state >= 2) return;
				if (this.#state === 0) {
					// Not open yet: the connection fails (error, then close 1006).
					post({ t: "ws-close", id: this._id });
					this._end(1006, "", false, "");
					return;
				}
				this.#state = 2;
				post({ t: "ws-close", id: this._id, code, reason });
			}

			/** A message from the page for this socket. */
			_fromPage(d) {
				switch (d.t) {
					case "ws-accept":
						clearTimeout(this.#timer);
						watchPage();
						break;
					case "ws-opened":
						if (this.#state !== 0) break;
						this.#state = 1;
						this.#protocol = typeof d.protocol === "string" ? d.protocol : "";
						this.dispatchEvent(new Event("open"));
						break;
					case "ws-msg": {
						if (this.#state !== 1) break;
						const data = typeof d.data === "string" ? d.data : this.#binaryType === "blob" ? new Blob([d.data]) : d.data;
						this.dispatchEvent(new MessageEvent("message", { data, origin: this.#origin }));
						post({ t: "ws-ack", id: this._id });
						break;
					}
					case "ws-sent":
						this.#buffered = Math.max(0, this.#buffered - (Number(d.n) || 0));
						break;
					case "ws-closed":
						this._end(Number(d.code) || 1006, typeof d.reason === "string" ? d.reason : "", !!d.wasClean);
						break;
					case "ws-error":
						this._end(1006, "", false, typeof d.message === "string" ? d.message : "the connection failed");
						break;
				}
			}

			/** Closed: an error event first if `error` is a string (a failed connection), then close. */
			_end(code, reason, wasClean, error) {
				if (this.#state === 3) return;
				clearTimeout(this.#timer);
				this.#state = 3;
				sockets.delete(this._id);
				this.#release?.();
				this.#release = null;
				if (typeof error === "string") {
					if (error) console.warn(`WebSocket connection to '${this.#url}' failed: ${error}`);
					this.dispatchEvent(new Event("error"));
				}
				this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
			}
		}

		for (const [i, name] of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].entries()) {
			Object.defineProperty(WebSocket, name, { value: i, enumerable: true });
			Object.defineProperty(WebSocket.prototype, name, { value: i, enumerable: true });
		}
		// onopen, onmessage, onerror, onclose: a listener added when first set, calling whatever is set now.
		for (const type of ["open", "message", "error", "close"]) {
			const handlers = new WeakMap();
			Object.defineProperty(WebSocket.prototype, `on${type}`, {
				configurable: true,
				enumerable: true,
				get() { return handlers.get(this) ?? null; },
				set(f) {
					if (!handlers.has(this)) this.addEventListener(type, (e) => { const h = handlers.get(this); if (typeof h === "function") h.call(this, e); });
					handlers.set(this, typeof f === "function" ? f : null);
				},
			});
		}
		Object.defineProperty(WebSocket, "__kwPreview", { value: true });
		Object.defineProperty(window, "WebSocket", { value: WebSocket, writable: true, configurable: true, enumerable: false });
	}
})();
