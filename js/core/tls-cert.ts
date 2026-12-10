// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// X.509 for tlsIntercept() (net-tls.ts): a minimal DER encoder and reader,
// an ECDSA P-256 certificate authority (generated, or the caller's), and
// leaf certificates per server name signed by it, all on WebCrypto.
//
//   CA:   self-signed, CA:TRUE pathLen 0, keyCertSign + cRLSign, subject
//         O=unkernel, CN=unkernel local CA <id>; its private key
//         non-extractable unless asked for.
//   Leaf: subjectAltName dNSName NAME (CN NAME when it fits in 64
//         characters), CA:FALSE, digitalSignature, serverAuth, valid from an
//         hour ago for LEAF_DAYS days (never past the CA), one P-256 key per
//         store, cached per name until a day before it expires.

const enc = new TextEncoder();

export type Bytes = Uint8Array<ArrayBuffer>;

function cat(parts: readonly Uint8Array[]): Bytes {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

// --- DER encoding -----------------------------------------------------------

function derLen(n: number): number[] {
	if (n < 0x80) return [n];
	const b: number[] = [];
	for (; n > 0; n = Math.floor(n / 256)) b.unshift(n & 255);
	return [0x80 | b.length, ...b];
}

function tlv(tag: number, ...parts: Uint8Array[]): Bytes {
	const body = cat(parts);
	return cat([Uint8Array.from([tag, ...derLen(body.length)]), body]);
}

const seq = (...p: Uint8Array[]) => tlv(0x30, ...p);
const set = (...p: Uint8Array[]) => tlv(0x31, ...p);
const explicit = (n: number, ...p: Uint8Array[]) => tlv(0xa0 | n, ...p);
const utf8 = (s: string) => tlv(0x0c, enc.encode(s));
const octets = (b: Uint8Array) => tlv(0x04, b);
const bits = (b: Uint8Array, unused = 0) => tlv(0x03, Uint8Array.of(unused), b);
const TRUE = Uint8Array.of(0x01, 0x01, 0xff);

/** A non-negative INTEGER from big-endian magnitude bytes (minimal: leading zeros dropped, a 0 added before a high bit). */
function uint(b: Uint8Array): Bytes {
	let i = 0;
	while (i < b.length - 1 && b[i] === 0) i++;
	const m = b.subarray(i);
	return tlv(0x02, m[0]! & 0x80 ? Uint8Array.of(0, ...m) : m);
}

function oid(s: string): Bytes {
	const p = s.split(".").map(Number);
	const out = [40 * p[0]! + p[1]!];
	for (const v of p.slice(2)) {
		const b = [v & 0x7f];
		for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) b.unshift(0x80 | (x & 0x7f));
		out.push(...b);
	}
	return tlv(0x06, Uint8Array.from(out));
}

/** UTCTime until 2049, GeneralizedTime after (RFC 5280 4.1.2.5). */
function time(d: Date): Bytes {
	const iso = d.toISOString();                                   // YYYY-MM-DDTHH:MM:SS.sssZ
	const s = iso.slice(0, 19).replace(/[-:T]/g, "") + "Z";        // YYYYMMDDHHMMSSZ
	return d.getUTCFullYear() < 2050 ? tlv(0x17, enc.encode(s.slice(2))) : tlv(0x18, enc.encode(s));
}

const OID = {
	ecdsaSha256: "1.2.840.10045.4.3.2",
	ecPublicKey: "1.2.840.10045.2.1",
	p256: "1.2.840.10045.3.1.7",
	cn: "2.5.4.3",
	o: "2.5.4.10",
	ski: "2.5.29.14",
	keyUsage: "2.5.29.15",
	san: "2.5.29.17",
	basicConstraints: "2.5.29.19",
	aki: "2.5.29.35",
	eku: "2.5.29.37",
	serverAuth: "1.3.6.1.5.5.7.3.1",
};

const ALG_ECDSA_SHA256 = () => seq(oid(OID.ecdsaSha256));

function ext(id: string, critical: boolean, value: Uint8Array): Bytes {
	return critical ? seq(oid(id), TRUE, octets(value)) : seq(oid(id), octets(value));
}

function name(cn: string | undefined, o?: string): Bytes {
	const rdns: Uint8Array[] = [];
	if (o) rdns.push(set(seq(oid(OID.o), utf8(o))));
	if (cn) rdns.push(set(seq(oid(OID.cn), utf8(cn))));
	return seq(...rdns);
}

