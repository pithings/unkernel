// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for tlsIntercept() (net-tls.ts), its TLS 1.3 server
// (tls-server.ts) and certificates (tls-cert.ts): Node's own TLS client
// (and openssl s_client and curl where the host has them) against the
// server through a bridge from a local TCP port to the backend, the
// passthrough of what is not intercepted, and one run through NetStack.
//
//   node --test test/net-tls.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, connect as netConnect, type AddressInfo, type Server, type Socket } from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import type { NetBackend, NetConnection, NetConnectionEvents } from "../js/core/net.ts";
import { NetStack, ip4 } from "../js/core/net.ts";
import { tlsIntercept, installScript, type TlsInterceptOptions } from "../js/core/net-tls.ts";
import { httpServe } from "../js/core/net-fetch.ts";
import { generateTlsCa, LeafStore, loadTlsCa } from "../js/core/tls-cert.ts";
import { directBackend } from "../js/node/net.ts";
import { GUEST, ipv4, until } from "./net-helpers.ts";

const enc = new TextEncoder();
const HRR_RANDOM = Buffer.from("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c", "hex");

/** A fixed CA for the whole file (generating one takes a few ms; each test may make its own). */
const caP = generateTlsCa({ id: "test" });

interface Bridge {
	port: number;
	/** What the server sent, per connection, as received from the backend. */
	wire: Buffer[][];
	close(): void;
}

/**
 * A local TCP server whose connections become `backend.connect({ host, port: 443 })`:
 * what the client sends is written to the backend (in `chunk`-byte writes, so
 * the server sees TCP segments of that size), what the backend emits goes back.
 * `reRecord` re-frames the client's first handshake record into records of that
 * many bytes before they go in.
 */
