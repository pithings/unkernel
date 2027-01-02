// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
// The guest preview (js/web/preview.ts, preview-sw.js) without a browser:
// the service worker runs here against stand-ins for its globals, its
// window client is servePreview() on a stand-in navigator.serviceWorker,
// the WebSocket shim it serves runs against a stand-in document, and the
// "guest" is a Node HTTP and WebSocket server reached over TCP
// (fetchOver(), websocketOver()).
//
//   node --test test/preview.test.ts
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import { fetchOver, type ByteDuplex } from "../js/core/http.ts";
import { previewEscape, servePreview, type GuestPreview, type PreviewGuest } from "../js/web/preview.ts";
import { acceptWebSocket } from "./ws-server.ts";

const SW_SOURCE = readFileSync(new URL("../js/web/preview-sw.js", import.meta.url), "utf8");
const ORIGIN = "https://page.test";
const realNavigator = globalThis.navigator;
/** Every BroadcastChannel opened (the shims' are never closed by them: a document just goes away), closed at the end. */
const channels: BroadcastChannel[] = [];
globalThis.BroadcastChannel = class extends BroadcastChannel {
	constructor(name: string) {
		super(name);
		channels.push(this);
	}
};

let server: Server;
let gport = 0;
/** The guest server's last request. */
let lastReq: IncomingMessage | null = null;
/** The HTML that /doc answers, each part written on its own after a pause. */
let docParts: Array<string | Buffer> = [];

before(async () => {
	server = createServer((req, res) => {
		lastReq = req;
		const url = new URL(req.url ?? "/", "http://x");
		if (url.pathname.endsWith("/page.html")) {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "style-src 'nonce-style1'; script-src 'self' 'nonce-abc123'" });
			res.end("<!DOCTYPE html>\n<title>t</title>hi");
		} else if (url.pathname.endsWith("/redirect")) {
			res.writeHead(302, { location: String(url.searchParams.get("to")) });
			res.end();
		} else if (url.pathname === "/doc") {
			res.writeHead(200, { "content-type": "text/html" });
			void (async () => {
				for (const part of docParts) {
					res.write(part);
					await new Promise((r) => setTimeout(r, 20));
				}
				res.end();
			})();
		} else if (url.pathname === "/big") {
			const n = Number(url.searchParams.get("n"));
			res.writeHead(200, { "content-type": "application/octet-stream" });
			const block = Buffer.alloc(65536);
			let sent = 0;
			const more = () => {
				while (sent < n) {
					const len = Math.min(block.length, n - sent);
					for (let i = 0; i < len; i++) block[i] = (sent + i) & 255;
					sent += len;
					if (!res.write(block.subarray(0, len))) { res.once("drain", more); return; }
				}
				res.end();
			};
			more();
		} else {
			res.writeHead(200, { "content-type": "text/plain", "set-cookie": "a=b", "cross-origin-opener-policy": "unsafe-none", "x-guest": "1" });
			res.end(`${req.method} ${req.url}`);
		}
	});
	server.on("upgrade", (req, socket, head) => {
		lastReq = req;
		const ws = acceptWebSocket(req, socket as Duplex, head, (msg) => ws.send(msg), () => {});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	gport = (server.address() as AddressInfo).port;
});
after(() => {
	server.closeAllConnections();
	server.close();
	for (const c of channels) c.close();
	Object.defineProperty(globalThis, "navigator", { value: realNavigator, configurable: true, writable: true });
});

/** The guest's loopback: TCP to this process's server. */
const connect = (port: number): Promise<ByteDuplex> => new Promise((resolve, reject) => {
	const s = tcpConnect(port, "127.0.0.1", () => resolve(Duplex.toWeb(s) as unknown as ByteDuplex));
	s.once("error", reject);
});
const guest = (exited?: Promise<unknown>): PreviewGuest => ({ fetch: (u, i) => fetchOver((p) => connect(p), u, i), connect: (p) => connect(p), exited });

interface FetchOptions { mode?: string; destination?: string; clientId?: string; method?: string; headers?: Record<string, string>; body?: string; referrer?: string }

/**
 * The page at ORIGIN/ and its service worker at ORIGIN/preview-sw.js with
 * the given scope. fetch(url) dispatches a fetch event and resolves with the
 * worker's answer, or null where it left the request to the network;
 * worker(scope, script) starts another one.
 */
