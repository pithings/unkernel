// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A TLS 1.3 server (RFC 8446) for one connection, on WebCrypto, for
// tlsIntercept() (net-tls.ts): it sits between NetStack's events for a
// guest connection and a plaintext NetConnection (the HTTP server) that it
// opens once the handshake is done.
//
// What it speaks: TLS 1.3 only; TLS_AES_128_GCM_SHA256 and
// TLS_AES_256_GCM_SHA384; ECDHE on X25519 (where the runtime's WebCrypto
// has it) and secp256r1, with a HelloRetryRequest when the client's key
// shares hold neither but its supported_groups name one; an ECDSA P-256
// certificate (ecdsa_secp256r1_sha256); ALPN http/1.1 only; the client's
// middlebox-compatibility ChangeCipherSpec records are skipped and one is
// sent back when it sent a session id. No PSK, session tickets, 0-RTT
// (early data is skipped, as a server that rejects it must), client
// certificates or post-handshake authentication. KeyUpdate is honoured
// both ways. Errors end with the alert RFC 8446 names, then a FIN;
// close_notify half-closes, as TLS 1.3 allows.
//
// negotiate() decides from a ClientHello whether this server can answer it
// at all, before a byte is sent: the caller passes the connection through
// untouched when it cannot (a TLS 1.2 client, no common group or
// signature algorithm, ALPN without http/1.1).
//
// All secret-dependent work (ECDH, HMAC for HKDF, AES-GCM, ECDSA) is
// WebCrypto's; WebCrypto is asynchronous, so the work of a connection is
// serialised on promise chains: one for what the guest sent, one for what
// goes out (each record's key and sequence number are taken when it is
// queued, so the order of key changes and records holds).

import type { NetConnection, NetConnectionEvents } from "./net.ts";
import { ecdsaDer, type Bytes } from "./tls-cert.ts";

export const TLS13 = 0x0304;
export const SUITE_AES128 = 0x1301;
export const SUITE_AES256 = 0x1302;
export const GROUP_P256 = 0x0017;
export const GROUP_X25519 = 0x001d;
const SIG_ECDSA_P256_SHA256 = 0x0403;
const ALPN_HTTP11 = "http/1.1";

/** Plaintext per record (2^14) and ciphertext slack (RFC 8446 5.2). */
const MAX_PLAIN = 16384;
const MAX_CIPHER = MAX_PLAIN + 256;
/** Undecryptable records skipped after a ClientHello with early_data (rejected 0-RTT). */
const MAX_EARLY_SKIP = 256 * 1024;
/** A handshake message larger than this is refused. */
const MAX_HANDSHAKE = 64 * 1024;
/** Plaintext queued for encryption past which the plaintext side is paused (resumed below half of it). */
const OUT_HIGH = 256 * 1024;

const enum_ = {
	// content types
	ccs: 20, alert: 21, handshake: 22, data: 23,
	// handshake types
	clientHello: 1, serverHello: 2, encryptedExtensions: 8, certificate: 11, certificateVerify: 15, finished: 20,
	keyUpdate: 24, messageHash: 254,
} as const;

/** Alert descriptions (RFC 8446 6). */
export const ALERT = {
	closeNotify: 0, unexpectedMessage: 10, badRecordMac: 20, recordOverflow: 22, handshakeFailure: 40,
	illegalParameter: 47, decodeError: 50, decryptError: 51, protocolVersion: 70, internalError: 80,
	missingExtension: 109, noApplicationProtocol: 120,
} as const;

/** SHA-256("HelloRetryRequest"): the random of a HelloRetryRequest. */
const HRR_RANDOM = Uint8Array.from([
	0xcf, 0x21, 0xad, 0x74, 0xe5, 0x9a, 0x61, 0x11, 0xbe, 0x1d, 0x8c, 0x02, 0x1e, 0x65, 0xb8, 0x91,
	0xc2, 0xa2, 0x11, 0x16, 0x7a, 0xbb, 0x8c, 0x5e, 0x07, 0x9e, 0x09, 0xe2, 0xc8, 0xa8, 0x33, 0x9c,
]);

const enc = new TextEncoder();

function cat(parts: readonly Uint8Array[]): Bytes {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}
const u8 = (...b: number[]) => Uint8Array.from(b);
const u16 = (n: number) => u8(n >> 8, n & 255);
const u24 = (n: number) => u8(n >> 16, (n >> 8) & 255, n & 255);
/** A vector with a length prefix of `w` bytes. */
const vec = (w: 1 | 2 | 3, ...p: Uint8Array[]) => { const b = cat(p); return cat([w === 1 ? u8(b.length) : w === 2 ? u16(b.length) : u24(b.length), b]); };
const handshake = (type: number, body: Uint8Array) => cat([u8(type), u24(body.length), body]);

/** A fatal protocol error: the alert to send. */
export class TlsAlert extends Error {
	readonly alert: number;
	constructor(alert: number, message: string) {
		super(message);
		this.alert = alert;
	}
}
const fail = (alert: number, msg: string): never => { throw new TlsAlert(alert, msg); };

