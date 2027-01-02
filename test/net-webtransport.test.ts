// SPDX-License-Identifier: MIT
// Copyright (C) 2027 Pooya Parsa <pooya@pi0.io>
// Unit tests for the guest's UDP over WebTransport (js/core/net-webtransport.ts),
// against a SunnyPort server in this process behind a fake WebTransport (Node has none).
//
//   node --test test/net-webtransport.test.ts
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { webTransportUdp, type WebTransportUdpOptions } from "../js/core/net-webtransport.ts";
import { wispBackend } from "../js/core/net-wisp.ts";
import { buildNet, coreDevices } from "../js/core/devices.ts";
import { ip4, type NetDatagramEvents } from "../js/core/net.ts";
import { mkStack, udp, until } from "./net-helpers.ts";

const MAX_DATAGRAM = 1200;
const LOGIN = { username: "me", password: "secret" };
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (u8: Uint8Array) => new TextDecoder().decode(u8);
const u16 = (n: number) => [n >> 8, n & 255];

type Pipe = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
const pipe = (): Pipe => new TransformStream<Uint8Array, Uint8Array>(undefined, { highWaterMark: 64 }, { highWaterMark: 64 });

interface Association { cmd: number; host: string; port: number; id: number; ended: boolean; w: WritableStreamDefaultWriter<Uint8Array> }

/** The server of every FakeWebTransport, as the tests see it. */
const server = {
	/** Echo each datagram back (else the test answers). */
	echo: true,
	sessions: [] as FakeWebTransport[],
	assocs: [] as Association[],
	got: [] as { id: number; data: Uint8Array; stream: boolean }[],
};
afterEach(() => {
	for (const s of server.sessions) s.close();
	Object.assign(server, { echo: true, sessions: [], assocs: [], got: [] });
});

const addr = (host: string, port: number) => /^[\d.]+$/.test(host)
	? [1, ...host.split(".").map(Number), ...u16(port)] : [3, host.length, ...bytes(host), ...u16(port)];

class FakeWebTransport {
	url: string;
	ready = Promise.resolve();
	closed: Promise<{ closeCode?: number; reason?: string }>;
	end!: (i: { closeCode?: number; reason?: string }) => void;
	down = pipe();
	downWriter = this.down.writable.getWriter();
	uni = new TransformStream<ReadableStream<Uint8Array>>(undefined, { highWaterMark: 64 }, { highWaterMark: 64 });
	uniWriter = this.uni.writable.getWriter();
	incomingUnidirectionalStreams = this.uni.readable;
	loggedIn = false;
	/** The server's next context ID: unlike the client's, so that mixing them up fails. */
	nextId = 500;
	datagrams = {
		maxDatagramSize: MAX_DATAGRAM, incomingHighWaterMark: 1, readable: this.down.readable,
		writable: new WritableStream<Uint8Array>({ write: (d) => {
			assert.ok(d.length <= MAX_DATAGRAM, "WebTransport drops a larger datagram");
			this.receive(d[0]! << 8 | d[1]!, d.slice(2), false);
		} }),
	};
	constructor(url: string) {
		this.url = url;
		this.closed = new Promise((r) => { this.end = r; });
		server.sessions.push(this);
	}
	close(): void { this.end({}); }

	async createBidirectionalStream(): Promise<Pipe> {
		const up = pipe(), down = pipe();
		void this.serve(up.readable.getReader(), down.writable.getWriter());
		return { readable: down.readable, writable: up.writable };
	}
	async createUnidirectionalStream(): Promise<WritableStream<Uint8Array>> {
		const up = pipe();
		void (async () => {
			let b = Buffer.alloc(0), id = -1;
			for await (const c of up.readable) {
				b = Buffer.concat([b, c]);
				if (id < 0 && b.length >= 2) { id = b.readUInt16BE(0); b = b.subarray(2); }
				while (b.length >= 2 && b.length >= 2 + b.readUInt16BE(0)) {
					const n = b.readUInt16BE(0);
					this.receive(id, new Uint8Array(b.subarray(2, 2 + n)), true);
					b = b.subarray(2 + n);
				}
			}
		})();
		return up.writable;
	}