async function bridge(backend: NetBackend, host = "192.0.2.1", opts: { chunk?: number; reRecord?: number } = {}): Promise<Bridge> {
	const wire: Buffer[][] = [];
	const socks = new Set<Socket>();
	const srv: Server = createServer({ allowHalfOpen: true }, (s) => {
		socks.add(s);
		const mine: Buffer[] = [];
		wire.push(mine);
		let first = !!opts.reRecord;
		let pending = Buffer.alloc(0);
		const c: NetConnection = backend.connect({ host, port: 443 }, {
			onConnect: () => {},
			onData: (d) => { mine.push(Buffer.from(d)); s.write(d); },
			onEnd: () => s.end(),
			onDrain: () => {},
			onClose: (err) => { if (err) s.destroy(); else s.end(); },
		});
		const feed = (b: Uint8Array) => {
			const n = opts.chunk ?? b.length;
			for (let o = 0; o < b.length; o += n) c.write(b.subarray(o, o + n));
		};
		s.on("data", (d: Buffer) => {
			if (!first) return feed(d);
			pending = Buffer.concat([pending, d]);
			if (pending.length < 5) return;
			const len = pending.readUInt16BE(3);
			if (pending.length < 5 + len) return;
			first = false;
			const msg = pending.subarray(5, 5 + len), size = opts.reRecord!;
			const out: Buffer[] = [];
			for (let o = 0; o < msg.length; o += size) {
				const part = msg.subarray(o, o + size);
				out.push(Buffer.from([22, 3, 1, part.length >> 8, part.length & 255]), part);
			}
			out.push(pending.subarray(5 + len));
			feed(Buffer.concat(out));
		});
		s.on("end", () => c.end());
		s.on("error", () => c.destroy());
		s.on("close", () => socks.delete(s));
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	return {
		port: (srv.address() as AddressInfo).port,
		wire,
		close: () => { for (const s of socks) s.destroy(); srv.close(); },
	};
}

/** An HTTP/1.1 request over Node's TLS client; resolves with the raw response text and the socket's facts. */
async function request(port: number, opts: tls.ConnectionOptions & { raw: string | Buffer; until?: (s: string) => boolean }): Promise<{ text: string; body: Buffer; alpn: string | false | null; protocol: string | null; cipher: string; socket: tls.TLSSocket }> {
	const { raw, until: done, ...o } = opts;
	return new Promise((resolve, reject) => {
		const s = tls.connect({ host: "127.0.0.1", port, ...o }, () => s.write(raw));
		const chunks: Buffer[] = [];
		const finish = () => {
			const all = Buffer.concat(chunks);
			const i = all.indexOf("\r\n\r\n");
			let body: Buffer = i < 0 ? Buffer.alloc(0) : all.subarray(i + 4);
			if (i >= 0 && /\r\ntransfer-encoding: chunked\r\n/i.test(all.subarray(0, i + 2).toString("latin1"))) body = dechunk(body);
			resolve({ text: all.toString("latin1"), body, alpn: s.alpnProtocol, protocol: s.getProtocol(), cipher: s.getCipher()?.name, socket: s });
		};
		s.on("data", (d: Buffer) => {
			chunks.push(d);
			if (done?.(Buffer.concat(chunks).toString("latin1"))) { finish(); s.end(); }
		});
		s.on("end", () => finish());
		s.on("error", reject);
	});
}

/** A chunked body, decoded (up to the last chunk; what follows is ignored). */
function dechunk(b: Buffer): Buffer {
	const out: Buffer[] = [];
	for (let p = 0; ;) {
		const e = b.indexOf("\r\n", p);
		if (e < 0) break;
		const n = parseInt(b.subarray(p, e).toString(), 16);
		if (!n) break;
		out.push(b.subarray(e + 2, e + 2 + n));
		p = e + 2 + n + 2;
	}
	return Buffer.concat(out);
}

const get = (path = "/", host = "svc.test", extra = "") => `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${extra}\r\n`;

async function setup(opts: Partial<TlsInterceptOptions> = {}, inner?: NetBackend, b: { chunk?: number; reRecord?: number; host?: string } = {}) {
	const ca = await caP;
	const t = tlsIntercept(inner, {
		hosts: ["svc.test"], install: false, ca,
		handler: (req) => new Response(`hello ${new URL(req.url).pathname} ${req.method}\n`, { headers: { "x-test": "1" } }),
		...opts,
	});
	const br = await bridge(t, b.host, b);
	return { t, br, ca: ca.cert };
}

test("certificates: a CA and a leaf per name that OpenSSL (Node) verifies for that name only; the CA's key stays non-extractable", async () => {
	const ca = await generateTlsCa();
	assert.equal(ca.key.extractable, false);
	const x = new X509Certificate(ca.cert);
	assert.ok(x.ca);
	assert.match(x.subject, /CN=unkernel local CA [0-9a-f]{8}/);
	const loaded = await loadTlsCa(ca);
	assert.equal(loaded.pem, ca.cert);
	await assert.rejects(loadTlsCa({ cert: ca.cert, key: (await generateTlsCa()).key }), /does not match/);
	// A certificate that clients would not take as a root is refused here, with the reason.
	await assert.rejects(loadTlsCa(await generateTlsCa({ days: -1 })), /expired on/);
	const leaf = await new LeafStore(loaded).get("leaf.test");
	await assert.rejects(loadTlsCa({ cert: leaf.der, key: leaf.key }), /is not a CA/);
	// An extractable one round-trips through PKCS#8 PEM.
	const ex = await generateTlsCa({ extractable: true });
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", ex.key)).toString("base64");
	const again = await loadTlsCa({ cert: ex.cert, key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` });
	assert.equal(again.pem, ex.cert);
});

test("TLS 1.3 handshake with Node's client: chain verified against the CA for the server name, ALPN http/1.1, both suites, both groups", async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	for (const [curve, cipher] of [["P-256", "TLS_AES_128_GCM_SHA256"], ["X25519", "TLS_AES_256_GCM_SHA384"], ["X25519", "TLS_AES_128_GCM_SHA256"]] as const) {
		const r = await request(br.port, { servername: "svc.test", ca, ecdhCurve: curve, ciphers: cipher, ALPNProtocols: ["h2", "http/1.1"], raw: get("/a") });
		assert.equal(r.protocol, "TLSv1.3");
		assert.equal(r.cipher, cipher);
		assert.equal(r.alpn, "http/1.1");
		assert.match(r.text, /^HTTP\/1\.1 200 OK\r\n/);
		assert.match(r.text, /\r\nx-test: 1\r\n/);
		assert.equal(r.body.toString(), "hello /a GET\n");
		const peer = r.socket.getPeerX509Certificate()!;
		assert.equal(peer.checkHost("svc.test"), "svc.test");
		assert.ok(peer.checkIssued(new X509Certificate(ca)));
	}
});

test("HelloRetryRequest: a client whose key share is a group this server lacks (X25519MLKEM768) gets one and completes", async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	const r = await request(br.port, { servername: "svc.test", ca, ecdhCurve: "X25519MLKEM768:P-256", raw: get() });
	assert.equal(r.body.toString(), "hello / GET\n");
	const first = Buffer.concat(br.wire[0]!).subarray(0, 100);
	assert.equal(first[0], 22);
	assert.ok(first.subarray(11, 43).equals(HRR_RANDOM), "the first server message is a HelloRetryRequest");
});

test("records: a ClientHello in 64-byte records over 1-byte TCP writes; 6 MiB up and 8 MiB down pipelined on one connection in MSS-sized writes", async (t) => {
	const big = Buffer.alloc(8 * 1024 * 1024).map((_, i) => (i * 31) & 255);
	const sum = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
	const handler = async (req: Request) => {
		if (req.method === "POST") {
			const b = new Uint8Array(await req.arrayBuffer());
			return new Response(`${b.length} ${sum(b)}`, { headers: { "content-length": String(`${b.length} ${sum(b)}`.length) } });
		}
		return new Response(big, { headers: { "content-length": String(big.length) } });
	};
	const { br, ca } = await setup({ handler }, undefined, { chunk: 1, reRecord: 64 });
	t.after(() => br.close());
	const small = await request(br.port, { servername: "svc.test", ca, raw: "HEAD / HTTP/1.1\r\nHost: svc.test\r\nConnection: close\r\n\r\n" });
	assert.match(small.text, new RegExp(`^HTTP/1\\.1 200 OK\\r\\nContent-Length: ${big.length}\\r\\n`));
	const { br: br2 } = await setup({ handler }, undefined, { chunk: 1460, reRecord: 512 });
	t.after(() => br2.close());
	const up = Buffer.alloc(6 * 1024 * 1024).map((_, i) => (i * 7) & 255);
	const post = `POST /up HTTP/1.1\r\nHost: svc.test\r\nContent-Length: ${up.length}\r\n\r\n`;
	const r = await request(br2.port, { servername: "svc.test", ca, raw: Buffer.concat([Buffer.from(post), up, Buffer.from(get("/down"))]) });
	const first = r.text.indexOf("\r\n\r\n") + 4;
	const answer = `${up.length} ${sum(up)}`;
	assert.equal(r.text.slice(first, first + answer.length), answer);
	const rest = Buffer.from(r.text.slice(first + answer.length), "latin1");
	const second = rest.indexOf("\r\n\r\n") + 4;
	assert.match(rest.subarray(0, second).toString(), new RegExp(`^HTTP/1\\.1 200 OK\\r\\nContent-Length: ${big.length}\\r\\n`));
	assert.equal(sum(rest.subarray(second)), sum(big));
});

test("HTTP inside: keep-alive and pipelining, chunked request bodies, HEAD, 100-continue, CONNECT and WebSocket refused, Host must match the SNI", async (t) => {
	const { br, ca } = await setup({
		handler: async (req) => new Response(`${req.method} ${new URL(req.url).pathname} ${(await req.text()).length}`),
	});
	t.after(() => br.close());
	const twoReqs = "GET /1 HTTP/1.1\r\nHost: svc.test\r\n\r\n" +
		"POST /2 HTTP/1.1\r\nHost: svc.test\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n4;x=y\r\n abc\r\n0\r\nX-Trailer: 1\r\n\r\n";
	const r = await request(br.port, { servername: "svc.test", ca, raw: twoReqs });
	const bodies = r.text.split("\r\n\r\n");
	assert.match(r.text, /^HTTP\/1\.1 200 OK\r\n/);
	assert.ok(bodies.some((b) => b.includes("GET /1 0")), r.text);
	assert.ok(r.text.includes("POST /2 9"), r.text);
	const head = await request(br.port, { servername: "svc.test", ca, raw: "HEAD /h HTTP/1.1\r\nHost: svc.test\r\nConnection: close\r\n\r\n" });
	assert.match(head.text, /^HTTP\/1\.1 200 OK\r\n/);
	assert.equal(head.body.length, 0);
	const cont = await request(br.port, {
		servername: "svc.test", ca,
		raw: "PUT /c HTTP/1.1\r\nHost: svc.test\r\nContent-Length: 4\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n",
		until: (s) => s.includes("100 Continue"),
	});
	assert.match(cont.text, /^HTTP\/1\.1 100 Continue\r\n\r\n/);
	const connect = await request(br.port, { servername: "svc.test", ca, raw: "CONNECT x:443 HTTP/1.1\r\nHost: svc.test\r\n\r\n" });
	assert.match(connect.text, /^HTTP\/1\.1 405 /);
	const ws = await request(br.port, { servername: "svc.test", ca, raw: get("/ws", "svc.test", "Upgrade: websocket\r\nSec-WebSocket-Key: x\r\n") });
	assert.match(ws.text, /^HTTP\/1\.1 501 [^]*WebSocket upgrades are not carried/);
	const other = await request(br.port, { servername: "svc.test", ca, raw: get("/", "evil.test") });
	assert.match(other.text, /^HTTP\/1\.1 421 [^]*is not the TLS server name/);
});

test("an untrusted CA or another name: the client refuses the certificate (and the server survives it)", async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	await assert.rejects(request(br.port, { servername: "svc.test", raw: get() }), /unable to get local issuer|self.signed|unable to verify/);
	await assert.rejects(request(br.port, { servername: "svc.test", ca: (await generateTlsCa()).cert, raw: get() }), /unable to get local issuer|unable to verify|certificate/);
	const r = await request(br.port, { servername: "svc.test", ca, raw: get() });
	assert.equal(r.body.toString(), "hello / GET\n");
});

/** A fake inner backend that records the bytes it gets and answers nothing. */
function recordingInner() {
	const got: { host: string; port: number; bytes: Buffer[]; ev: NetConnectionEvents }[] = [];
	const backend: NetBackend = {
		connect({ host, port }, ev) {
			const r = { host, port, bytes: [] as Buffer[], ev };
			got.push(r);
			queueMicrotask(() => ev.onConnect());
			return { write: (d) => { r.bytes.push(Buffer.from(d)); }, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
		},
		lookup: async () => ["192.0.2.200"],
	};
	return { got, backend };
}

/** The first flight of Node's client for `opts`, as sent. */
async function clientHello(opts: tls.ConnectionOptions): Promise<Buffer> {
	const chunks: Buffer[] = [];
	const srv = createServer((s) => s.on("data", (d) => chunks.push(d)));
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const c = tls.connect({ port: (srv.address() as AddressInfo).port, host: "127.0.0.1", ...opts });
	c.on("error", () => {});
	await until(() => { const b = Buffer.concat(chunks); return b.length >= 5 && b.length >= 5 + b.readUInt16BE(3); });
	c.destroy();
	srv.close();
	const b = Buffer.concat(chunks);
	return b.subarray(0, 5 + b.readUInt16BE(3));
}

test("passthrough, byte for byte: names not chosen, TLS 1.2-only clients, ALPN without http/1.1, and everything before the CA is installed", async () => {
	const ca = await caP;
	const handler = () => new Response("intercepted");
	const cases: [string, tls.ConnectionOptions, Partial<TlsInterceptOptions>][] = [
		["not chosen", { servername: "other.example" }, { intercept: ["real.example"] }],
		["TLS 1.2 only", { servername: "real.example", maxVersion: "TLSv1.2" }, { intercept: ["real.example"] }],
		["h2 only", { servername: "real.example", ALPNProtocols: ["h2"] }, { intercept: ["*.example"] }],
		["not installed", { servername: "real.example" }, { intercept: () => true, install: true }],
	];
	for (const [what, copts, topts] of cases) {
		const hello = await clientHello(copts);
		const { got, backend } = recordingInner();
		const logs: string[] = [];
		const t = tlsIntercept(backend, { ca, log: (m) => logs.push(m), install: false, handler, ...topts });
		const events: string[] = [];
		const c = t.connect({ host: "203.0.113.9", port: 443 }, {
			onConnect: () => events.push("connect"), onData: () => events.push("data"), onEnd: () => events.push("end"),
			onDrain: () => events.push("drain"), onClose: () => events.push("close"),
		});
		for (let o = 0; o < hello.length; o += 100) c.write(hello.subarray(o, o + 100));
		await until(() => got.length === 1 && Buffer.concat(got[0]!.bytes).length === hello.length);
		assert.ok(Buffer.concat(got[0]!.bytes).equals(hello), `${what}: the inner backend got the ClientHello unchanged`);
		assert.deepEqual([got[0]!.host, got[0]!.port], ["203.0.113.9", 443]);
		assert.ok(!events.includes("data"), `${what}: nothing was sent to the guest`);
		assert.equal(t.status.intercepted, 0);
		assert.equal(t.status.passed, 1);
		if (what === "not installed") assert.ok(logs.some((l) => l.includes("does not trust the CA")), logs.join("\n"));
		t.close();
	}
});

test("alerts: a second ClientHello without the asked-for key share gets illegal_parameter in plaintext, then a FIN", async (t) => {
	const { br } = await setup();
	t.after(() => br.close());
	const hello = await clientHello({ servername: "svc.test", ecdhCurve: "X25519MLKEM768:P-256" });
	const s = netConnect(br.port, "127.0.0.1");
	const got: Buffer[] = [];
	s.on("data", (d) => got.push(d));
	const ended = new Promise<void>((r) => s.on("end", r));
	s.write(hello);
	await until(() => Buffer.concat(got).length > 50);
	assert.ok(Buffer.concat(got).subarray(11, 43).equals(HRR_RANDOM));
	s.write(hello);                                             // the same shares again
	await ended;
	const all = Buffer.concat(got);
	assert.deepEqual([...all.subarray(all.length - 7)], [21, 3, 3, 0, 2, 2, 47]);
	s.destroy();
});

test("close_notify both ways: the client's end gets the server's close_notify and a FIN", async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	const s = tls.connect({ host: "127.0.0.1", port: br.port, servername: "svc.test", ca });
	await new Promise<void>((r, j) => { s.once("secureConnect", r); s.once("error", j); });
	s.write("GET /k HTTP/1.1\r\nHost: svc.test\r\n\r\n");
	let text = "";
	s.on("data", (d) => { text += d; });
	await until(() => text.includes("hello /k"));
	const ended = new Promise<void>((r) => s.on("end", r));
	s.end();
	await ended;
	assert.match(text, /Connection: keep-alive/);
});

test("a handler is required to intercept: a TypeError at construction without one", async () => {
	const ca = await caP;
	const none = undefined as unknown as TlsInterceptOptions["handler"];
	assert.throws(() => tlsIntercept(undefined, { ca, hosts: ["svc.test"], handler: none }), { name: "TypeError", message: /needs a handler/ });
	assert.throws(() => tlsIntercept(recordingInner().backend, { ca, intercept: ["a.test"], handler: none }), { name: "TypeError", message: /needs a handler/ });
	assert.throws(() => tlsIntercept(recordingInner().backend, { ca, intercept: () => true, handler: none }), { name: "TypeError", message: /needs a handler/ });
	assert.throws(() => tlsIntercept(undefined, { ca, hosts: ["svc.test"], handler: "x" as unknown as TlsInterceptOptions["handler"] }), { name: "TypeError", message: /must be a function/ });
});

test("the handler: its Request carries method, URL, end-to-end headers and body, info the raw headers; a throw, a rejection or no Response is a 502 on a connection that stays usable", async (t) => {
	const seen: { method: string; url: string; headers: Record<string, string>; body: string; raw: [string, string][] }[] = [];
	const { br, ca } = await setup({
		handler: async (req, info) => {
			seen.push({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: await req.text(), raw: info.headers });
			const p = new URL(req.url).pathname;
			if (p === "/throw") throw new Error("boom");
			if (p === "/reject") return Promise.reject(new Error("later boom"));
			if (p === "/none") return undefined as unknown as Response;
			return new Response(`ok ${p}`);
		},
	});
	t.after(() => br.close());
	const body = "a=1&b=2";
	const r = await request(br.port, {
		servername: "svc.test", ca,
		raw: `POST /form?q=1 HTTP/1.1\r\nHost: svc.test\r\nCookie: c=d\r\nX-Custom: one\r\nX-Custom: two\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
	});
	assert.match(r.text, /^HTTP\/1\.1 200 OK\r\n/);
	assert.equal(seen[0]!.method, "POST");
	assert.equal(seen[0]!.url, "https://svc.test/form?q=1");
	assert.equal(seen[0]!.headers.cookie, "c=d");
	assert.equal(seen[0]!.headers["x-custom"], "one, two");
	assert.equal(seen[0]!.headers.connection, undefined);
	assert.equal(seen[0]!.headers.host, undefined);
	assert.equal(seen[0]!.body, body);
	assert.ok(seen[0]!.raw.some(([k, v]) => k === "host" && v === "svc.test"));
	// Failures, pipelined on one keep-alive connection: each is answered 502 with the reason, and the next request is served.
	const ka = (p: string) => `GET ${p} HTTP/1.1\r\nHost: svc.test\r\n\r\n`;
	const all = await request(br.port, { servername: "svc.test", ca, raw: ka("/throw") + ka("/reject") + ka("/none") + get("/after") });
	const heads = all.text.match(/^HTTP\/1\.1 \d+ [^\r]*\r\n/gm)!;
	assert.deepEqual(heads.map((h) => h.slice(9, 12)), ["502", "502", "502", "200"], all.text);
	assert.match(all.text, /the handler failed: boom\n/);
	assert.match(all.text, /the handler failed: later boom\n/);
	assert.match(all.text, /the handler returned no Response\n/);
	assert.equal((all.text.match(/Connection: keep-alive/g) ?? []).length, 3, "the 502s keep the connection");
	assert.ok(all.text.includes("ok /after"), all.text);
});

test("the install script, run on this host under a scratch root: one CA file and one marked block, both replaced; a bundle update-ca-certificates rebuilt; nothing rewritten when unchanged", async (t) => {
	const fs = await import("node:fs");
	const pem = (n: string) => `-----BEGIN CERTIFICATE-----\n${n.repeat(8)}\n-----END CERTIFICATE-----\n`;
	assert.throws(() => installScript("x'; rm -rf /"), /unexpected characters/);
	const root = fs.mkdtempSync((await import("node:os")).tmpdir() + "/kw-ca-root-");
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const certs = `${root}/etc/ssl/certs`, caFile = `${root}/usr/local/share/ca-certificates/unkernel.crt`;
	const script = (p: string) => installScript(p).replaceAll("/usr/local/share/", `${root}/usr/local/share/`).replaceAll("/etc/", `${root}/etc/`);
	// An update-ca-certificates in PATH that must never run.
	fs.mkdirSync(`${root}/bin`);
	fs.writeFileSync(`${root}/bin/update-ca-certificates`, `#!/bin/sh\necho run >> ${root}/runs\n`, { mode: 0o755 });
	const run = (p: string) => {
		const r = spawnSync("sh", ["-c", script(p)], { env: { PATH: `${root}/bin:/usr/bin:/bin` }, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /kw-ca: ok/);
	};
	fs.mkdirSync(certs, { recursive: true });
	fs.mkdirSync(`${root}/etc/profile.d`, { recursive: true });
	fs.writeFileSync(`${certs}/ca-certificates.crt`, pem("R") + pem("S"));
	const bundle = () => fs.readFileSync(`${certs}/ca-certificates.crt`, "utf8");
	const block = (p: string) => `# kw-ca: begin (unkernel tlsIntercept)\n${p}# kw-ca: end\n`;
	// The block, replaced by the next CA, the image's roots kept.
	run(pem("A"));
	run(pem("B"));
	assert.equal(bundle(), pem("R") + pem("S") + block(pem("B")));
	assert.equal(fs.readFileSync(caFile, "utf8"), pem("B"));
	assert.deepEqual(fs.readdirSync(`${root}/usr/local/share/ca-certificates`), ["unkernel.crt"]);
	// The same CA again writes nothing.
	const stamps = () => [fs.statSync(caFile).mtimeMs, fs.statSync(`${certs}/ca-certificates.crt`).mtimeMs];
	const before = stamps();
	run(pem("B"));
	assert.deepEqual(stamps(), before);
	// As update-ca-certificates leaves it: the .crt's certificate unmarked among the roots, linked as unkernel.pem
	// with a hash link. The same CA: nothing written. A new one: the old copy out, the new block in, the link gone.
	fs.writeFileSync(`${certs}/ca-certificates.crt`, pem("R") + pem("B") + pem("S"));
	fs.symlinkSync(caFile, `${certs}/unkernel.pem`);
	fs.symlinkSync("unkernel.pem", `${certs}/0badc0de.0`);
	const tool = stamps();
	run(pem("B"));
	assert.deepEqual(stamps(), tool);
	run(pem("C"));
	assert.equal(bundle(), pem("R") + pem("S") + block(pem("C")));
	assert.equal(fs.existsSync(`${certs}/unkernel.pem`), false);
	assert.equal(fs.existsSync(`${certs}/0badc0de.0`), false, "the old hash link leads nowhere");
	assert.equal(fs.existsSync(`${root}/runs`), false, "update-ca-certificates never ran");
	// The profile script: set only while the CA file is there.
	const profile = fs.readFileSync(`${root}/etc/profile.d/kw-ca.sh`, "utf8");
	assert.ok(profile.includes(`if [ -s ${caFile} ]; then`), profile);
	assert.ok(profile.includes(`NODE_EXTRA_CA_CERTS:-${caFile}}`), profile);
	// A bundle that does not take the CA (here: a directory where the bundle goes): the install fails.
	fs.rmSync(`${certs}/ca-certificates.crt`);
	fs.mkdirSync(`${certs}/ca-certificates.crt.kw-new`);
	const r = spawnSync("sh", ["-c", script(pem("D"))], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
	assert.notEqual(r.status, 0);
	assert.doesNotMatch(r.stdout, /kw-ca: ok/);
});

test("attachGuest: nothing intercepted until the install script succeeded; a failed one leaves it off and says why", async () => {
	const ca = await caP;
	const handler = () => new Response("ok");
	const ok = tlsIntercept(undefined, { ca, hosts: ["svc.test"], handler });
	assert.equal(ok.status.armed, false);
	let script = "";
	ok.attachGuest!(async (s) => { script = s; return { exitCode: 0, stdout: "kw-ca: ok\n", stderr: "" }; });
	await ok.ready;
	assert.equal(ok.status.armed, true);
	assert.ok(script.includes((await ok.certificate()).split("\n")[1]!));
	// Closed (the guest stopped): no longer armed, and another guest given the same object is not set up.
	const reused = tlsIntercept(undefined, { ca, hosts: ["svc.test"], handler });
	reused.attachGuest!(async () => ({ exitCode: 0, stdout: "kw-ca: ok\n", stderr: "" }));
	await reused.ready;
	reused.close();
	assert.equal(reused.status.armed, false);
	const bad = tlsIntercept(undefined, { ca, hosts: ["svc.test"], handler, log: () => {} });
	bad.attachGuest!(async () => ({ exitCode: 4, stdout: "", stderr: "mount: permission denied" }));
	await assert.rejects(bad.ready, /exited 4: mount: permission denied/);
	assert.equal(bad.status.armed, false);
	// A hosts name before the install: refused (a reset), never passed anywhere.
	const ev: string[] = [];
	const c = bad.connect({ host: "192.0.2.1", port: 443 }, { onConnect: () => ev.push("connect"), onData() {}, onEnd() {}, onDrain() {}, onClose: (e) => ev.push(`close ${e?.message}`) });
	c.write(await clientHello({ servername: "svc.test" }));
	await until(() => ev.length === 2);
	assert.match(ev[1]!, /^close tlsIntercept: the CA is not installed/);
	// hosts resolve locally; other names go to the inner backend; UDP to hosts is refused.
	assert.deepEqual(await ok.lookup("SVC.test."), ["192.0.2.1"]);
	await assert.rejects(ok.lookup("other.test"), { code: "ENOTFOUND" });
});

const has = (cmd: string) => spawnSync(cmd, ["--version"]).status === 0 || spawnSync(cmd, ["version"]).status === 0;

test("openssl s_client: TLS 1.3 with each group and suite, KeyUpdate both ways (k, K)", { skip: !has("openssl") && "no openssl" }, async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	const dir = (await import("node:fs")).mkdtempSync((await import("node:os")).tmpdir() + "/kw-tls-");
	const caFile = `${dir}/ca.pem`;
	(await import("node:fs")).writeFileSync(caFile, ca);
	t.after(() => (async () => (await import("node:fs")).rmSync(dir, { recursive: true }))());
	for (const [groups, suite] of [["P-256", "TLS_AES_128_GCM_SHA256"], ["X25519", "TLS_AES_256_GCM_SHA384"]]) {
		const out = await new Promise<string>((resolve) => {
			const p = spawn("openssl", ["s_client", "-connect", `127.0.0.1:${br.port}`, "-servername", "svc.test", "-CAfile", caFile, "-verify_return_error",
				"-groups", groups!, "-ciphersuites", suite!, "-tls1_3", "-alpn", "http/1.1"], { stdio: ["pipe", "pipe", "pipe"] });
			let o = "";
			p.stdout.on("data", (d) => { o += d; });
			p.stderr.on("data", (d) => { o += d; });
			// Interactive mode (no -quiet), where "k" sends a KeyUpdate and "K" one that asks for the
			// server's; then a request under the new keys, and stdin's end only after its answer.
			const step = async (line: string, want: RegExp) => {
				p.stdin.write(line);
				await until(() => want.test(o), 5000);
			};
			void (async () => {
				await step("GET /1 HTTP/1.1\r\nHost: svc.test\r\n\r\n", /hello \/1 GET/);
				await step("k\n", /KEYUPDATE/);
				await step("K\n", /KEYUPDATE[^]*KEYUPDATE/);
				await step("GET /2 HTTP/1.1\r\nHost: svc.test\r\n\r\n", /hello \/2 GET/);
				p.stdin.end();
			})().catch(() => p.kill());
			p.on("close", () => resolve(o));
		});
		assert.match(out, /hello \/1 GET/, out);
		assert.match(out, /hello \/2 GET/, out);
		assert.match(out, /KEYUPDATE/, out);
	}
});

test("curl: verifies the chain with --cacert, negotiates http/1.1, a 1 MiB upload", { skip: !has("curl") && "no curl" }, async (t) => {
	const { br, ca } = await setup({ handler: async (req) => new Response(`got ${(await req.arrayBuffer()).byteLength} via ${req.method}`) });
	t.after(() => br.close());
	const fs = await import("node:fs");
	const dir = fs.mkdtempSync((await import("node:os")).tmpdir() + "/kw-tls-");
	t.after(() => fs.rmSync(dir, { recursive: true }));
	fs.writeFileSync(`${dir}/ca.pem`, ca);
	fs.writeFileSync(`${dir}/up.bin`, Buffer.alloc(1 << 20, 7));
	const run = (args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
		const p = spawn("curl", ["-sS", "--resolve", `svc.test:${br.port}:127.0.0.1`, ...args]);
		let out = "";
		p.stdout.on("data", (d) => { out += d; });
		p.stderr.on("data", (d) => { out += d; });
		p.on("close", (code) => resolve({ code, out }));
	});
	const ok = await run(["--cacert", `${dir}/ca.pem`, "-w", " %{http_version}", `https://svc.test:${br.port}/p`]);
	assert.equal(ok.code, 0, ok.out);
	assert.equal(ok.out, "got 0 via GET 1.1");
	const up = await run(["--cacert", `${dir}/ca.pem`, "--data-binary", `@${dir}/up.bin`, `https://svc.test:${br.port}/u`]);
	assert.equal(up.out, `got ${1 << 20} via POST`);
	const no = await run([`https://svc.test:${br.port}/`]);
	assert.notEqual(no.code, 0);
	assert.match(no.out, /certificate/i);
});

/**
 * A guest TCP client through NetStack (a minimal one: no retransmit, the
 * stack is lossless here) as a Node Duplex, for Node's TLS client.
 */
function guestSocket(stack: NetStack, dst: string, dport: number): Duplex {
	const sport = 40000 + Math.floor(Math.random() * 20000);
	let snd = 1000, rcv = 0, up = false, fin = false;
	const queue: Buffer[] = [];
	const d = new Duplex({
		write(chunk: Buffer, _e, cb) {
			if (!up) { queue.push(chunk); return cb(); }
			for (let o = 0; o < chunk.length; o += 1400) {
				const part = chunk.subarray(o, o + 1400);
				stack.send(tcpFrame(sport, ip4(dst), dport, snd, rcv, 0x18, new Uint8Array(part)));
				snd += part.length;
			}
			cb();
		},
		final(cb) {
			stack.send(tcpFrame(sport, ip4(dst), dport, snd, rcv, 0x11));
			snd++;
			cb();
		},
		read() {},
	});
	// Answered a turn later: the stack is not reentrant (an ACK inside its SYN-ACK's output comes too early).
	stack.output = (frame) => { const f = frame.slice(); queueMicrotask(() => input(f)); };
	const input = (f: Uint8Array) => {
		const dv = new DataView(f.buffer, f.byteOffset, f.byteLength);
		if (dv.getUint16(12) !== 0x0800 || f[23] !== 6) return;
		const ihl = (f[14]! & 15) * 4, t = 14 + ihl;
		if (dv.getUint16(t + 2) !== sport) return;
		const seq = dv.getUint32(t + 4), flags = f[t + 13]!, off = (f[t + 12]! >> 4) * 4;
		const payload = f.subarray(t + off, 14 + dv.getUint16(16));
		if (flags & 0x02) {                                       // SYN-ACK
			rcv = (seq + 1) >>> 0;
			snd = 1001;
			stack.send(tcpFrame(sport, ip4(dst), dport, snd, rcv, 0x10));
			up = true;
			for (const q of queue.splice(0)) d.write(q);
			return;
		}
		if (payload.length && seq === rcv) {
			rcv = (rcv + payload.length) >>> 0;
			d.push(Buffer.from(payload));
		}
		if (flags & 0x01 && !fin) {
			fin = true;
			rcv = (rcv + 1) >>> 0;
			d.push(null);
		}
		if (payload.length || flags & 0x01) stack.send(tcpFrame(sport, ip4(dst), dport, snd, rcv, 0x10));
	};
	stack.send(tcpFrame(sport, ip4(dst), dport, 1000, 0, 0x02, undefined, [2, 4, 0x05, 0xb4]));
	return d;
}

function tcpFrame(sport: number, dst: number, dport: number, seq: number, ack: number, flags: number, payload = new Uint8Array(0), opts: number[] = []): Uint8Array {
	const hl = 20 + opts.length;
	const t = new Uint8Array(hl + payload.length);
	const dv = new DataView(t.buffer);
	dv.setUint16(0, sport); dv.setUint16(2, dport); dv.setUint32(4, seq >>> 0); dv.setUint32(8, ack >>> 0);
	t[12] = (hl / 4) << 4; t[13] = flags; dv.setUint16(14, 65535);
	t.set(opts, 20); t.set(payload, hl);
	// The TCP checksum over the pseudo header.
	const ph = new Uint8Array(12 + t.length);
	const pv = new DataView(ph.buffer);
	pv.setUint32(0, GUEST); pv.setUint32(4, dst); ph[9] = 6; pv.setUint16(10, t.length);
	ph.set(t, 12);
	let s = 0;
	for (let i = 0; i < ph.length; i += 2) s += (ph[i]! << 8) | (i + 1 < ph.length ? ph[i + 1]! : 0);
	while (s > 0xffff) s = (s & 0xffff) + (s >>> 16);
	dv.setUint16(16, ~s & 0xffff);
	return ipv4(6, GUEST, dst, t);
}

test("through NetStack: an intercepted name answered by the handler, and another name passed through to a real TLS server untouched", async (t) => {
	const ca = await caP;
	// A real TLS server on this host, reached through the direct backend; its certificate is a self-signed CA
	// of its own (Node's TLS server needs the key as PEM, so an extractable one).
	const other = await generateTlsCa({ extractable: true });
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", other.key)).toString("base64");
	const realSrv = tls.createServer({ cert: other.cert, key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` }, (s) => {
		s.on("data", () => s.end("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nreal"));
	});
	await new Promise<void>((r) => realSrv.listen(0, "127.0.0.1", r));
	t.after(() => realSrv.close());
	const realPort = (realSrv.address() as AddressInfo).port;
	const ti = tlsIntercept(directBackend(), { ca, hosts: ["svc.test"], install: false, ports: [443, realPort], intercept: ["intercepted.test"], handler: (req) => new Response(`intercepted ${new URL(req.url).host}`) });
	const stack = new NetStack({ backend: ti, hostLoopback: true });
	t.after(() => ti.close());

	const talk = async (sock: Duplex, opts: tls.ConnectionOptions, raw: string) => {
		const s = tls.connect({ socket: sock, ...opts });
		let text = "";
		s.on("data", (d) => { text += d; });
		s.write(raw);
		await new Promise<void>((r, j) => { s.on("end", r); s.on("error", j); });
		return { text, s };
	};
	const a = await talk(guestSocket(stack, "192.0.2.1", 443), { servername: "svc.test", ca: ca.cert }, get("/n"));
	assert.match(a.text, /intercepted svc\.test/);
	// Passthrough to the host's TLS server through the gateway (hostLoopback): its own certificate arrives.
	const b = await talk(guestSocket(stack, "10.0.2.2", realPort), { servername: "unchosen.test", rejectUnauthorized: false }, get("/", "unchosen.test"));
	assert.match(b.text, /real$/);
	assert.equal(b.s.getPeerX509Certificate()!.fingerprint256, new X509Certificate(other.cert).fingerprint256);
	assert.equal(ti.status.intercepted, 1);
	assert.equal(ti.status.passed, 1);
	void enc;
});

test("httpServe: pipelined requests are parsed only a bounded way ahead of the answer; the rest waits in buffered (the guest's window) and is answered in order", async () => {
	const answers: (() => void)[] = [];
	const order: string[] = [];
	let drains = 0;
	const c = httpServe({ onConnect() {}, onData() {}, onEnd() {}, onDrain: () => { drains++; }, onClose() {} }, {
		maxBody: 1 << 20, copyHeaders: "all", url: "https://x", failStatus: 502,
		answer: (req) => new Promise((r) => { order.push(req.path); answers.push(() => r(new Response("ok"))); }),
	});
	const body = "x".repeat(1000);
	for (let i = 0; i < 60; i++) c.write(enc.encode(`POST /${i} HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
	await until(() => answers.length === 1);
	assert.ok(c.buffered > 30_000, `the requests past the pipeline limit wait unparsed (buffered ${c.buffered})`);
	// Big bodies: no more than maxBody of them is parsed ahead.
	const d = httpServe({ onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} }, {
		maxBody: 1 << 20, copyHeaders: "all", url: "https://x", failStatus: 502, answer: () => new Promise(() => {}),
	});
	const mib = new Uint8Array(1 << 20);
	for (let i = 0; i < 8; i++) { d.write(enc.encode(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${mib.length}\r\n\r\n`)); d.write(mib); }
	assert.ok(d.buffered >= 4 * mib.length, `bodies past maxBody wait unparsed (buffered ${d.buffered})`);
	d.destroy();
	for (let i = 0; i < 60; i++) {
		await until(() => answers.length > i);
		answers[i]!();
	}
	assert.deepEqual(order, Array.from({ length: 60 }, (_, i) => `/${i}`));
	assert.equal(c.buffered, 0);
	assert.ok(drains > 0, "onDrain once the waiting requests were taken");
	c.destroy();
});

test("output backpressure: a paused connection stops the response's body at a bounded backlog (records are encrypted asynchronously), and resume() delivers the rest", async () => {
	const ca = await caP;
	const total = 32 << 20;
	let produced = 0;
	const t = tlsIntercept(undefined, {
		hosts: ["svc.test"], install: false, ca,
		handler: () => new Response(new ReadableStream({
			pull(c) { if (produced >= total) return c.close(); produced += 1 << 16; c.enqueue(new Uint8Array(1 << 16)); },
		})),
	});
	let flowing = true, paused = false, toGuest = 0;
	const held: Buffer[] = [];
	const client: Duplex = new Duplex({ read() {}, write(chunk: Buffer, _e, cb) { conn.write(chunk); cb(); } });
	const conn = t.connect({ host: "192.0.2.1", port: 443 }, {
		onConnect() {}, onEnd: () => client.push(null), onDrain() {}, onClose() {},
		onData(d: Uint8Array) {
			if (flowing) return void client.push(Buffer.from(d));
			held.push(Buffer.from(d));                              // the guest stopped reading: NetStack queues and pauses
			toGuest += d.length;
			if (!paused && toGuest >= 512 << 10) { paused = true; conn.pause(); }
		},
	});
	const s = tls.connect({ socket: client, servername: "svc.test", ca: ca.cert });
	let got = 0;
	s.on("data", (d: Buffer) => { got += d.length; });
	await new Promise<void>((r) => s.once("secureConnect", r));
	s.write("GET /big HTTP/1.1\r\nHost: svc.test\r\nConnection: close\r\n\r\n");
	await new Promise((r) => setTimeout(r, 30));
	flowing = false;
	await until(() => paused);
	await new Promise((r) => setTimeout(r, 300));
	assert.ok(produced < 4 << 20, `the handler's stream was read only a bounded way past the pause (${produced} bytes)`);
	flowing = true;
	for (const b of held.splice(0)) client.push(b);
	conn.resume();
	await new Promise<void>((r) => s.on("end", r));
	assert.equal(produced, total);
	assert.ok(got > total, `the whole body arrived (${got} bytes with the head and chunk framing)`);
	t.close();
});

test("an absolute-form request target is held to the SNI like Host: another host is a 421, the same one is served", async (t) => {
	const { br, ca } = await setup();
	t.after(() => br.close());
	const other = await request(br.port, { servername: "svc.test", ca, raw: "GET https://evil.test/x HTTP/1.1\r\nHost: svc.test\r\nConnection: close\r\n\r\n" });
	assert.match(other.text, /^HTTP\/1\.1 421 [^]*request target's host \(evil\.test\) is not the TLS server name/);
	const same = await request(br.port, { servername: "svc.test", ca, raw: "GET https://SVC.test:443/x?y HTTP/1.1\r\nHost: svc.test\r\nConnection: close\r\n\r\n" });
	assert.equal(same.body.toString(), "hello /x GET\n");
});

test("an inner backend whose connect() throws: the guest's connection is reset, nothing escapes", async () => {
	const ca = await caP;
	const unhandled: unknown[] = [];
	const onUnhandled = (e: unknown) => unhandled.push(e);
	process.on("unhandledRejection", onUnhandled);
	try {
		const inner: NetBackend = { connect() { throw new Error("inner is gone"); }, lookup: async () => [] };
		const ti = tlsIntercept(inner, { ca, install: false, intercept: ["chosen.test"], handler: () => new Response("ok"), log: () => {} });
		const ev: string[] = [];
		const c = ti.connect({ host: "203.0.113.7", port: 443 }, { onConnect: () => ev.push("connect"), onData() {}, onEnd() {}, onDrain() {}, onClose: (e) => ev.push(`close ${e?.message}`) });
		c.write(await clientHello({ servername: "other.test" }));
		await until(() => ev.length === 2);
		assert.match(ev[1]!, /^close tlsIntercept: inner is gone/);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});