/** WebCrypto's ECDSA signature (r || s, IEEE P1363) as the DER Ecdsa-Sig-Value X.509 and TLS carry. */
export function ecdsaDer(raw: Uint8Array): Bytes {
	const h = raw.length / 2;
	return seq(uint(raw.subarray(0, h)), uint(raw.subarray(h)));
}

async function sign(key: CryptoKey, data: Uint8Array): Promise<Bytes> {
	const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data as Bytes));
	return ecdsaDer(raw);
}

// --- DER reading ------------------------------------------------------------

interface Tlv { tag: number; start: number; body: number; end: number }

function readTlv(b: Uint8Array, at: number, limit = b.length): Tlv {
	if (at + 2 > limit) throw new Error("truncated DER");
	const tag = b[at]!;
	let len = b[at + 1]!, body = at + 2;
	if (len & 0x80) {
		const n = len & 0x7f;
		if (!n || n > 4 || body + n > limit) throw new Error("bad DER length");
		len = 0;
		for (let i = 0; i < n; i++) len = len * 256 + b[body + i]!;
		body += n;
	}
	if (body + len > limit) throw new Error("truncated DER");
	return { tag, start: at, body, end: body + len };
}

/** The elements of a constructed TLV. */
function children(b: Uint8Array, t: Tlv): Tlv[] {
	const out: Tlv[] = [];
	for (let p = t.body; p < t.end;) {
		const c = readTlv(b, p, t.end);
		out.push(c);
		p = c.end;
	}
	return out;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function oidString(b: Uint8Array, t: Tlv): string {
	const v = b.subarray(t.body, t.end);
	const out = [Math.floor(v[0]! / 40), v[0]! % 40];
	let x = 0;
	for (const c of v.subarray(1)) {
		x = x * 128 + (c & 0x7f);
		if (!(c & 0x80)) { out.push(x); x = 0; }
	}
	return out.join(".");
}

// --- PEM --------------------------------------------------------------------

export function toPem(der: Uint8Array, label = "CERTIFICATE"): string {
	let s = "";
	for (let i = 0; i < der.length; i += 0x8000) s += String.fromCharCode(...der.subarray(i, i + 0x8000));
	const b64 = btoa(s).replace(/.{1,64}/g, "$&\n");
	return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
}

/** The first PEM block with `label` (DER passes through). */
export function fromPem(pem: string | Uint8Array, label: string): Bytes {
	if (typeof pem !== "string") return new Uint8Array(pem);
	const m = new RegExp(`-----BEGIN ${label}-----([^-]*)-----END ${label}-----`).exec(pem);
	if (!m) throw new Error(`no PEM block "${label}"`);
	return Uint8Array.from(atob(m[1]!.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
}

// --- the CA -----------------------------------------------------------------

/** A certificate authority: its certificate (PEM, or DER bytes) and its ECDSA P-256 private key (a CryptoKey that can sign, or PKCS#8 as PEM or DER). */
export interface TlsCa {
	cert: string | Uint8Array;
	key: CryptoKey | string | Uint8Array;
}

/** A generated CA: the certificate as PEM and the private key (non-extractable unless `extractable`). */
export interface GeneratedTlsCa extends TlsCa {
	cert: string;
	key: CryptoKey;
}

export interface GenerateTlsCaOptions {
	/** Appended to the CN "unkernel local CA"; default a random hex id, so that two CAs are told apart. */
	id?: string;
	/** Validity in days from an hour ago; default 365. */
	days?: number;
	/** Whether the private key can be exported (to store it as PKCS#8); default false. A CryptoKey can also be kept in IndexedDB as it is. */
	extractable?: boolean;
}

const DAY = 86_400_000;
export const LEAF_DAYS = 7;

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function serial(): Bytes {
	const s = randomBytes(16);
	s[0] = (s[0]! & 0x7f) | 0x40;                                  // positive, 16 bytes
	return uint(s);
}

/** SHA-1 of the subjectPublicKey bits of an SPKI (RFC 5280 4.2.1.2 method 1): the key identifier. */
async function keyId(spki: Uint8Array): Promise<Bytes> {
	const top = readTlv(spki, 0);
	const [, key] = children(spki, top);
	if (!key || key.tag !== 0x03) throw new Error("bad SubjectPublicKeyInfo");
	return new Uint8Array(await crypto.subtle.digest("SHA-1", spki.slice(key.body + 1, key.end)));
}

async function certificate(o: {
	issuer: Uint8Array; subject: Uint8Array; spki: Uint8Array; notBefore: Date; notAfter: Date;
	exts: Uint8Array[]; key: CryptoKey;
}): Promise<Bytes> {
	const tbs = seq(
		explicit(0, uint(Uint8Array.of(2))),
		serial(),
		ALG_ECDSA_SHA256(),
		o.issuer,
		seq(time(o.notBefore), time(o.notAfter)),
		o.subject,
		o.spki,
		explicit(3, seq(...o.exts)),
	);
	return seq(tbs, ALG_ECDSA_SHA256(), bits(await sign(o.key, tbs)));
}

/** A new self-signed ECDSA P-256 CA. */
export async function generateTlsCa(opts: GenerateTlsCaOptions = {}): Promise<GeneratedTlsCa> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, opts.extractable ?? false, ["sign", "verify"]) as CryptoKeyPair;
	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
	const ski = await keyId(spki);
	const id = opts.id ?? hex(randomBytes(4));
	const subject = name(`unkernel local CA ${id}`.trim(), "unkernel");
	const now = Date.now();
	const der = await certificate({
		issuer: subject, subject, spki,
		notBefore: new Date(now - 3_600_000), notAfter: new Date(now + (opts.days ?? 365) * DAY),
		exts: [
			ext(OID.basicConstraints, true, seq(TRUE, uint(Uint8Array.of(0)))),
			ext(OID.keyUsage, true, bits(Uint8Array.of(0x06), 1)),   // keyCertSign, cRLSign
			ext(OID.ski, false, octets(ski)),
		],
		key: pair.privateKey,
	});
	return { cert: toPem(der), key: pair.privateKey };
}

/** What a leaf needs of its CA. */
export interface LoadedCa {
	der: Bytes;
	pem: string;
	subject: Bytes;
	keyId: Bytes;
	notAfter: Date;
	key: CryptoKey;
}

function parseTime(b: Uint8Array, t: Tlv): Date {
	const s = new TextDecoder("latin1").decode(b.subarray(t.body, t.end));
	const full = t.tag === 0x17 ? (Number(s.slice(0, 2)) < 50 ? "20" : "19") + s : s;
	const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(full);
	if (!m) throw new Error(`unsupported certificate time ${s}`);
	return new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
}

/** Check and load a CA: an ECDSA P-256 certificate and the private key that matches it. */
export async function loadTlsCa(ca: TlsCa): Promise<LoadedCa> {
	const der = fromPem(ca.cert, "CERTIFICATE");
	const cert = readTlv(der, 0);
	const [tbsT] = children(der, cert);
	if (!tbsT) throw new Error("bad certificate");
	const f = children(der, tbsT);
	const v = f[0]?.tag === 0xa0 ? 1 : 0;                          // [0] version
	const subjectT = f[v + 4], spkiT = f[v + 5], validity = f[v + 3];
	if (!subjectT || !spkiT || !validity) throw new Error("bad certificate");
	const spki = der.subarray(spkiT.start, spkiT.end);
	const [algT] = children(der, spkiT);
	const alg = algT ? children(der, algT).map((t) => t.tag === 0x06 ? oidString(der, t) : "") : [];
	if (alg[0] !== OID.ecPublicKey || alg[1] !== OID.p256) throw new Error("tlsIntercept: the CA's key must be ECDSA P-256");
	let ski: Bytes | undefined, isCa = false;
	const extsT = f.find((t) => t.tag === 0xa3);
	if (extsT) {
		const [list] = children(der, extsT);
		for (const e of list ? children(der, list) : []) {
			const [idT, ...rest] = children(der, e);
			const id = idT && oidString(der, idT);
			if (id !== OID.ski && id !== OID.basicConstraints) continue;
			const val = rest[rest.length - 1]!;                          // extnValue: an OCTET STRING holding the value
			const inner = readTlv(der, val.body, val.end);
			if (id === OID.ski) ski = der.slice(inner.body, inner.end);
			else {
				const [cA] = children(der, inner);                       // BasicConstraints ::= SEQUENCE { cA BOOLEAN DEFAULT FALSE, ... }
				isCa = cA?.tag === 0x01 && der[cA.body] !== 0;
			}
		}
	}
	// Clients refuse a chain whose root is no CA or out of its validity: say so here instead.
	if (!isCa) throw new Error("tlsIntercept: the CA certificate is not a CA (basicConstraints cA is not set)");
	const [notBeforeT, notAfterT] = children(der, validity);
	const now = Date.now();
	if (notAfterT && parseTime(der, notAfterT).getTime() <= now) throw new Error(`tlsIntercept: the CA certificate expired on ${parseTime(der, notAfterT).toISOString()}`);
	if (notBeforeT && parseTime(der, notBeforeT).getTime() > now) throw new Error(`tlsIntercept: the CA certificate is not valid before ${parseTime(der, notBeforeT).toISOString()}`);
	const key = ca.key instanceof CryptoKey ? ca.key
		: await crypto.subtle.importKey("pkcs8", fromPem(ca.key, "PRIVATE KEY"), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	// The key must be the certificate's: sign and verify a probe.
	const pub = await crypto.subtle.importKey("spki", spki as Bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
	const probe = randomBytes(32);
	const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, probe).catch((e: unknown) => {
		throw new Error(`tlsIntercept: the CA key cannot sign (an ECDSA P-256 private key with the "sign" usage is needed): ${(e as Error)?.message ?? e}`);
	});
	if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, probe)) throw new Error("tlsIntercept: the CA key does not match its certificate");
	return {
		der, pem: toPem(der),
		subject: der.slice(subjectT.start, subjectT.end),
		keyId: ski ?? await keyId(spki),
		notAfter: notAfterT ? parseTime(der, notAfterT) : new Date(Date.now() + 365 * DAY),
		key,
	};
}