function harness(scope = "/vm/") {
	const registered: Array<[string, string]> = [];
	let updates = 0;
	const container = new EventTarget() as EventTarget & Record<string, unknown>;
	container.startMessages = () => {};
	// An active worker of the registered script.
	let registration: object | undefined;
	container.register = async (url: URL, opts: RegistrationOptions) => (registered.push([String(url), String(opts.scope)]), registration = {
		active: { state: "activated", scriptURL: String(url), addEventListener() {}, removeEventListener() {} },
		installing: null, waiting: null, scope: String(opts.scope), update: async () => { updates++; },
	});
	container.getRegistration = async () => registration;
	Object.defineProperty(globalThis, "navigator", { value: { serviceWorker: container, locks: realNavigator.locks }, configurable: true, writable: true });
	(globalThis as { location?: unknown }).location = new URL(`${ORIGIN}/`);

	const clients = new Map<string, { url: string }>();
	const page = {
		url: `${ORIGIN}/`,
		postMessage: (data: unknown, ports: MessagePort[]) => queueMicrotask(() => container.dispatchEvent(new MessageEvent("message", { data, ports }))),
	};
	const network: string[] = [];
	const netFetch = async (req: { url: string }) => { network.push(req.url); return new Response("from the network"); };
	const worker = (workerScope: string, script = "/preview-sw.js") => {
		const handlers = new Map<string, (e: unknown) => void>();
		const self = {
			registration: { scope: `${ORIGIN}${workerScope}` },
			clients: {
				matchAll: async () => [page],
				get: async (id: string) => clients.get(id),
				claim: async () => {},
			},
			skipWaiting: () => {},
			addEventListener: (type: string, fn: (e: unknown) => void) => handlers.set(type, fn),
		};
		new Function("self", "location", "fetch", SW_SOURCE)(self, new URL(script, ORIGIN), netFetch);

		return async function fetch(url: string, o: FetchOptions = {}): Promise<Response | null> {
			let answer: Promise<Response> | null = null;
			const body = o.body === undefined ? null : new TextEncoder().encode(o.body).buffer;
			const request = {
				url: new URL(url, ORIGIN).href, method: o.method ?? "GET", mode: o.mode ?? "cors", destination: o.destination ?? "", referrer: o.referrer ?? "",
				headers: new Headers(o.headers), arrayBuffer: async () => body ?? new ArrayBuffer(0),
			};
			handlers.get("fetch")!({ request, clientId: o.clientId ?? "", respondWith: (p: Promise<Response>) => { answer = Promise.resolve(p); }, waitUntil: () => {} });
			return answer;
		};
	};
	return { fetch: worker(scope), worker, clients, network, registered, updates: () => updates };
}

/** A preview of this process's server, ended after the test. */
function serve(t: { after(fn: () => void): void }, scope?: string, exited?: Promise<unknown>) {
	const h = harness(scope);
	const preview = servePreview(guest(exited), { serviceWorker: "/preview-sw.js", ...(scope ? { scope } : {}) });
	t.after(() => preview.close());
	return { ...h, preview };
}

test("relays a request to the guest port and back", async (t) => {
	const { fetch, preview } = serve(t);
	await preview.ready();
	assert.match(preview.id, /^[0-9a-f]{12}$/);
	assert.equal(preview.scope, "/vm/");
	assert.equal(preview.url(gport, "/a?b=1"), `/vm/${preview.id}/${gport}/a?b=1`);
	const res = (await fetch(preview.url(gport, "/a?b=1"), { method: "POST", body: "x", headers: { origin: ORIGIN, "accept-encoding": "gzip" } }))!;
	assert.equal(lastReq!.headers.origin, `http://localhost:${gport}`, "the guest's own origin, not the page's");
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "POST /a?b=1");
	assert.equal(lastReq!.headers["accept-encoding"], "identity");
	assert.equal(lastReq!.headers.host, `localhost:${gport}`);
	assert.equal(res.headers.get("x-guest"), "1");
	assert.equal(res.headers.get("set-cookie"), null);
	assert.equal(res.headers.get("cross-origin-opener-policy"), null);
	assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp");
	assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
});

test("streams a large body intact", async (t) => {
	const { fetch, preview } = serve(t);
	const n = 3 * 1024 * 1024 + 17;
	const res = (await fetch(preview.url(gport, `/big?n=${n}`)))!;
	const body = new Uint8Array(await res.arrayBuffer());
	assert.equal(body.length, n);
	for (let i = 0; i < n; i += 4093) assert.equal(body[i], i & 255);
});

