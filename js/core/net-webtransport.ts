// SPDX-License-Identifier: MIT
// Copyright (C) 2027 Pooya Parsa <pooya@pi0.io>
// The guest's UDP over WebTransport (HTTP/3): flows for wispBackend()'s
// `udp` option or another backend's udp(), through a SunnyPort server
// (https://github.com/spongebob888/shadowquic, branch sunnyport, whose
// PROTOCOL.typ has the format). Works wherever there is a global
// WebTransport (browsers and their workers; not Node).
//
// Integers are big-endian; ADDR is a SOCKS5 address: type u8 (1 IPv4, 3
// name with a length u8, 4 IPv6), address, port u16. On the session:
//   bidirectional stream 0x05 HASH      log in: SHA-256("user:password"),
//     zero-padded to 64 bytes. There is no answer; a refusal ends the session
//   bidirectional stream 0x03 ADDR      a UDP association (one socket of the
//     server), replies as datagrams; 0x04: replies on unidirectional streams.
//     Then, both ways, {ADDR, ID u16}: the sender's datagrams with this
//     context ID are to (from the server: from) ADDR. IDs are per session and
//     direction. The association lasts as long as this stream
//   datagram ID DATA                    one UDP datagram
//   unidirectional stream ID {LEN u16, DATA}...   the same, reliable
//
// Each flow is an association of its own, so that it has its own source port
// at the server and replies to two guest ports that talk to one remote
// cannot be confused. What is lost in between is lost, as with UDP, except:
//   * A datagram too large for the session (maxDatagramSize, 1024 bytes in
//     Chromium) goes on a stream; WebTransport would drop it.
//   * The server ends the association over a reply too large for a datagram
//     (about 1400 bytes, by path), and that reply is lost. The next flow to
//     the same remote asks for replies on streams.

import { UDP_QUEUE, ip4, type NetBackend, type NetDatagramEvents, type NetDatagramSocket } from "./net.ts";

export interface WebTransportUdpOptions {
	username: string;
	password: string;
	/**
	 * SHA-256 hashes (hex, colons allowed) of certificates to accept instead
	 * of one from a public authority. Browsers then want an ECDSA
	 * certificate valid for at most two weeks.
	 */
	certificateHashes?: readonly string[];
	log?: (msg: string) => void;
}

/** UDP flows over one WebTransport session, opened by the first flow. */
export interface WebTransportUdp {
	udp: NonNullable<NetBackend["udp"]>;
	/** Drop the session (and with it every flow). */
	close(): void;
}

const CMD_UDP_DATAGRAM = 0x03, CMD_UDP_STREAM = 0x04, CMD_LOGIN = 0x05;
const ATYP_IPV4 = 1, ATYP_NAME = 3, ATYP_IPV6 = 4;
const RETRY_MS = 5000, HANDSHAKE_TIMEOUT_MS = 10000;
const MAX_UNSENT = 256;                // datagrams the session has not sent past which more are dropped
const MAX_STREAM_UNSENT = 1 << 18;     // the same for a flow's stream, in bytes
const MAX_LARGE_REMOTES = 256;         // remotes remembered as sending large replies
const MAX_EARLY = 64, EARLY_MS = 3000; // datagrams kept until the ID they carry is announced

const enc = new TextEncoder(), dec = new TextDecoder();
const isIPv4 = (s: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s);

/** An address as ADDR. */
function encodeAddr(host: string, port: number): Uint8Array {
	const name = isIPv4(host) ? null : enc.encode(host);
	if (name && name.length > 255) throw new Error("host name too long");
	const a = new Uint8Array(name ? 4 + name.length : 7);
	const dv = new DataView(a.buffer);
	if (name) { a[0] = ATYP_NAME; a[1] = name.length; a.set(name, 2); }
	else { a[0] = ATYP_IPV4; dv.setUint32(1, ip4(host)); }
	dv.setUint16(a.length - 2, port);
	return a;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) { b.set(p, o); o += p.length; }
	return b;
}

const u16 = (n: number) => Uint8Array.of(n >> 8, n & 255);

