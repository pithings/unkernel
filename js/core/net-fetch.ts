// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// NetStack backend wrapper that answers plain-HTTP connections to chosen
// host names with the host's fetch() instead of the inner backend: a
// minimal HTTP/1.1 server per connection (GET and HEAD, keep-alive with
// pipelining, answered strictly in order). Everything else goes to the
// inner backend.
//
//   fetchRoutes(inner, { "example.org": "https://cors.example/base" })
//
// A routed name resolves to a reserved address of 198.51.100.0/24
// (TEST-NET-2: outside Wisp's 198.18.0.0/15 and the guest's 10.0.2.0/24,
// and passed through by NetStack.backendHost()). A connection to it on port
// 80 is served here; on another port it goes to the inner backend by name
// (https to the real host), or is refused without one. UDP to it is refused.
// UDP to anything else goes to the inner backend's udp(), if it has one.
//
// A string route rewrites the URL's prefix (http://HOST/path?q becomes
// BASE/path?q) and forwards only the headers in FORWARD_HEADERS; a
// function route gets a Request with the guest's headers.
//
// The server itself is httpServe(), which tlsIntercept() (net-tls.ts) also
// runs on its decrypted connections, with request bodies and every method.

import type { NetBackend, NetConnection, NetConnectionEvents, NetDatagramEvents, NetDatagramSocket } from "./net.ts";

/** A base URL (prefix rewrite) or a handler. */
export type FetchRoute = string | ((req: Request) => Response | Promise<Response>);

export interface FetchRoutesOptions {
	log?: (msg: string) => void;
}

/** close() aborts every served request and closes the inner backend. */
export interface FetchRoutesBackend extends NetBackend {
	close(): void;
}

/** Request headers a string route forwards (in a browser the target's CORS must allow them). */
const FORWARD_HEADERS = ["range", "if-range", "if-modified-since", "if-none-match"];
/** Response headers copied into the answer (besides the length and framing). */
const COPY_HEADERS = ["Content-Range", "ETag", "Last-Modified", "Accept-Ranges", "Content-Type"];
/** Guest headers not passed to a function route. */
export const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "proxy-connection", "te", "trailer", "expect"]);
/** Response headers never copied with `copyHeaders: "all"`: framing and hop-by-hop ones, set here. */
const RESPONSE_SKIP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "trailer", "upgrade", "proxy-connection", "te", "set-cookie"]);

const ROUTE_BASE = (198 << 24 | 51 << 16 | 100 << 8) >>> 0;
const MAX_ROUTES = 254;
const MAX_HEAD = 16 * 1024;
/** Requests parsed ahead of the one being answered; past this (or `maxBody` bytes of their bodies) the rest waits unparsed and counts in `buffered`. */
const MAX_PIPELINE = 16;
const REASONS: Record<number, string> = {
	200: "OK", 204: "No Content", 206: "Partial Content", 301: "Moved Permanently", 302: "Found", 304: "Not Modified",
	400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Content Too Large", 416: "Range Not Satisfiable",
	417: "Expectation Failed", 421: "Misdirected Request",
	431: "Request Header Fields Too Large", 500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable",
};