test("puts the WebSocket shim into documents only, with the guest's CSP nonce", async (t) => {
	const { fetch, preview } = serve(t);
	const nav = (await fetch(preview.url(gport, "/page.html"), { mode: "navigate", destination: "iframe" }))!;
	assert.equal(nav.headers.get("content-length"), null);
	assert.equal(await nav.text(), `<!DOCTYPE html><script src="/preview-sw.js?unkernel-ws=${preview.id}/${gport}" nonce="abc123"></script>\n<title>t</title>hi`);
	const data = (await fetch(preview.url(gport, "/page.html")))!;
	assert.equal(await data.text(), "<!DOCTYPE html>\n<title>t</title>hi");
});

test("puts the shim after a doctype past whitespace, comments and a BOM, also across chunks", async (t) => {
	const { fetch, preview } = serve(t);
	const tag = `<script src="/preview-sw.js?unkernel-ws=${preview.id}/${gport}"></script>`;
	const shimmed = async (...parts: Array<string | Buffer>) => {
		docParts = parts;
		const res = (await fetch(preview.url(gport, "/doc"), { mode: "navigate", destination: "iframe" }))!;
		return Buffer.from(await res.arrayBuffer()).toString(); // keeps the BOM, which text() drops
	};
	const bom = "\uFEFF";
	assert.equal(await shimmed("<!doctype html><p>x"), `<!doctype html>${tag}<p>x`);
	assert.equal(await shimmed(" \n<!-- a -- b --><!---->\n<!DOCTYPE html>x"), ` \n<!-- a -- b --><!---->\n<!DOCTYPE html>${tag}x`);
	assert.equal(await shimmed(`${bom}<!doctype html>x`), `${bom}<!doctype html>${tag}x`);
	assert.equal(await shimmed(`${bom}<p>x`), `${bom}${tag}<p>x`);
	assert.equal(await shimmed("<html><p>x"), `${tag}<html><p>x`);
	assert.equal(await shimmed("<!DOC", "TYPE html>x"), `<!DOCTYPE html>${tag}x`);
	assert.equal(await shimmed("<!-- a", " -->", "<!doctype html>x"), `<!-- a --><!doctype html>${tag}x`);
	assert.equal(await shimmed("<!-- never closed"), `${tag}<!-- never closed`);
	assert.equal(await shimmed("<!-", "- a --><!doctype html>x"), `<!-- a --><!doctype html>${tag}x`);
	assert.equal(await shimmed("<!doctype html", ">x"), `<!doctype html>${tag}x`);
	assert.equal(await shimmed(Buffer.from([0xef]), Buffer.from([0xbb, 0xbf]), "<!doctype html>x"), `${bom}<!doctype html>${tag}x`);
	// Only the first 1 KiB is sniffed.
	const pad = " ".repeat(1024);
	assert.equal(await shimmed(`${pad}<!doctype html>x`), `${tag}${pad}<!doctype html>x`);
	// 1 KiB of comments without a doctype must fail in linear time, or the worker stalls (#353).
	const comments = "<!--" + "--><!--".repeat(146);
	assert.equal(await shimmed(comments), `${tag}${comments}`);
});

test("serves the shim, and refuses a malformed one", async (t) => {
	const { fetch } = serve(t);
	const res = (await fetch("/preview-sw.js?unkernel-ws=abc/8000"))!;
	assert.match(res.headers.get("content-type")!, /^text\/javascript/);
	assert.match(await res.text(), /^\(function previewShim\(vmId, docPort, scope\) \{[\s\S]*\}\)\("abc", 8000, "\/vm\/"\);\n$/);
	assert.equal((await fetch("/preview-sw.js?unkernel-ws=../8000"))!.status, 400);
	assert.equal((await fetch("/preview-sw.js?unkernel-ws=abc/70000"))!.status, 400);
});