/** Exact reads from a byte stream; null once it ends. */
class StreamReader {
	reader: ReadableStreamDefaultReader<Uint8Array>;
	buf = new Uint8Array(0);
	constructor(s: ReadableStream<Uint8Array>) { this.reader = s.getReader(); }
	async take(n: number): Promise<Uint8Array | null> {
		while (this.buf.length < n) {
			const { done, value } = await this.reader.read();
			if (done) return null;
			this.buf = this.buf.length ? concat(this.buf, value) : value as Uint8Array<ArrayBuffer>;
		}
		const r = this.buf.subarray(0, n);
		this.buf = this.buf.subarray(n);
		return r;
	}
	async u16(): Promise<number | null> {
		const b = await this.take(2);
		return b && (b[0]! << 8 | b[1]!);
	}
	/** An ADDR, with an IPv4-mapped IPv6 address as IPv4; `host` is "" for other IPv6. */
	async addr(): Promise<{ host: string; port: number } | null> {
		const type = (await this.take(1))?.[0];
		if (type === undefined) return null;
		const len = type === ATYP_IPV4 ? 4 : type === ATYP_IPV6 ? 16 : type === ATYP_NAME ? (await this.take(1))?.[0] : undefined;
		if (len === undefined) throw new Error("the WebTransport proxy sent an invalid address");
		const a = await this.take(len), port = a && await this.u16();
		if (!a || port === null) return null;
		if (type === ATYP_NAME) return { host: dec.decode(a), port };
		const mapped = len === 16 && a[10] === 0xff && a[11] === 0xff && a.subarray(0, 10).every((b) => b === 0);
		return { host: len === 4 || mapped ? a.subarray(len - 4).join(".") : "", port };
	}
}

interface Flow {
	host: string;
	port: number;
	ev: NetDatagramEvents;
	done: boolean;
	/** Sent before the association is open. */
	queue: Uint8Array[];
	session: Session | null;
	/** This side's context ID. */
	id: number;
	/** The server's context IDs of this flow. */
	serverIds: number[];
	control: WebTransportBidirectionalStream | null;
	streamReplies: boolean;
	controlWriter: WritableStreamDefaultWriter<Uint8Array> | null;
	/** For datagrams too large to go as one: opened by the first. */
	stream: Promise<WritableStreamDefaultWriter<Uint8Array>> | null;
	streamUnsent: number;
}

interface Session {
	wt: WebTransport;
	datagrams: WritableStreamDefaultWriter<Uint8Array>;
	unsent: number;
	nextId: number;
	ids: Set<number>;
	flows: Set<Flow>;
	/** Context IDs the server announced; null: of an address the flow does not talk to. */
	byServerId: Map<number, Flow | null>;
	early: { id: number; data: Uint8Array; at: number }[];
	/** The server has answered something, so it took the login. */
	answered: boolean;
}

/** Errors of streams that are being given up. */
const ignore = () => {};

/**
 * @param url  The server, e.g. "https://proxy.example:1443/". It sees the
 *   hosts and ports the guest's datagrams go to, and their content unless
 *   the guest encrypts it.
 */