// --- the ClientHello ----------------------------------------------------------

export interface ClientHello {
	/** The whole handshake message (header included), for the transcript. */
	raw: Bytes;
	sessionId: Bytes;
	suites: number[];
	compression: number[];
	/** supported_versions, undefined without the extension (TLS 1.2 or older). */
	versions?: number[];
	groups: number[];
	/** key_share: group -> key_exchange, in the client's order. */
	shares: Map<number, Bytes>;
	sigAlgs: number[];
	sigAlgsCert?: number[];
	alpn?: string[];
	name?: string;
	earlyData: boolean;
	extTypes: number[];
}

/** Parse a ClientHello handshake message (header included). Throws a TlsAlert decode_error when malformed. */
export function parseClientHello(raw: Uint8Array): ClientHello {
	const h = raw;
	if (h[0] !== enum_.clientHello) fail(ALERT.unexpectedMessage, "not a ClientHello");
	const end = 4 + ((h[1]! << 16) | (h[2]! << 8) | h[3]!);
	if (end !== h.length) fail(ALERT.decodeError, "ClientHello length");
	let p = 4;
	const need = (n: number, lim = end) => { if (p + n > lim) fail(ALERT.decodeError, "ClientHello truncated"); };
	const r16 = (at: number) => (h[at]! << 8) | h[at + 1]!;
	need(34);
	p += 34;                                                       // legacy_version, random
	need(1);
	const sidLen = h[p]!;
	need(1 + sidLen);
	if (sidLen > 32) fail(ALERT.illegalParameter, "session id longer than 32 bytes");
	const sessionId = h.slice(p + 1, p + 1 + sidLen);
	p += 1 + sidLen;
	need(2);
	const csLen = r16(p);
	need(2 + csLen);
	if (csLen & 1) fail(ALERT.decodeError, "cipher_suites");
	const suites: number[] = [];
	for (let i = p + 2; i < p + 2 + csLen; i += 2) suites.push(r16(i));
	p += 2 + csLen;
	need(1);
	const cmLen = h[p]!;
	need(1 + cmLen);
	const compression = Array.from(h.subarray(p + 1, p + 1 + cmLen));
	p += 1 + cmLen;
	const ch: ClientHello = { raw: new Uint8Array(raw), sessionId, suites, compression, groups: [], shares: new Map(), sigAlgs: [], earlyData: false, extTypes: [] };
	if (p === end) return ch;                                      // no extensions: an old client
	need(2);
	const extEnd = p + 2 + r16(p);
	if (extEnd !== end) fail(ALERT.decodeError, "extensions length");
	p += 2;
	const seen = new Set<number>();
	while (p < extEnd) {
		need(4, extEnd);
		const type = r16(p), len = r16(p + 2);
		p += 4;
		need(len, extEnd);
		if (seen.has(type)) fail(ALERT.illegalParameter, `duplicate extension ${type}`);
		seen.add(type);
		ch.extTypes.push(type);
		const e = h.subarray(p, p + len);
		const e16 = (at: number) => (e[at]! << 8) | e[at + 1]!;
		const list16 = (off: number): number[] => {
			if (e.length < off + 2) fail(ALERT.decodeError, `extension ${type}`);
			const n = e16(off);
			if (n & 1 || off + 2 + n > e.length) fail(ALERT.decodeError, `extension ${type}`);
			const out: number[] = [];
			for (let i = off + 2; i < off + 2 + n; i += 2) out.push(e16(i));
			return out;
		};
		switch (type) {
		case 0: {                                                    // server_name
			if (len < 2) fail(ALERT.decodeError, "server_name");
			const lend = Math.min(len, 2 + e16(0));
			for (let q = 2; q + 3 <= lend;) {
				const nt = e[q]!, n = e16(q + 1);
				q += 3;
				if (q + n > lend) fail(ALERT.decodeError, "server_name");
				if (nt === 0 && ch.name === undefined) ch.name = new TextDecoder("latin1").decode(e.subarray(q, q + n)).toLowerCase().replace(/\.$/, "");
				q += n;
			}
			break;
		}
		case 10: ch.groups = list16(0); break;                       // supported_groups
		case 13: ch.sigAlgs = list16(0); break;                      // signature_algorithms
		case 50: ch.sigAlgsCert = list16(0); break;                  // signature_algorithms_cert
		case 16: {                                                   // application_layer_protocol_negotiation
			if (len < 2 || 2 + e16(0) !== len) fail(ALERT.decodeError, "ALPN");
			const protos: string[] = [];
			for (let q = 2; q < len;) {
				const n = e[q]!;
				if (!n || q + 1 + n > len) fail(ALERT.decodeError, "ALPN");
				protos.push(new TextDecoder("latin1").decode(e.subarray(q + 1, q + 1 + n)));
				q += 1 + n;
			}
			ch.alpn = protos;
			break;
		}
		case 43: {                                                   // supported_versions
			if (len < 1 || 1 + e[0]! !== len || e[0]! & 1) fail(ALERT.decodeError, "supported_versions");
			ch.versions = [];
			for (let q = 1; q < len; q += 2) ch.versions.push(e16(q));
			break;
		}
		case 51: {                                                   // key_share
			if (len < 2 || 2 + e16(0) !== len) fail(ALERT.decodeError, "key_share");
			for (let q = 2; q < len;) {
				if (q + 4 > len) fail(ALERT.decodeError, "key_share");
				const g = e16(q), n = e16(q + 2);
				if (q + 4 + n > len || !n) fail(ALERT.decodeError, "key_share");
				if (ch.shares.has(g)) fail(ALERT.illegalParameter, "key_share: a group twice");
				ch.shares.set(g, e.slice(q + 4, q + 4 + n));
				q += 4 + n;
			}
			break;
		}
		case 42: ch.earlyData = true; break;                         // early_data
		}
		p += len;
	}
	return ch;
}