/** A leaf certificate (DER) and its key. */
export interface Leaf {
	der: Bytes;
	key: CryptoKey;
	notAfter: number;
}

/** Leaf certificates per server name, signed by one CA and sharing one key. */
export class LeafStore {
	readonly ca: LoadedCa;
	#key: Promise<{ key: CryptoKey; spki: Bytes; id: Bytes }> | undefined;
	#leaves = new Map<string, Promise<Leaf>>();
	static readonly MAX = 1024;

	constructor(ca: LoadedCa) {
		this.ca = ca;
	}

	#pair() {
		return (this.#key ??= (async () => {
			const p = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]) as CryptoKeyPair;
			const spki = new Uint8Array(await crypto.subtle.exportKey("spki", p.publicKey));
			return { key: p.privateKey, spki, id: await keyId(spki) };
		})());
	}

	/** The leaf for `host` (a lower-case DNS name), made on first use and again a day before it expires. */
	get(host: string): Promise<Leaf> {
		const have = this.#leaves.get(host);
		if (have) {
			this.#leaves.delete(host);                                  // most recently used last
			this.#leaves.set(host, have);
			return have.then((l) => (l.notAfter - Date.now() > DAY ? l : this.#make(host)), () => this.#make(host));
		}
		return this.#make(host);
	}

	#make(host: string): Promise<Leaf> {
		const p = (async (): Promise<Leaf> => {
			const { key, spki, id } = await this.#pair();
			const now = Date.now();
			const notAfter = Math.min(now + LEAF_DAYS * DAY, this.ca.notAfter.getTime());
			const der = await certificate({
				issuer: this.ca.subject, subject: name(host.length <= 64 ? host : undefined), spki,
				notBefore: new Date(now - 3_600_000), notAfter: new Date(notAfter),
				exts: [
					ext(OID.basicConstraints, true, seq()),
					ext(OID.keyUsage, true, bits(Uint8Array.of(0x80), 7)),   // digitalSignature
					ext(OID.eku, false, seq(oid(OID.serverAuth))),
					ext(OID.san, host.length > 64, seq(tlv(0x82, enc.encode(host)))),
					ext(OID.ski, false, octets(id)),
					ext(OID.aki, false, seq(tlv(0x80, this.ca.keyId))),
				],
				key: this.ca.key,
			});
			return { der, key, notAfter };
		})();
		this.#leaves.set(host, p);
		p.catch(() => { if (this.#leaves.get(host) === p) this.#leaves.delete(host); });
		if (this.#leaves.size > LeafStore.MAX) this.#leaves.delete(this.#leaves.keys().next().value!);
		return p;
	}
}