	/** A bidirectional stream: a login, or a UDP association (whose opening arrives in one write). */
	async serve(r: ReadableStreamDefaultReader<Uint8Array>, w: WritableStreamDefaultWriter<Uint8Array>): Promise<void> {
		const b = Buffer.from((await r.read()).value!);
		if (b[0] === 5) {
			this.loggedIn = b.subarray(1).equals(Buffer.concat([createHash("sha256").update(`${LOGIN.username}:${LOGIN.password}`).digest(), Buffer.alloc(32)]));
			if (!this.loggedIn) this.end({ closeCode: 263 });
			return;
		}
		assert.deepEqual([...b.subarray(1, 8)], addr("0.0.0.0", 0));
		const a = b.subarray(8), named = a[0] === 3, at = named ? 2 + a[1]! : 5;
		const as: Association = { cmd: b[0]!, host: named ? a.subarray(2, at).toString() : a.subarray(1, 5).join("."), port: a.readUInt16BE(at), id: a.readUInt16BE(at + 2), ended: false, w };
		server.assocs.push(as);
		while (!(await r.read()).done);
		as.ended = true;
		await w.close().catch(() => {});
	}
	receive(id: number, data: Uint8Array, stream: boolean): void {
		server.got.push({ id, data, stream });
		if (!server.echo) return;
		// The control stream may be behind the datagram, as in QUIC.
		void until(() => server.assocs.some((a) => a.id === id && !a.ended)).then(() => {
			const a = server.assocs.find((x) => x.id === id && !x.ended)!;
			const sid = this.nextId++;
			this.reply(sid, data);
			void a.w.write(Uint8Array.from([...addr(a.host, a.port), ...u16(sid)]));
		});
	}
	reply(sid: number, data: Uint8Array): void { void this.downWriter.write(Uint8Array.from([...u16(sid), ...data])); }
}
(globalThis as { WebTransport?: unknown }).WebTransport = FakeWebTransport;

const client = (o: Partial<WebTransportUdpOptions> = {}) => {
	const logs: string[] = [];
	return { logs, t: webTransportUdp("https://proxy.test:1443/", { ...LOGIN, log: (m) => logs.push(m), ...o }) };
};
const flow = () => {
	const got: string[] = [], closed: (Error | null)[] = [];
	const ev: NetDatagramEvents = { onMessage: (d) => got.push(text(d)), onClose: (e) => closed.push(e) };
	return { got, closed, ev };
};

test("through the stack: logged in, an association per flow, names behind Wisp's fake addresses, no Wisp", async () => {
	const { t } = client();
	const b = wispBackend("ws://127.0.0.1:1/", { udp: t });
	const { stack, out } = mkStack(b);
	const [ip] = await b.lookup("echo.test");
	// Two guest ports to one remote, and a remote by address.
	stack.send(udp(4000, ip4(ip!), 53, bytes("a")));
	stack.send(udp(4001, ip4(ip!), 53, bytes("b")));
	stack.send(udp(4000, ip4("192.0.2.1"), 123, bytes("c")));
	await until(() => out.length === 3);
	assert.deepEqual(out.map((r) => `${r.dport} ${text(r.payload)}`).sort(), ["4000 a", "4000 c", "4001 b"]);
	assert.equal(server.sessions.length, 1);
	assert.ok(server.sessions[0]!.loggedIn);
	assert.deepEqual(server.assocs.map((a) => `${a.cmd} ${a.host}:${a.port}`).sort(), ["3 192.0.2.1:123", "3 echo.test:53", "3 echo.test:53"]);
	assert.equal(new Set(server.assocs.map((a) => a.id)).size, 3);
	stack.close();
	await until(() => server.assocs.every((a) => a.ended));
});

test("a datagram too large for the session goes on a stream, whole and with its bounds", async () => {
	const { t } = client();
	const f = flow();
	const s = t.udp({ host: "192.0.2.1", port: 9 }, f.ev);
	s.send(new Uint8Array(MAX_DATAGRAM - 2).fill(1));
	s.send(new Uint8Array(MAX_DATAGRAM - 1).fill(2));
	s.send(new Uint8Array(1472).fill(3));
	await until(() => server.got.length === 3);
	assert.deepEqual(server.got.map((g) => [g.data.length, g.data[0], g.stream]).sort((a, b) => Number(a[1]) - Number(b[1])),
		[[MAX_DATAGRAM - 2, 1, false], [MAX_DATAGRAM - 1, 2, true], [1472, 3, true]]);
	t.close();
});

test("after an association that ended over a reply, the next to that remote takes replies on streams, split anywhere", async () => {
	server.echo = false;
	const { t } = client();
	const first = flow(), other = flow(), f = flow();
	t.udp({ host: "192.0.2.1", port: 9 }, first.ev).send(bytes("x"));
	await until(() => server.got.length === 1);
	await server.assocs[0]!.w.write(Uint8Array.from([...addr("192.0.2.1", 9), ...u16(6)]));
	await server.assocs[0]!.w.close();
	await until(() => first.closed.length === 1);
	t.udp({ host: "192.0.2.1", port: 10 }, other.ev).send(bytes("x"));
	t.udp({ host: "192.0.2.1", port: 9 }, f.ev).send(bytes("x"));
	await until(() => server.got.length === 3);
	assert.deepEqual(server.assocs.map((a) => `${a.cmd} ${a.port}`).sort(), ["3 10", "3 9", "4 9"]);
	const a = server.assocs.find((x) => x.cmd === 4)!, wt = server.sessions[0]!, p = pipe(), w = p.writable.getWriter();
	void wt.uniWriter.write(p.readable);
	for (const b of [...u16(7), ...u16(3), ...bytes("one"), ...u16(0), ...u16(3), ...bytes("two")]) void w.write(Uint8Array.of(b));
	for (const b of [...addr("192.0.2.1", 9), ...u16(7)]) void a.w.write(Uint8Array.of(b));
	await until(() => f.got.length === 3);
	assert.deepEqual(f.got, ["one", "", "two"]);
	t.close();
});