test("keeps redirects under the prefix, and adds the slash after the port", async (t) => {
	const { fetch, preview } = serve(t);
	const prefix = `/vm/${preview.id}/${gport}`;
	for (const [to, want] of [["/x?y", `${prefix}/x?y`], [`http://localhost:${gport}/z`, `${prefix}/z`], ["rel", "rel"], ["https://elsewhere.test/", "https://elsewhere.test/"]]) {
		const res = (await fetch(`${prefix}/redirect?to=${encodeURIComponent(to!)}`))!;
		assert.equal(res.status, 302);
		assert.equal(res.headers.get("location"), want, to);
	}
	const slash = (await fetch(`${prefix}?q`))!;
	assert.equal(slash.status, 308);
	assert.equal(slash.headers.get("location"), `${ORIGIN}${prefix}/?q`);
});

test("relays a preview document's root-relative requests to its port, and leaves others to the network", async (t) => {
	const { fetch, preview, clients, network } = serve(t);
	clients.set("doc", { url: `${ORIGIN}${preview.url(gport, "/page.html")}` });
	clients.set("page", { url: `${ORIGIN}/` });
	assert.equal(await (await fetch("/style.css?v=2", { clientId: "doc" }))!.text(), "GET /style.css?v=2");
	assert.equal(await (await fetch("/app.js", { clientId: "page" }))!.text(), "from the network");
	assert.deepEqual(network, [`${ORIGIN}/app.js`]);
	assert.equal(await fetch("/other", { mode: "navigate" }), null, "a navigation outside the scope: the network");
	assert.equal(await fetch("https://elsewhere.test/x", { clientId: "doc" }), null);
});