/** What this server would answer a ClientHello with. */
export interface Negotiated {
	suite: number;
	group: number;
	/** The client offered no key share for `group`: a HelloRetryRequest first. */
	retry: boolean;
	alpn: boolean;
}

/**
 * Whether this server can complete a handshake with `ch` (the groups it
 * supports in order of preference), and with what; else why not, as a
 * string. Only a ClientHello this accepts should be answered at all.
 */
export function negotiate(ch: ClientHello, groups: readonly number[]): Negotiated | string {
	if (!ch.versions?.includes(TLS13)) return "the client does not offer TLS 1.3";
	const suite = ch.suites.find((s) => s === SUITE_AES128 || s === SUITE_AES256);
	if (!suite) return "no common cipher suite (TLS_AES_128_GCM_SHA256 or TLS_AES_256_GCM_SHA384)";
	if (!ch.compression.includes(0)) return "no null compression";
	if (!ch.sigAlgs.includes(SIG_ECDSA_P256_SHA256)) return "the client does not take ecdsa_secp256r1_sha256 signatures";
	if (ch.sigAlgsCert && !ch.sigAlgsCert.includes(SIG_ECDSA_P256_SHA256)) return "the client does not take ecdsa_secp256r1_sha256 certificates";
	if (ch.alpn && !ch.alpn.includes(ALPN_HTTP11)) return `ALPN without http/1.1 (${ch.alpn.join(", ")})`;
	if (ch.earlyData && !ch.extTypes.includes(41)) return "early_data without a pre_shared_key";
	const shared = [...ch.shares.keys()].find((g) => groups.includes(g) && ch.groups.includes(g));
	if (shared !== undefined) return { suite, group: shared, retry: false, alpn: !!ch.alpn };
	const g = ch.groups.find((x) => groups.includes(x));
	if (g === undefined) return "no common key exchange group (x25519 or secp256r1)";
	return { suite, group: g, retry: true, alpn: !!ch.alpn };
}

let x25519P: Promise<boolean> | undefined;
/** The groups this runtime's WebCrypto can do, in order of preference: X25519 where it exists, then secp256r1. */
export function serverGroups(): Promise<number[]> {
	x25519P ??= crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]).then(() => true, () => false);
	return x25519P.then((x) => (x ? [GROUP_X25519, GROUP_P256] : [GROUP_P256]));
}

// --- the key schedule ---------------------------------------------------------

interface Hash { name: "SHA-256" | "SHA-384"; len: number }
const hashOf = (suite: number): Hash => (suite === SUITE_AES256 ? { name: "SHA-384", len: 48 } : { name: "SHA-256", len: 32 });