export function webTransportUdp(url: string, opts: WebTransportUdpOptions): WebTransportUdp {
	const log = opts.log ?? (() => {});
	let current: Session | null = null, opening: WebTransport | null = null;
	/** "host:port" whose association the server ended after a reply, as it does over one too large for a datagram. */
	const largeReplies = new Set<string>();
	let ready: Promise<Session> | null = null, failedAt = -Infinity, warned = false, unsupported = false;

	function session(): Promise<Session> {
		if (ready) return ready;
		if (performance.now() - failedAt < RETRY_MS) return Promise.reject(new Error("WebTransport proxy unavailable"));
		ready = open();
		ready.catch((e) => {
			ready = null;
			failedAt = performance.now();
			if (!warned) log(`[net] WebTransport proxy ${url} unavailable (${(e as Error)?.message ?? e}); no UDP through it`);
			warned = true;
		});
		return ready;
	}

	async function open(): Promise<Session> {
		const t0 = performance.now();
		const wt = opening = new WebTransport(url, {
			requireUnreliable: true,
			...(opts.certificateHashes?.length && {
				serverCertificateHashes: opts.certificateHashes.map((h) => ({ algorithm: "sha-256", value: hexBytes(h) })),
			}),
		});
		wt.closed.catch(ignore);
		const timer = setTimeout(() => wt.close(), HANDSHAKE_TIMEOUT_MS);
		try { await wt.ready; } finally { clearTimeout(timer); opening = null; }
		const hash = new Uint8Array(64);
		hash.set(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${opts.username}:${opts.password}`))));
		// createWritable() replaced `writable` in the specification; browsers have one or both.
		const dg = wt.datagrams as WebTransportDatagramDuplexStream & { createWritable?(): WritableStream<Uint8Array>; incomingMaxBufferedDatagrams?: number };
		// Browsers keep few datagrams (1 by default in some) for a reader that is behind.
		if (dg.incomingMaxBufferedDatagrams !== undefined) dg.incomingMaxBufferedDatagrams = MAX_UNSENT;
		else dg.incomingHighWaterMark = MAX_UNSENT;
		const s: Session = {
			wt, datagrams: (dg.createWritable?.() ?? dg.writable).getWriter(), unsent: 0, nextId: 0, ids: new Set(),
			flows: new Set(), byServerId: new Map(), early: [], answered: false,
		};
		s.datagrams.closed.catch(ignore);
		current = s;
		wt.closed.then((i) => ended(s, i.reason || (i.closeCode ? `code ${i.closeCode}` : "")), (e) => ended(s, (e as Error)?.message ?? String(e)));
		void login(s, hash).catch(ignore);           // a session that fails here ends, which ended() sees
		void readDatagrams(s).catch(ignore);
		void acceptStreams(s).catch(ignore);
		warned = false;
		log(`[net] WebTransport proxy connected: ${url} (handshake ${Math.round(performance.now() - t0)} ms)`);
		return s;
	}

	function ended(s: Session, why: string): void {
		if (current !== s) return;
		current = ready = null;
		if (!s.answered) failedAt = performance.now();
		if (s.flows.size || why) log(`[net] WebTransport proxy connection closed${why && `: ${why}`}${s.answered ? "" : " (before any reply: check the user name and password)"}`);
		for (const f of [...s.flows]) fail(f, new Error("WebTransport proxy connection closed"));
	}

	async function login(s: Session, hash: Uint8Array): Promise<void> {
		const w = (await s.wt.createBidirectionalStream()).writable.getWriter();
		w.closed.catch(ignore);
		await w.write(concat(Uint8Array.of(CMD_LOGIN), hash));
		await w.close();
	}

	// --- From the server ---

	function receive(s: Session, id: number, data: Uint8Array): void {
		const f = s.byServerId.get(id);
		if (f) f.ev.onMessage(data);
		else if (f === undefined) {
			// Ahead of its announcement, or behind its flow's end.
			if (s.early.length >= MAX_EARLY) s.early.shift();
			s.early.push({ id, data, at: performance.now() });
		}
	}

	async function readDatagrams(s: Session): Promise<void> {
		const r: ReadableStreamDefaultReader<Uint8Array> = s.wt.datagrams.readable.getReader();
		for (;;) {
			const { done, value } = await r.read();
			if (done) return;
			if (value.length >= 2) receive(s, value[0]! << 8 | value[1]!, value.subarray(2));
		}
	}

	async function acceptStreams(s: Session): Promise<void> {
		const r: ReadableStreamDefaultReader<ReadableStream<Uint8Array>> = s.wt.incomingUnidirectionalStreams.getReader();
		for (;;) {
			const { done, value } = await r.read();
			if (done) return;
			void readStream(s, new StreamReader(value)).catch(ignore);
		}
	}

	async function readStream(s: Session, r: StreamReader): Promise<void> {
		const id = await r.u16();
		if (id === null) return;
		for (;;) {
			const len = await r.u16();
			const data = len === null ? null : await r.take(len);
			if (!data) return;
			receive(s, id, data);
		}
	}

	/** The server's half of a flow's control stream: its context IDs. */
	async function readControl(s: Session, f: Flow, r: StreamReader): Promise<void> {
		for (;;) {
			const a = await r.addr(), id = a && await r.u16();
			if (f.done) return;
			if (!a || id === null) {
				if (f.serverIds.length && !f.streamReplies && current === s) {
					if (largeReplies.size >= MAX_LARGE_REMOTES) largeReplies.clear();
					largeReplies.add(`${f.host}:${f.port}`);
				}
				throw new Error("the WebTransport proxy ended the flow");
			}
			s.answered = true;
			// The server's socket takes datagrams from anyone; the flow has one remote.
			const ours = a.port === f.port && a.host.toLowerCase() === f.host.toLowerCase();
			s.byServerId.set(id, ours ? f : null);
			f.serverIds.push(id);
			const old = performance.now() - EARLY_MS, early = s.early.filter((e) => e.id === id && e.at >= old);
			s.early = s.early.filter((e) => e.id !== id && e.at >= old);
			if (ours) for (const e of early) if (!f.done) f.ev.onMessage(e.data);
		}
	}

	// --- Flows ---

	async function start(s: Session, f: Flow): Promise<void> {
		if (f.done) return;
		f.session = s;
		s.flows.add(f);
		const control = await s.wt.createBidirectionalStream();
		const w: WritableStreamDefaultWriter<Uint8Array> = control.writable.getWriter();
		w.closed.catch(ignore);
		f.control = control;
		f.controlWriter = w;
		if (f.done) return hangUp(f);
		// At most 256 flows are open (net.ts), so an ID is free.
		while (s.ids.has(s.nextId)) s.nextId = (s.nextId + 1) & 0xffff;
		f.id = s.nextId;
		s.nextId = (s.nextId + 1) & 0xffff;
		s.ids.add(f.id);
		// The source address the association asks for (any), then the ID of the flow's remote.
		w.write(concat(Uint8Array.of(f.streamReplies ? CMD_UDP_STREAM : CMD_UDP_DATAGRAM), encodeAddr("0.0.0.0", 0),
			encodeAddr(f.host, f.port), u16(f.id))).catch(ignore);
		for (const d of f.queue.splice(0)) transmit(s, f, d);
		await readControl(s, f, new StreamReader(control.readable));
	}

	function transmit(s: Session, f: Flow, data: Uint8Array): void {
		if (data.length + 2 <= s.wt.datagrams.maxDatagramSize) {
			if (s.unsent >= MAX_UNSENT) return;
			s.unsent++;
			const sent = () => { s.unsent--; };
			s.datagrams.write(concat(u16(f.id), data)).then(sent, sent);
			return;
		}
		if (f.streamUnsent + data.length > MAX_STREAM_UNSENT) return;
		f.streamUnsent += data.length;
		const sent = () => { f.streamUnsent -= data.length; };
		f.stream ??= s.wt.createUnidirectionalStream().then((st: WritableStream<Uint8Array>) => {
			const w = st.getWriter();
			w.closed.catch(ignore);
			w.write(u16(f.id)).catch(ignore);
			return w;
		});
		f.stream.then((w) => w.write(concat(u16(data.length), data))).then(sent, sent);
	}

	/** End a flow's streams: the server closes its socket. */
	function hangUp(f: Flow): void {
		f.controlWriter?.close().catch(ignore);  // the server then ends its half, and with it readControl()
		f.stream?.then((w) => w.close()).catch(ignore);
	}

	function drop(f: Flow): void {
		f.done = true;
		f.queue.length = 0;
		const s = f.session;
		if (!s) return;
		s.flows.delete(f);
		if (!f.control) return;                  // still opening: start() hangs up
		s.ids.delete(f.id);
		for (const id of f.serverIds) s.byServerId.delete(id);
		hangUp(f);
	}

	function fail(f: Flow, err: Error): void {
		if (f.done) return;
		drop(f);
		f.ev.onClose(err);
	}

	return {
		udp({ host, port }, ev): NetDatagramSocket {
			if (typeof WebTransport === "undefined") {
				if (!unsupported) log("[net] no WebTransport here: the guest's UDP is refused");
				unsupported = true;
				ev.onClose(Object.assign(new Error("no WebTransport"), { code: "ECONNREFUSED" }));
				return { send() {}, close() {} };
			}
			const f: Flow = {
				host, port, ev, done: false, queue: [], session: null, id: 0, serverIds: [],
				streamReplies: largeReplies.has(`${host}:${port}`), control: null, controlWriter: null, stream: null, streamUnsent: 0,
			};
			session().then((s) => start(s, f)).catch((e) => fail(f, e as Error));
			return {
				send(data) {
					if (f.done) return;
					if (f.controlWriter) transmit(f.session!, f, data);
					else if (f.queue.length < UDP_QUEUE) f.queue.push(data);
				},
				close() { if (!f.done) drop(f); },
			};
		},
		close() { (current?.wt ?? opening)?.close(); },
	};
}

function hexBytes(s: string): Uint8Array<ArrayBuffer> {
	const h = s.replaceAll(":", "");
	if (!/^[0-9a-f]{64}$/i.test(h)) throw new Error(`not a SHA-256 hash in hex: ${s}`);
	return Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16));
}