test("replies from another address or port than the flow's are not delivered", async () => {
	server.echo = false;
	const { t } = client();
	const f = flow();
	t.udp({ host: "192.0.2.1", port: 9 }, f.ev).send(bytes("x"));
	await until(() => server.got.length === 1);
	const a = server.assocs[0]!, wt = server.sessions[0]!;
	const from = [addr("192.0.2.2", 9), addr("192.0.2.1", 10), [4, ...new Array(16).fill(1), ...u16(9)], [4, ...new Array(10).fill(0), 255, 255, 192, 0, 2, 1, ...u16(9)]];
	from.forEach((x, i) => void a.w.write(Uint8Array.from([...x, ...u16(i)])));
	from.forEach((_, i) => wt.reply(i, bytes(`from ${i}`)));
	await until(() => f.got.length > 0);
	assert.deepEqual(f.got, ["from 3"]); // the flow's address, mapped to IPv6
	t.close();
});

test("the association or the session ending closes its flows; the next flow opens a session again", async () => {
	const { t, logs } = client();
	const one = flow(), two = flow(), three = flow();
	t.udp({ host: "192.0.2.1", port: 9 }, one.ev).send(bytes("1"));
	t.udp({ host: "192.0.2.2", port: 9 }, two.ev).send(bytes("2"));
	await until(() => one.got.length === 1 && two.got.length === 1);
	await server.assocs.find((a) => a.host === "192.0.2.1")!.w.close();
	await until(() => one.closed.length === 1);
	assert.match(one.closed[0]!.message, /ended the flow/);
	assert.equal(two.closed.length, 0);
	server.sessions[0]!.end({});
	await until(() => two.closed.length === 1);
	t.udp({ host: "192.0.2.3", port: 9 }, three.ev).send(bytes("3"));
	await until(() => three.got.length === 1);
	assert.equal(server.sessions.length, 2);
	assert.ok(!logs.some((l) => l.includes(LOGIN.password)));
	t.close();
});

test("a refused login says so and is not retried at once", async () => {
	const { t, logs } = client({ password: "wrong" });
	const one = flow(), two = flow();
	t.udp({ host: "192.0.2.1", port: 9 }, one.ev).send(bytes("1"));
	await until(() => one.closed.length === 1);
	assert.ok(logs.some((l) => /check the user name and password/.test(l)), logs.join("\n"));
	t.udp({ host: "192.0.2.1", port: 9 }, two.ev).send(bytes("2"));
	await until(() => two.closed.length === 1);
	assert.equal(server.sessions.length, 1);
});

test("a flow closed while its association opens leaves nothing at the server", async () => {
	const { t } = client();
	const one = flow(), two = flow();
	t.udp({ host: "192.0.2.1", port: 9 }, two.ev).send(bytes("2"));
	await until(() => two.got.length === 1);
	t.udp({ host: "192.0.2.2", port: 9 }, one.ev).close();
	await new Promise((r) => setTimeout(r, 50));
	assert.ok(server.assocs.every((a) => a.ended || a.host === "192.0.2.1"));
	assert.equal(one.closed.length, 0);
	t.close();
});

test("the wisp spec's `udp`; without WebTransport the guest gets port unreachable", async () => {
	const stack = buildNet({ kind: "net", backend: { kind: "wisp", servers: "ws://127.0.0.1:1/", udp: { kind: "webtransport", url: "https://proxy.test/", ...LOGIN } } },
		coreDevices, { module: null as unknown as WebAssembly.Module, log() {}, onDiskError() {} })!;
	const out: Uint8Array[] = [];
	stack.output = (f) => { out.push(f.slice()); };
	stack.send(udp(4000, ip4("192.0.2.1"), 9, bytes("x")));
	await until(() => out.length === 1);
	assert.equal(out[0]![23], 17);
	const g = globalThis as { WebTransport?: unknown };
	g.WebTransport = undefined;
	try {
		stack.send(udp(4001, ip4("192.0.2.1"), 9, bytes("x")));
		assert.equal(out.length, 2);
		assert.deepEqual([out[1]![23], out[1]![34], out[1]![35]], [1, 3, 3]);
	} finally { g.WebTransport = FakeWebTransport; }
	stack.close();
});