const enc = new TextEncoder();
const latin1 = new TextDecoder("latin1");
const ipStr = (ip: number) => `${ip >>> 24}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;
const normName = (s: string) => s.toLowerCase().replace(/\.$/, "");
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** One request as httpServe() parsed it. */
export interface HttpServeRequest {
	method: string;
	/** The origin-form target (path and query); an absolute-form one is reduced to it. */
	path: string;
	/** An absolute-form target's authority (`host[:port]`, as written), which takes the place of Host. */
	authority?: string;
	/** The guest's headers, names in lower case, in order (hop-by-hop ones included). */
	headers: [string, string][];
	/** The request body, read in full (only with `maxBody`). */
	body?: Uint8Array<ArrayBuffer>;
	/** Close the connection after this answer. */
	close: boolean;
	/** HTTP/1.0: no chunked answer (the body then ends with the connection). */
	http10: boolean;
	/** Answer this status without asking (a bad request), with this text. */
	status?: number;
	reason?: string;
}

export interface HttpServeOptions {
	/** The answer to one request. A rejection is answered with `failStatus`. */
	answer(req: HttpServeRequest, signal: AbortSignal): Promise<Response>;
	/**
	 * Request bodies (Content-Length or chunked) up to this many bytes, any
	 * method but CONNECT; larger is 413. 0: GET and HEAD only, without a
	 * body (405, 400), as fetchRoutes() serves.
	 */
	maxBody: number;
	/** Response headers copied besides the framing: these, or "all" (but the hop-by-hop ones; Set-Cookie each on its own line). */
	copyHeaders: readonly string[] | "all";
	/** The status for a rejected answer(); default 503. */
	failStatus?: number;
	/** The URL prefix of log lines (`http://host`). */
	url: string;
	log?: (msg: string) => void;
	/** Called once when the connection is done. */
	onDone?: () => void;
}

/** httpServe()'s connection, and abort(): end it with an error. */
export interface HttpServeConnection extends NetConnection {
	abort(err: Error): void;
}