test("serves a scope given as a base path, checked as the browser registers it", async (t) => {
	const { fetch, preview, registered } = serve(t, "/app/vm/");
	assert.equal(preview.scope, "/app/vm/");
	assert.deepEqual(registered, [[`${ORIGIN}/preview-sw.js`, `${ORIGIN}/app/vm/`]]);
	const fragment = servePreview(guest(), { serviceWorker: "/preview-sw.js#v1", scope: "x/" });
	t.after(() => fragment.close());
	assert.equal(fragment.scope, "/x/", "relative to the page");
	await fragment.ready(); // the worker's scriptURL has no fragment
	assert.throws(() => servePreview(guest(), { serviceWorker: "/preview-sw.js", scope: "/app/../" }), /must not contain this page/);
	assert.throws(() => servePreview(guest(), { serviceWorker: "/preview-sw.js", scope: "//elsewhere.test/vm/" }), /a path of this page's origin/);
	assert.equal(await (await fetch(preview.url(gport, "/q")))!.text(), "GET /q");
});

test("close() ends a response that is streaming", async (t) => {
	const { fetch, preview } = serve(t);
	const res = (await fetch(preview.url(gport, `/big?n=${64 * 1024 * 1024}`)))!;
	const reader = res.body!.getReader();
	await reader.read();
	preview.close();
	await assert.rejects(async () => { for (;;) if ((await reader.read()).done) break; }, /The preview was closed/);
});

test("answers 503 once the kernel exited, and nothing after close()", async (t) => {
	let exit!: () => void;
	const { fetch, preview } = serve(t, undefined, new Promise<void>((r) => { exit = r; }));
	exit();
	await new Promise((r) => setTimeout(r, 0));
	const res = (await fetch(preview.url(gport, "/")))!;
	assert.equal(res.status, 503);
	preview.close();
	const t0 = performance.now();
	const gone = (await fetch(preview.url(gport, "/")))!;
	assert.equal(gone.status, 502, "no page accepted");
	assert.ok(performance.now() - t0 >= 4900);
});

/** Run the worker's shim for a preview document (at `path`, default the port's /page.html) and return its WebSocket class. */
async function shim(fetch: (u: string) => Promise<Response | null>, preview: GuestPreview, port: number, path = preview.url(port, "/page.html")) {
	class Native { url: string; constructor(url: string) { this.url = url; } }
	const win: Record<string, unknown> = { WebSocket: Native };
	const src = await (await fetch(`/preview-sw.js?unkernel-ws=${preview.id}/${port}`))!.text();
	const doc = { baseURI: `${ORIGIN}${path}` };
	new Function("window", "document", "location", "addEventListener", src)(win, doc, new URL(doc.baseURI), () => {});
	return { WS: win.WebSocket as typeof WebSocket, Native };
}

const event = (ws: EventTarget, type: string) => new Promise<Event>((r) => ws.addEventListener(type, r, { once: true }));

test("the shim's WebSocket reaches the guest through the page", async (t) => {
	const { fetch, preview } = serve(t);
	const { WS, Native } = await shim(fetch, preview, gport);
	for (const url of [`ws://localhost:${gport}/echo`, "/echo", `${preview.url(gport, "/echo")}`]) {
		const ws = new WS(url);
		ws.binaryType = "arraybuffer";
		await event(ws, "open");
		assert.equal(lastReq!.url, "/echo", url);
		assert.equal(lastReq!.headers.origin, `http://localhost:${gport}`);
		ws.send("hi");
		const msg = await event(ws, "message") as MessageEvent;
		assert.equal(new TextDecoder().decode(msg.data as ArrayBuffer), "hi");
		ws.close(1000);
		const c = await event(ws, "close") as CloseEvent;
		assert.equal(c.code, 1000);
		assert.equal(c.wasClean, true);
	}
	const other = new WS("wss://elsewhere.test/");
	assert.ok(other instanceof Native, "other hosts get the browser's own WebSocket");
	assert.ok(other instanceof WS);
});

test("the shim's sockets fail without a server, and end when the preview closes", async (t) => {
	const { fetch, preview } = serve(t);
	const { WS } = await shim(fetch, preview, gport);
	const refused = new WS("ws://localhost:1/");
	const order: string[] = [];
	refused.onerror = () => order.push("error");
	const c1 = await event(refused, "close") as CloseEvent;
	assert.deepEqual(order, ["error"]);
	assert.equal(c1.code, 1006);
	const ws = new WS("/echo");
	await event(ws, "open");
	preview.close();
	const c2 = await event(ws, "close") as CloseEvent;
	assert.equal(c2.code, 1006);
	assert.equal(c2.wasClean, false);
});

test("looks for a new service worker when the tab is shown an hour after the last look, until close()", async (t) => {
	const g = globalThis as Record<string, unknown>;
	const saved = g.document;
	const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
	g.document = doc;
	t.after(() => { g.document = saved; });
	t.mock.timers.enable({ apis: ["Date"] });
	const { preview, updates } = serve(t);
	await preview.ready();
	const shown = async () => {
		doc.dispatchEvent(new Event("visibilitychange"));
		await new Promise((r) => setImmediate(r));
	};
	const atLoad = updates();
	await shown();
	assert.equal(updates(), atLoad, "not within the hour");
	t.mock.timers.tick(3600_000);
	doc.visibilityState = "hidden";
	await shown();
	assert.equal(updates(), atLoad, "not when hidden");
	doc.visibilityState = "visible";
	await shown();
	assert.equal(updates(), atLoad + 1);
	await shown();
	assert.equal(updates(), atLoad + 1, "an hour from this look");
	preview.close();
	t.mock.timers.tick(3600_000);
	await shown();
	assert.equal(updates(), atLoad + 1, "not after close()");
});

test("previewEscape() finds the way back under the prefix", () => {
	const g = globalThis as Record<string, unknown>;
	const saved = { location: g.location, document: g.document, window: g.window };
	try {
		g.location = new URL(`${ORIGIN}/about?x#y`);
		g.window = { frameElement: null };
		g.document = { referrer: `${ORIGIN}/vm/abc123/8000/index.html` };
		assert.equal(previewEscape("/vm/"), "/vm/abc123/8000/about?x#y");
		assert.equal(previewEscape("/vm"), "/vm/abc123/8000/about?x#y");
		assert.throws(() => previewEscape("vm/"), /an absolute path/);
		assert.throws(() => previewEscape("//elsewhere.test/vm/"), /an absolute path/);
		g.document = { referrer: `${ORIGIN}/my%20app/vm/abc123/8000/index.html` };
		assert.equal(previewEscape("/my app/vm/"), "/my%20app/vm/abc123/8000/about?x#y", "normalized as registered");
		g.document = { referrer: `${ORIGIN}/vm/abc123/8000/index.html` };
		g.window = { frameElement: { dataset: { kwPreview: "/app/vm/def/3000/" } } };
		assert.equal(previewEscape("/app/vm/"), "/app/vm/def/3000/about?x#y");
		g.document = { referrer: `${ORIGIN}/elsewhere` };
		g.window = { frameElement: null };
		assert.equal(previewEscape("/vm/"), null);
		g.location = new URL(`${ORIGIN}/vm/abc123/8000/`);
		assert.equal(previewEscape("/vm/"), null);
	} finally {
		Object.assign(g, saved);
	}
});