async function hmac(hash: Hash, key: Uint8Array, data: Uint8Array): Promise<Bytes> {
	const k = await crypto.subtle.importKey("raw", key as Bytes, { name: "HMAC", hash: hash.name }, false, ["sign"]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", k, data as Bytes));
}

const extract = (hash: Hash, salt: Uint8Array, ikm: Uint8Array) => hmac(hash, salt, ikm);

async function expand(hash: Hash, prk: Uint8Array, info: Uint8Array, len: number): Promise<Bytes> {
	const out: Uint8Array[] = [];
	let t: Uint8Array = new Uint8Array(0), n = 0;
	for (let i = 1; n < len; i++) {
		t = await hmac(hash, prk, cat([t, info, u8(i)]));
		out.push(t);
		n += t.length;
	}
	return cat(out).slice(0, len);
}

function expandLabel(hash: Hash, secret: Uint8Array, label: string, context: Uint8Array, len: number): Promise<Bytes> {
	return expand(hash, secret, cat([u16(len), vec(1, enc.encode(`tls13 ${label}`)), vec(1, context)]), len);
}

const digest = async (hash: Hash, data: Uint8Array) => new Uint8Array(await crypto.subtle.digest(hash.name, data as Bytes));

/** One direction's record protection. */
interface Keys {
	key: CryptoKey;
	iv: Bytes;
	seq: bigint;
	secret: Bytes;
}

async function trafficKeys(hash: Hash, suite: number, secret: Bytes): Promise<Keys> {
	const keyLen = suite === SUITE_AES256 ? 32 : 16;
	const raw = await expandLabel(hash, secret, "key", new Uint8Array(0), keyLen);
	const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
	raw.fill(0);
	return { key, iv: await expandLabel(hash, secret, "iv", new Uint8Array(0), 12), seq: 0n, secret };
}

function nonce(k: Keys, seq: bigint): Bytes {
	const n = k.iv.slice();
	for (let i = 0; i < 8; i++) n[11 - i]! ^= Number((seq >> BigInt(8 * i)) & 255n);
	return n;
}

// --- the connection -----------------------------------------------------------

export interface TlsServerOptions {
	/** The groups this runtime can do (serverGroups()). */
	groups: readonly number[];
	/** The certificate chain (DER, leaf first) and the leaf's key, for the ClientHello's server name. */
	credentials(): Promise<{ chain: Uint8Array[]; key: CryptoKey }>;
	/** Opens the plaintext side once the handshake is done; its onConnect is ignored. */
	open(ev: NetConnectionEvents): NetConnection;
	log?: (msg: string) => void;
	/** For log lines. */
	label: string;
}

type State = "hello" | "retried" | "finished" | "open" | "closed";

/**
 * The TLS server end of one guest connection, already accepted (NetStack
 * got onConnect): write() the guest's bytes from the first ClientHello
 * byte on; `ev` gets the records.
 */
export class TlsServerConnection implements NetConnection {
	#ev: NetConnectionEvents;
	#o: TlsServerOptions;
	#state: State = "hello";
	#dead = false;
	#in: Uint8Array[] = [];
	#inLen = 0;
	#inChain: Promise<void> = Promise.resolve();
	#outChain: Promise<void> = Promise.resolve();
	#hs: Uint8Array = new Uint8Array(0);                          // handshake bytes not yet a whole message
	#read: Keys | null = null;
	#write: Keys | null = null;
	#suite = 0;
	#hash: Hash = hashOf(SUITE_AES128);
	#transcript: Uint8Array[] = [];
	#retryGroup = 0;
	#first: ClientHello | null = null;
	#compatSent = false;
	#skipEarly = 0;                                                // bytes of early data still allowed to be skipped
	#clientApp: Bytes | null = null;
	#clientHs: Bytes | null = null;
	#finishedTranscript: Bytes | null = null;
	#app: NetConnection | null = null;
	#appEnded = false;
	#guestEnded = false;
	#paused = false;
	/** Plaintext bytes queued on the output chain and not yet handed to `ev`. */
	#outQueued = 0;
	/** The plaintext side is paused because of #outQueued (besides #paused, NetStack's). */
	#backlog = false;
	#closeNotifyIn = false;

	constructor(ev: NetConnectionEvents, opts: TlsServerOptions) {
		this.#ev = ev;
		this.#o = opts;
	}

	// NetConnection, toward NetStack.

	write(data: Uint8Array): void {
		if (this.#dead || this.#state === "closed") return;
		this.#in.push(data.slice());
		this.#inLen += data.length;
		if (this.#pumpQueued) return;
		this.#pumpQueued = true;
		this.#inChain = this.#inChain.then(() => {
			this.#pumpQueued = false;
			return this.#pump();
		});
	}

	/** A #pump() is on the input chain and has not started: it takes these bytes too. */
	#pumpQueued = false;

	end(): void {
		if (this.#dead) return;
		this.#inChain = this.#inChain.then(() => {
			if (this.#dead || this.#guestEnded) return;
			this.#guestEnded = true;
			if (this.#state === "open") this.#app?.end();
			else if (this.#state !== "closed") this.#finish(null, "the guest closed during the handshake");
		});
	}

	destroy(): void {
		if (this.#dead) return;
		this.#dead = true;
		this.#state = "closed";
		this.#in = [];
		this.#app?.destroy();
	}

	pause(): void {
		this.#paused = true;
		this.#app?.pause();
	}

	resume(): void {
		this.#paused = false;
		if (!this.#backlog) this.#app?.resume();
	}

	get buffered(): number {
		return this.#inLen + (this.#app?.buffered ?? 0);
	}

	// Input.

	async #pump(): Promise<void> {
		const before = this.buffered;
		try {
			while (!this.#dead && this.#state !== "closed" && this.#inLen >= 5) {
				const head = this.#peek(5);
				const type = head[0]!, len = (head[3]! << 8) | head[4]!;
				if (head[1] !== 3) fail(ALERT.decodeError, "not a TLS record");
				if (len > (this.#read || type === enum_.data ? MAX_CIPHER : MAX_PLAIN)) fail(ALERT.recordOverflow, `record of ${len} bytes`);
				if (this.#inLen < 5 + len) break;
				const rec = this.#take(5 + len);
				await this.#record(type, rec.subarray(0, 5), rec.subarray(5));
			}
		} catch (e) {
			this.#error(e);
		}
		if (!this.#dead && this.buffered < before) this.#ev.onDrain();
	}

	#peek(n: number): Uint8Array {
		if (this.#in[0]!.length >= n) return this.#in[0]!.subarray(0, n);
		const out = new Uint8Array(n);
		let o = 0;
		for (const p of this.#in) {
			const k = Math.min(p.length, n - o);
			out.set(p.subarray(0, k), o);
			if ((o += k) === n) break;
		}
		return out;
	}

	/** The first `n` bytes of the input (there are at least that many), copied only from the pieces they span. */
	#take(n: number): Bytes {
		const out = new Uint8Array(n);
		let o = 0;
		while (o < n) {
			const p = this.#in[0]!, k = Math.min(p.length, n - o);
			out.set(p.subarray(0, k), o);
			o += k;
			if (k === p.length) this.#in.shift();
			else this.#in[0] = p.subarray(k);
		}
		this.#inLen -= n;
		return out;
	}

	async #record(type: number, header: Uint8Array, body: Uint8Array): Promise<void> {
		if (type === enum_.ccs) {
			// Middlebox compatibility: one byte 1, only between the first ClientHello and the client's Finished.
			if (this.#state === "open" || this.#state === "hello" || body.length !== 1 || body[0] !== 1) fail(ALERT.unexpectedMessage, "unexpected ChangeCipherSpec");
			return;
		}
		if (!this.#read) {
			if (type === enum_.alert) return this.#alert(body);
			if (type === enum_.data && this.#state === "retried" && this.#skip(body.length)) return;   // early data after a HelloRetryRequest
			if (type !== enum_.handshake) fail(ALERT.unexpectedMessage, `record type ${type} before the handshake keys`);
			if (!body.length) fail(ALERT.unexpectedMessage, "empty handshake record");
			return this.#handshakeBytes(body);
		}
		// A client that rejects our certificate says so before it switched to its handshake keys (OpenSSL): a plaintext alert.
		if (type === enum_.alert && this.#state === "finished") return this.#alert(body);
		if (type !== enum_.data) fail(ALERT.unexpectedMessage, `plaintext record type ${type} after the handshake keys`);
		const k = this.#read;
		let plain: Uint8Array;
		try {
			plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(k, k.seq), additionalData: header as Bytes }, k.key, body as Bytes));
		} catch {
			if (this.#state === "finished" && this.#skip(body.length)) return;          // rejected 0-RTT data
			return fail(ALERT.badRecordMac, "a record failed to decrypt");
		}
		if (this.#dead) return;
		k.seq++;
		this.#skipEarly = 0;                                           // nothing more to skip once one decrypted
		let i = plain.length - 1;
		while (i >= 0 && plain[i] === 0) i--;
		if (i < 0) fail(ALERT.unexpectedMessage, "a record with no content type");
		const inner = plain[i]!, content = plain.subarray(0, i);
		if (content.length > MAX_PLAIN) fail(ALERT.recordOverflow, "inner plaintext over 2^14");
		if (inner === enum_.alert) return this.#alert(content);
		if (inner === enum_.handshake) {
			if (!content.length) fail(ALERT.unexpectedMessage, "empty handshake record");
			return this.#handshakeBytes(content);
		}
		if (inner !== enum_.data) fail(ALERT.unexpectedMessage, `inner content type ${inner}`);
		if (this.#hs.length) fail(ALERT.unexpectedMessage, "application data inside a handshake message");
		if (this.#state !== "open") fail(ALERT.unexpectedMessage, "application data before the client's Finished");
		if (this.#closeNotifyIn) fail(ALERT.unexpectedMessage, "application data after close_notify");
		if (content.length) this.#app!.write(content);
	}

	#skip(n: number): boolean {
		if (this.#skipEarly < n) return false;
		this.#skipEarly -= n;
		return true;
	}

	#alert(body: Uint8Array): void {
		if (body.length !== 2) fail(ALERT.decodeError, "alert length");
		const desc = body[1]!;
		if (desc === ALERT.closeNotify) {
			if (this.#state !== "open") return this.#finish(null, "close_notify during the handshake");
			this.#closeNotifyIn = true;
			this.#app!.end();
			return;
		}
		if (desc === 90) return;                                       // user_canceled: a close_notify follows
		// bad_certificate .. unknown_ca: the guest does not trust the CA (or not for this name).
		const cert = desc >= 42 && desc <= 48 ? " (it rejected the certificate: does it trust the CA?)" : "";
		this.#o.log?.(`[net] tls ${this.#o.label}: the client sent alert ${desc}${cert}`);
		this.#kill(new Error(`TLS alert ${desc} from the client`));
	}

	async #handshakeBytes(b: Uint8Array): Promise<void> {
		this.#hs = this.#hs.length ? cat([this.#hs, b]) : b.slice();
		while (this.#hs.length >= 4 && !this.#dead) {
			const len = (this.#hs[1]! << 16) | (this.#hs[2]! << 8) | this.#hs[3]!;
			if (len > MAX_HANDSHAKE) fail(ALERT.decodeError, `handshake message of ${len} bytes`);
			if (this.#hs.length < 4 + len) break;
			const msg = this.#hs.slice(0, 4 + len);
			this.#hs = this.#hs.subarray(4 + len);
			await this.#message(msg);
		}
	}

	/** Keys change after these messages: nothing of the next message may share their record. */
	#noTrailing(what: string): void {
		if (this.#hs.length) fail(ALERT.unexpectedMessage, `data after ${what} in the same record`);
	}

	async #message(m: Bytes): Promise<void> {
		const type = m[0]!;
		switch (this.#state) {
		case "hello":
		case "retried": {
			if (type !== enum_.clientHello) fail(ALERT.unexpectedMessage, `handshake message ${type} instead of a ClientHello`);
			this.#noTrailing("the ClientHello");
			return this.#clientHello(m);
		}
		case "finished": {
			if (type !== enum_.finished) fail(ALERT.unexpectedMessage, `handshake message ${type} instead of Finished`);
			this.#noTrailing("Finished");
			const fk = await expandLabel(this.#hash, this.#clientHs!, "finished", new Uint8Array(0), this.#hash.len);
			const want = await hmac(this.#hash, fk, this.#finishedTranscript!);
			const got = m.subarray(4);
			// Both are public once sent; the comparison need not be constant-time, but it is anyway.
			let diff = got.length ^ want.length;
			for (let i = 0; i < want.length; i++) diff |= want[i]! ^ (got[i] ?? 0);
			if (diff) fail(ALERT.decryptError, "the client's Finished does not verify");
			this.#read = await trafficKeys(this.#hash, this.#suite, this.#clientApp!);
			this.#clientHs = null;
			this.#state = "open";
			this.#openApp();
			return;
		}
		case "open": {
			if (type !== enum_.keyUpdate) fail(ALERT.unexpectedMessage, `handshake message ${type} after the handshake`);
			if (m.length !== 5 || m[4]! > 1) fail(ALERT.decodeError, "KeyUpdate");
			this.#noTrailing("KeyUpdate");
			const next = await expandLabel(this.#hash, this.#read!.secret, "traffic upd", new Uint8Array(0), this.#hash.len);
			this.#read = await trafficKeys(this.#hash, this.#suite, next);
			if (m[4] === 1 && !this.#appEnded) {
				// update_requested: ours (update_not_requested) under the current keys, then
				// the next ones; both queued in the same turn, so no record of the
				// plaintext side falls between them.
				const w = await expandLabel(this.#hash, this.#writeSecret, "traffic upd", new Uint8Array(0), this.#hash.len);
				const keys = await trafficKeys(this.#hash, this.#suite, w);
				if (this.#dead || this.#appEnded) return;
				this.#send(enum_.handshake, handshake(enum_.keyUpdate, u8(0)));
				this.#setWrite(keys);
			}
			return;
		}
		default:
			fail(ALERT.unexpectedMessage, "handshake message in this state");
		}
	}

	/** Keys for records queued after a KeyUpdate of ours (the chain switches #write in order). */
	#pendingWrite: Keys | null = null;

	async #clientHello(m: Bytes): Promise<void> {
		const ch = parseClientHello(m);
		const n = negotiate(ch, this.#o.groups);
		if (typeof n === "string") {
			// The caller checked the first ClientHello; a second one must fit the HelloRetryRequest.
			fail(n.includes("TLS 1.3") ? ALERT.protocolVersion : n.includes("ALPN") ? ALERT.noApplicationProtocol : ALERT.handshakeFailure, n);
		}
		const neg = n as Negotiated;
		if (this.#state === "retried") {
			const first = this.#first!;
			if (!ch.shares.has(this.#retryGroup) || ch.shares.size !== 1) fail(ALERT.illegalParameter, "the second ClientHello's key_share is not the one asked for");
			if (neg.suite !== this.#suite) fail(ALERT.illegalParameter, "the second ClientHello changed the cipher suite");
			if (ch.sessionId.join() !== first.sessionId.join()) fail(ALERT.illegalParameter, "the second ClientHello changed the session id");
			if (ch.earlyData) fail(ALERT.illegalParameter, "early_data after a HelloRetryRequest");
			neg.group = this.#retryGroup;
			neg.retry = false;
		}
		this.#suite = neg.suite;
		this.#hash = hashOf(neg.suite);
		if (ch.earlyData) this.#skipEarly = MAX_EARLY_SKIP;
		if (neg.retry) {
			// HelloRetryRequest: the transcript restarts with a hash of the first ClientHello.
			this.#first = ch;
			this.#retryGroup = neg.group;
			const hrr = this.#serverHello(ch, HRR_RANDOM, neg.suite, u16(neg.group));
			this.#transcript = [handshake(enum_.messageHash, await digest(this.#hash, m)), hrr];
			this.#send(enum_.handshake, hrr);
			this.#compat(ch);
			this.#state = "retried";
			return;
		}
		this.#transcript.push(m);
		await this.#serverFlight(ch, neg);
	}

	#serverHello(ch: ClientHello, random: Uint8Array, suite: number, keyShare: Uint8Array): Bytes {
		const exts = cat([
			u16(43), vec(2, u16(TLS13)),                                // supported_versions
			u16(51), vec(2, keyShare),                                  // key_share
		]);
		return handshake(enum_.serverHello, cat([u16(0x0303), random, vec(1, ch.sessionId), u16(suite), u8(0), vec(2, exts)]));
	}

	/** One ChangeCipherSpec after our first handshake message, when the client is in middlebox-compatibility mode. */
	#compat(ch: ClientHello): void {
		if (this.#compatSent || !ch.sessionId.length) return;
		this.#compatSent = true;
		this.#send(enum_.ccs, u8(1));
	}

	async #ecdhe(group: number, share: Uint8Array): Promise<{ pub: Bytes; secret: Bytes }> {
		if (group === GROUP_X25519) {
			if (share.length !== 32) fail(ALERT.illegalParameter, "x25519 key share length");
			const peer = await crypto.subtle.importKey("raw", share as Bytes, { name: "X25519" }, false, []).catch(() => fail(ALERT.illegalParameter, "bad x25519 key share"));
			const pair = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]) as CryptoKeyPair;
			const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer }, pair.privateKey, 256).catch(() => fail(ALERT.illegalParameter, "x25519 failed")));
			if (secret.every((b) => b === 0)) fail(ALERT.illegalParameter, "x25519 gave the all-zero secret");
			return { pub: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)), secret };
		}
		if (share.length !== 65 || share[0] !== 4) fail(ALERT.illegalParameter, "secp256r1 key share is not an uncompressed point");
		const peer = await crypto.subtle.importKey("raw", share as Bytes, { name: "ECDH", namedCurve: "P-256" }, false, []).catch(() => fail(ALERT.illegalParameter, "bad secp256r1 key share"));
		const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) as CryptoKeyPair;
		const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256));
		return { pub: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)), secret };
	}

	async #serverFlight(ch: ClientHello, neg: Negotiated): Promise<void> {
		const hash = this.#hash;
		const share = ch.shares.get(neg.group)!;
		const [{ pub, secret }, cred] = await Promise.all([this.#ecdhe(neg.group, share), this.#o.credentials()]);
		if (this.#dead) return;
		const sh = this.#serverHello(ch, crypto.getRandomValues(new Uint8Array(32)), neg.suite, cat([u16(neg.group), vec(2, pub)]));
		this.#transcript.push(sh);
		this.#send(enum_.handshake, sh);
		this.#compat(ch);

		const zeros = new Uint8Array(hash.len);
		const emptyHash = await digest(hash, new Uint8Array(0));
		const early = await extract(hash, zeros, zeros);
		const hsSecret = await extract(hash, await expandLabel(hash, early, "derived", emptyHash, hash.len), secret);
		secret.fill(0);
		const th1 = await digest(hash, cat(this.#transcript));
		const cHs = await expandLabel(hash, hsSecret, "c hs traffic", th1, hash.len);
		const sHs = await expandLabel(hash, hsSecret, "s hs traffic", th1, hash.len);
		const master = await extract(hash, await expandLabel(hash, hsSecret, "derived", emptyHash, hash.len), zeros);
		const [cKeys, sKeys] = await Promise.all([trafficKeys(hash, neg.suite, cHs), trafficKeys(hash, neg.suite, sHs)]);
		this.#read = cKeys;
		this.#clientHs = cHs;
		this.#setWrite(sKeys);

		// EncryptedExtensions: server_name acknowledged (empty), ALPN http/1.1 if asked.
		const eeExts: Uint8Array[] = [];
		if (ch.name !== undefined) eeExts.push(u16(0), u16(0));
		if (neg.alpn) eeExts.push(u16(16), vec(2, vec(2, vec(1, enc.encode(ALPN_HTTP11)))));
		const ee = handshake(enum_.encryptedExtensions, vec(2, ...eeExts));
		const cert = handshake(enum_.certificate, cat([u8(0), vec(3, ...cred.chain.map((c) => cat([vec(3, c), u16(0)])))]));
		this.#transcript.push(ee, cert);
		const th2 = await digest(hash, cat(this.#transcript));
		const content = cat([new Uint8Array(64).fill(0x20), enc.encode("TLS 1.3, server CertificateVerify"), u8(0), th2]);
		const sig = ecdsaDer(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cred.key, content)));
		const cv = handshake(enum_.certificateVerify, cat([u16(SIG_ECDSA_P256_SHA256), vec(2, sig)]));
		this.#transcript.push(cv);
		const th3 = await digest(hash, cat(this.#transcript));
		const sfk = await expandLabel(hash, sHs, "finished", new Uint8Array(0), hash.len);
		const fin = handshake(enum_.finished, await hmac(hash, sfk, th3));
		this.#transcript.push(fin);
		if (this.#dead) return;
		this.#send(enum_.handshake, cat([ee, cert, cv, fin]));

		const th4 = await digest(hash, cat(this.#transcript));
		this.#finishedTranscript = th4;
		this.#clientApp = await expandLabel(hash, master, "c ap traffic", th4, hash.len);
		const serverApp = await expandLabel(hash, master, "s ap traffic", th4, hash.len);
		this.#setWrite(await trafficKeys(hash, neg.suite, serverApp));
		this.#transcript = [];
		this.#state = "finished";
	}

	/** Records queued from now on use `k`. */
	#setWrite(k: Keys): void {
		this.#pendingWrite = k;
		this.#writeSecret = k.secret;
	}

	/** The secret of the keys records queued now get (#write may still be an older one on the chain). */
	#writeSecret: Bytes = new Uint8Array(0);

	// Output.

	/** Queue `data` as records of `type` (fragmented), protected with the keys current at this call. */
	#send(type: number, data: Uint8Array): void {
		if (this.#pendingWrite) {
			const k = this.#pendingWrite;
			this.#pendingWrite = null;
			this.#outChain = this.#outChain.then(() => { this.#write = k; });
		}
		for (let o = 0; o < data.length || (o === 0 && !data.length); o += MAX_PLAIN) {
			const part = data.slice(o, o + MAX_PLAIN);
			this.#outQueued += part.length;
			this.#outChain = this.#outChain.then(async () => {
				if (this.#dead) return;
				const k = this.#write;
				let rec: Bytes;
				if (!k || type === enum_.ccs) rec = cat([u8(type, 3, 3), u16(part.length), part]);
				else {
					const seq = k.seq++;
					const inner = cat([part, u8(type)]);
					const header = cat([u8(enum_.data, 3, 3), u16(inner.length + 16)]);
					const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(k, seq), additionalData: header }, k.key, inner));
					rec = cat([header, ct]);
				}
				if (this.#dead) return;
				this.#outQueued -= part.length;
				this.#ev.onData(rec);
				if (this.#backlog && this.#outQueued < OUT_HIGH / 2) {
					this.#backlog = false;
					if (!this.#paused) this.#app?.resume();
				}
			});
			if (!data.length) break;
		}
		this.#outChain = this.#outChain.catch((e: unknown) => this.#kill(e instanceof Error ? e : new Error(String(e))));
		// Encryption is asynchronous: without this, a plaintext side that writes faster than records
		// go out would queue all of it here, out of reach of NetStack's pause().
		if (!this.#backlog && this.#outQueued > OUT_HIGH) {
			this.#backlog = true;
			this.#app?.pause();
		}
	}

	/** After everything queued so far. */
	#after(fn: () => void): void {
		this.#outChain = this.#outChain.then(() => { if (!this.#dead) fn(); });
	}

	#openApp(): void {
		this.#app = this.#o.open({
			onConnect: () => {},
			onData: (b) => {
				if (this.#dead || this.#appEnded) return;
				this.#send(enum_.data, b);
			},
			onEnd: () => {
				if (this.#dead || this.#appEnded) return;
				this.#appEnded = true;
				this.#send(enum_.alert, u8(1, ALERT.closeNotify));
				this.#after(() => this.#ev.onEnd());
			},
			onDrain: () => { if (!this.#dead) this.#ev.onDrain(); },
			onClose: (err) => {
				if (this.#dead) return;
				if (err) {
					this.#o.log?.(`[net] tls ${this.#o.label}: ${err.message}`);
					this.#kill(err);
					return;
				}
				if (!this.#appEnded) {
					this.#appEnded = true;
					this.#send(enum_.alert, u8(1, ALERT.closeNotify));
					this.#after(() => this.#ev.onEnd());
				}
				this.#after(() => { this.#state = "closed"; this.#dead = true; this.#ev.onClose(null); });
			},
		});
		if (this.#paused || this.#backlog) this.#app.pause();
		if (this.#guestEnded) this.#app.end();
	}

	/** A clean end without the plaintext side (during the handshake): FIN after what is queued. */
	#finish(alert: number | null, why: string): void {
		if (this.#state === "closed") return;
		this.#state = "closed";
		this.#o.log?.(`[net] tls ${this.#o.label}: ${why}`);
		if (alert !== null) this.#send(enum_.alert, u8(2, alert));
		this.#app?.destroy();
		this.#after(() => { this.#dead = true; this.#ev.onEnd(); this.#ev.onClose(null); });
	}

	#error(e: unknown): void {
		if (this.#dead || this.#state === "closed") return;
		if (e instanceof TlsAlert) return this.#finish(e.alert, `${e.message} (alert ${e.alert})`);
		this.#o.log?.(`[net] tls ${this.#o.label}: ${(e as Error)?.message ?? e}`);
		this.#finish(ALERT.internalError, "internal error");
	}

	/** A reset. */
	#kill(err: Error): void {
		if (this.#dead) return;
		this.#dead = true;
		this.#state = "closed";
		this.#app?.destroy();
		this.#ev.onClose(err);
	}
}