function parseHead(head: string, anyMethod: boolean): HttpServeRequest {
	const lines = head.split("\r\n");
	const [method = "", target = "", version = "", ...rest] = lines[0]!.split(" ");
	const http10 = version === "HTTP/1.0";
	const bad = (status: number, reason?: string): HttpServeRequest => ({ method, path: "/", headers: [], close: true, http10, status, reason });
	if (rest.length || !/^HTTP\/1\.[01]$/.test(version) || !TOKEN.test(method)) return bad(400);
	const headers: [string, string][] = [];
	for (const l of lines.slice(1)) {
		const i = l.indexOf(":");
		if (i <= 0 || !TOKEN.test(l.slice(0, i))) return bad(400);
		headers.push([l.slice(0, i).toLowerCase(), l.slice(i + 1).trim()]);
	}
	const get = (n: string) => headers.find(([k]) => k === n)?.[1];
	const conn = get("connection") ?? "";
	const close = http10 ? !/keep-alive/i.test(conn) : /\bclose\b/i.test(conn);
	if (!anyMethod && method !== "GET" && method !== "HEAD") return bad(405);
	if (method === "CONNECT") return bad(405, "CONNECT is not served here (this is not a proxy)\n");
	// Absolute form (a proxy request): keep the path.
	const absolute = /^https?:\/\//i.test(target);
	const path = absolute ? target.replace(/^https?:\/\/[^/]*/i, "") || "/" : target;
	if (!path.startsWith("/")) return bad(400);
	const authority = absolute ? /^https?:\/\/([^/?#]*)/i.exec(target)![1] : undefined;
	return { method, path, headers, close, http10, ...(authority !== undefined && { authority }) };
}

/**
 * A minimal HTTP/1.1 server on one connection: requests parsed as they
 * come (keep-alive, pipelining), answered strictly in order by `answer`,
 * each response streamed with the connection's flow control (pause()).
 * The connection reports onConnect itself (in a microtask).
 */
export function httpServe(ev: NetConnectionEvents, opts: HttpServeOptions): HttpServeConnection {
	const { log, maxBody } = opts;
	const failStatus = opts.failStatus ?? 503;
	let buf: Uint8Array = new Uint8Array(0);                      // unparsed request bytes
	const queue: HttpServeRequest[] = [];
	let queuedBody = 0;                                           // body bytes of the requests in `queue`
	// A request whose body is being read.
	let body: { req: HttpServeRequest; parts: Uint8Array[]; size: number; left: number; state: "data" | "chunk" | "crlf" | "size" | "trailers" } | null = null;
	let guestEnded = false, closing = false, dead = false, running = false, scheduled = false;
	let paused = false, wake: (() => void) | null = null;
	let ctl: AbortController | null = null;

	const emit = (b: Uint8Array | string) => { if (!dead) ev.onData(typeof b === "string" ? enc.encode(b) : b); };
	const kill = () => {
		dead = true;
		ctl?.abort();
		wake?.();
		opts.onDone?.();
	};
	const finish = (err: Error | null) => {
		if (dead) return;
		kill();
		if (!err) ev.onEnd();
		ev.onClose(err);
	};
	queueMicrotask(() => { if (!dead) ev.onConnect(); });

	const indexOf = (seqs: number[], from = 0): number => {
		outer: for (let i = from; i + seqs.length <= buf.length; i++) {
			for (let j = 0; j < seqs.length; j++) if (buf[i + j] !== seqs[j]) continue outer;
			return i;
		}
		return -1;
	};
	const CRLF = [13, 10], CRLF2 = [13, 10, 13, 10];
	const refuse = (status: number, reason?: string, cur = body?.req) => {
		const req: HttpServeRequest = cur ?? { method: "GET", path: "/", headers: [], close: true, http10: false };
		queue.push({ ...req, close: true, status, reason });
		closing = true;
		body = null;
	};

	/** Start the body of `req`, or queue it without one. */
	function begin(req: HttpServeRequest): void {
		const get = (n: string) => req.headers.filter(([k]) => k === n).map(([, v]) => v);
		const te = get("transfer-encoding"), cl = get("content-length");
		const expect = get("expect");
		if (!maxBody) {
			if (te.length || Number(cl[0] ?? 0) > 0) return refuse(400, undefined, req);
			queue.push(req);
			if (req.close) closing = true;
			return;
		}
		if (te.length && cl.length) return refuse(400, "both Transfer-Encoding and Content-Length\n", req);
		if (expect.length && !(expect.length === 1 && /^100-continue$/i.test(expect[0]!))) return refuse(417, undefined, req);
		let left = 0, chunked = false;
		if (te.length) {
			if (te.join(",").trim().toLowerCase() !== "chunked") return refuse(501, "only Transfer-Encoding: chunked is understood\n", req);
			chunked = true;
		} else if (cl.length) {
			const v = new Set(cl.flatMap((x) => x.split(",")).map((x) => x.trim()));
			const n = v.size === 1 ? [...v][0]! : "";
			if (!/^\d{1,15}$/.test(n)) return refuse(400, "bad Content-Length\n", req);
			left = Number(n);
			if (left > maxBody) return refuse(413, undefined, req);
		}
		if (!chunked && !left) {
			queue.push(req);
			if (req.close) closing = true;
			return;
		}
		body = { req, parts: [], size: 0, left, state: chunked ? "size" : "data" };
		// 100 Continue only when nothing is being answered (it would land inside that answer).
		if (expect.length && !running && !queue.length) emit("HTTP/1.1 100 Continue\r\n\r\n");
	}

	/** Read body bytes; false when more are needed (or the request was refused). */
	function readBody(): boolean {
		const b = body!;
		for (let done = false; !done;) {
			switch (b.state) {
			case "data":
			case "chunk": {
				const n = Math.min(b.left, buf.length);
				if (n) {
					b.parts.push(buf.slice(0, n));
					b.size += n;
					b.left -= n;
					buf = buf.subarray(n);
				}
				if (b.left) return false;
				if (b.state === "data") done = true;
				else b.state = "crlf";
				break;
			}
			case "crlf":                                          // after a chunk's data
				if (buf.length < 2) return false;
				if (buf[0] !== 13 || buf[1] !== 10) { refuse(400, "bad chunk\n"); return false; }
				buf = buf.subarray(2);
				b.state = "size";
				break;
			case "size": {
				const i = indexOf(CRLF);
				if (i < 0) { if (buf.length > 1024) refuse(400, "bad chunk size\n"); return false; }
				const m = /^([0-9a-fA-F]{1,8})(?:[ \t]*;.*)?$/.exec(latin1.decode(buf.subarray(0, i)));
				if (!m) { refuse(400, "bad chunk size\n"); return false; }
				buf = buf.subarray(i + 2);
				const n = parseInt(m[1]!, 16);
				if (!n) { b.state = "trailers"; break; }
				if (b.size + n > maxBody) { refuse(413); return false; }
				b.left = n;
				b.state = "chunk";
				break;
			}
			case "trailers": {                                    // trailer fields up to an empty line (dropped)
				const i = indexOf(CRLF);
				if (i < 0) { if (buf.length > MAX_HEAD) refuse(431); return false; }
				buf = buf.subarray(i + 2);
				if (i === 0) done = true;
				break;
			}
			}
		}
		const req = b.req;
		req.body = new Uint8Array(b.size);
		let o = 0;
		for (const p of b.parts) { req.body.set(p, o); o += p.length; }
		body = null;
		queue.push(req);
		queuedBody += req.body.length;
		if (req.close) closing = true;
		return true;
	}

	function parse(): void {
		while (!closing) {
			if (body) {
				if (!readBody()) break;
				continue;
			}
			// Enough parsed ahead: the rest stays in `buf` (and in `buffered`, which closes the guest's window).
			if (queue.length >= MAX_PIPELINE || (maxBody && queuedBody >= maxBody)) break;
			let s = 0;
			while (s + 1 < buf.length && buf[s] === 13 && buf[s + 1] === 10) s += 2;
			if (s) buf = buf.subarray(s);
			const i = indexOf(CRLF2);
			if (i < 0) {
				if (buf.length > MAX_HEAD) refuse(431);
				break;
			}
			const req = parseHead(latin1.decode(buf.subarray(0, i)), maxBody > 0);
			buf = buf.subarray(i + 4);
			if (req.status) {
				queue.push(req);
				closing = true;
				break;
			}
			begin(req);
		}
		if (closing) buf = new Uint8Array(0);
	}

	function schedule(): void {
		if (scheduled || running) return;
		scheduled = true;
		queueMicrotask(() => { scheduled = false; void run(); });
	}

	async function run(): Promise<void> {
		if (running || dead) return;
		running = true;
		try {
			while (!dead && queue.length) {
				const req = queue.shift()!;
				queuedBody -= req.body?.length ?? 0;
				// Room in the queue again: parse what waited, and tell the stack the window can open.
				if (buf.length && !closing) {
					const had = buf.length;
					parse();
					if (buf.length < had) ev.onDrain();
				}
				await answer(req);
			}
		} finally {
			running = false;
		}
		if (!dead && !queue.length && !body && (closing || guestEnded)) finish(null);
	}

	function simple(req: HttpServeRequest, status: number, text = `${status} ${REASONS[status] ?? ""}\n`): void {
		const b = enc.encode(text);
		emit(`HTTP/1.1 ${status} ${REASONS[status] ?? ""}\r\nContent-Type: text/plain\r\nContent-Length: ${b.length}\r\n` +
			`Connection: ${req.close ? "close" : "keep-alive"}\r\n\r\n`);
		if (req.method !== "HEAD") emit(b);
	}

	async function answer(req: HttpServeRequest): Promise<void> {
		if (req.status) return simple(req, req.status, req.reason);
		const c = (ctl = new AbortController());
		let res: Response;
		try {
			res = await opts.answer(req, c.signal);
		} catch (e) {
			if (dead) return;
			const msg = (e as Error)?.message ?? String(e);
			log?.(`[net] fetch ${opts.url}${req.path}: ${msg}`);
			return simple(req, failStatus, `fetch failed: ${msg}\n`);
		}
		if (dead) { res.body?.cancel().catch(() => {}); return; }
		const status = res.status;
		// A Response from fetch() has its body decoded already: its Content-Encoding and length no longer
		// describe it. A constructed one ("default") is sent as it is, with its Content-Encoding, when all
		// headers are copied; with a list (fetchRoutes), Content-Encoding is never sent, so a coded length
		// is not either, whatever the type (a route may wrap a fetch() response in a new Response).
		const decoded = res.type !== "default";
		const len = res.headers.get("content-length");
		const coding = decoded || opts.copyHeaders !== "all" ? res.headers.get("content-encoding") : null;
		const noBody = req.method === "HEAD" || status === 204 || status === 304 || status < 200;
		const sized = len !== null && coding === null && /^\d+$/.test(len);
		// HTTP/1.0 has no chunked encoding: an unsized body ends with the connection.
		if (!noBody && !sized && req.http10) req.close = true;
		const chunked = !noBody && !sized && !req.http10;
		let head = `HTTP/1.1 ${status} ${res.statusText || REASONS[status] || ""}\r\n`;
		if (sized && status !== 204 && status !== 304) head += `Content-Length: ${len}\r\n`;
		else if (chunked) head += "Transfer-Encoding: chunked\r\n";
		if (opts.copyHeaders === "all") {
			for (const [k, v] of res.headers) {
				if (RESPONSE_SKIP.has(k) || (decoded && k === "content-encoding")) continue;
				head += `${k}: ${v}\r\n`;
			}
			for (const v of res.headers.getSetCookie?.() ?? []) head += `set-cookie: ${v}\r\n`;
		} else {
			for (const h of opts.copyHeaders) {
				const v = res.headers.get(h);
				if (v !== null) head += `${h}: ${v}\r\n`;
			}
		}
		head += `Connection: ${req.close ? "close" : "keep-alive"}\r\n\r\n`;
		emit(head);
		if (noBody || !res.body) {
			res.body?.cancel().catch(() => {});
			if (chunked) emit("0\r\n\r\n");
			return;
		}
		const reader = res.body.getReader();
		try {
			for (;;) {
				while (paused && !dead) await new Promise<void>((r) => { wake = r; });
				if (dead) break;
				const { done, value } = await reader.read();
				if (dead || done) break;
				if (!value.length) continue;
				if (!chunked) { emit(value); continue; }
				const pre = enc.encode(`${value.length.toString(16)}\r\n`);
				const b = new Uint8Array(pre.length + value.length + 2);
				b.set(pre); b.set(value, pre.length); b[b.length - 2] = 13; b[b.length - 1] = 10;
				emit(b);
			}
			if (!dead && chunked) emit("0\r\n\r\n");
		} catch (e) {
			if (dead) return;
			log?.(`[net] fetch ${opts.url}${req.path}: ${(e as Error)?.message ?? e}`);
			finish(e instanceof Error ? e : new Error(String(e)));
		} finally {
			if (dead) reader.cancel().catch(() => {});
			if (ctl === c) ctl = null;
		}
	}

	return {
		write(u8) {
			if (dead || closing) return;
			buf = buf.length ? concat2(buf, u8) : u8.slice();
			parse();
			schedule();
		},
		end() {
			if (dead) return;
			guestEnded = true;
			if (body) {
				// The body did not complete.
				body = null;
				closing = true;
			}
			schedule();
		},
		destroy() { if (!dead) kill(); },
		pause() { paused = true; },
		resume() {
			paused = false;
			const w = wake;
			wake = null;
			w?.();
		},
		get buffered() { return buf.length; },
		abort: (err) => finish(err),
	};
}

function concat2(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** A refused connection: onClose with an error, asynchronously. */
function refused(ev: NetConnectionEvents, why: string): NetConnection {
	let dead = false;
	queueMicrotask(() => { if (!dead) ev.onClose(new Error(why)); });
	return { write() {}, end() {}, destroy() { dead = true; }, pause() {}, resume() {}, buffered: 0 };
}

/**
 * Wrap `inner` (or nothing: other names do not resolve and other
 * connections are refused) so that plain HTTP to the host names of
 * `routes` is answered with fetch().
 */
export function fetchRoutes(inner: NetBackend | undefined, routes: Record<string, FetchRoute>, opts: FetchRoutesOptions = {}): FetchRoutesBackend {
	const log = opts.log;
	const byName = new Map<string, { name: string; ip: string; route: FetchRoute }>();
	const byIp = new Map<string, { name: string; ip: string; route: FetchRoute }>();
	for (const [name, route] of Object.entries(routes)) {
		if (byName.size >= MAX_ROUTES) throw new Error(`fetchRoutes: more than ${MAX_ROUTES} routes`);
		const r = { name: normName(name), ip: ipStr(ROUTE_BASE + byName.size + 1), route };
		byName.set(r.name, r);
		byIp.set(r.ip, r);
	}
	const conns = new Set<HttpServeConnection>();
	const innerPing = inner?.ping?.bind(inner);

	function fetchFor(host: string, route: FetchRoute, req: HttpServeRequest, signal: AbortSignal): Promise<Response> {
		if (typeof route !== "string") {
			const headers = new Headers();
			for (const [k, v] of req.headers) if (!HOP_HEADERS.has(k)) headers.append(k, v);
			return Promise.resolve(route(new Request(`http://${host}${req.path}`, { method: req.method, headers, signal })));
		}
		const headers: [string, string][] = req.headers.filter(([k]) => FORWARD_HEADERS.includes(k));
		return fetch(route.replace(/\/+$/, "") + req.path, { method: req.method, headers, signal });
	}

	function serve(host: string, route: FetchRoute, ev: NetConnectionEvents): NetConnection {
		const c: HttpServeConnection = httpServe(ev, {
			answer: (req, signal) => fetchFor(host, route, req, signal),
			maxBody: 0,
			copyHeaders: COPY_HEADERS,
			url: `http://${host}`,
			log,
			onDone: () => conns.delete(c),
		});
		conns.add(c);
		return c;
	}

	/** UDP to a routed address: port unreachable. */
	function refusedUdp(ev: NetDatagramEvents): NetDatagramSocket {
		ev.onClose(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
		return { send() {}, close() {} };
	}
	const innerUdp = inner?.udp?.bind(inner);

	return {
		...(innerUdp && {
			udp(addr: { host: string; port: number }, ev: NetDatagramEvents): NetDatagramSocket {
				return byIp.has(addr.host) || byName.has(normName(addr.host)) ? refusedUdp(ev) : innerUdp(addr, ev);
			},
		}),
		lookup(name) {
			const r = byName.get(normName(name));
			if (r) return Promise.resolve([r.ip]);
			return inner ? inner.lookup(name) : Promise.reject({ code: "ENOTFOUND" });
		},
		connect(addr, ev) {
			const r = byIp.get(addr.host) ?? byName.get(normName(addr.host));
			if (r && addr.port === 80) return serve(r.name, r.route, ev);
			// Another port (https): the real host, by name, as its address here is a routed one.
			if (r) return inner ? inner.connect({ ...addr, host: r.name }, ev) : refused(ev, `connection refused (${r.name} serves port 80 only)`);
			return inner ? inner.connect(addr, ev) : refused(ev, "connection refused");
		},
		// The reserved addresses answer pings, but only next to an inner
		// backend that pings: without one, NetStack refuses them all at once.
		...(innerPing && {
			ping: (host: string, timeoutMs: number) => byIp.has(host) ? Promise.resolve(true) : innerPing(host, timeoutMs),
		}),
		...(inner?.attachGuest && { attachGuest: inner.attachGuest.bind(inner) }),
		close() {
			for (const c of [...conns]) c.abort(new Error("backend closed"));
			inner?.close?.();
		},
	};
}
