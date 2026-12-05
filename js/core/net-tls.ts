// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Experimental, off unless used: a NetStack backend wrapper that answers the
// guest's TLS connections to chosen server names itself, with certificates
// from a CA of its own that it installs in the guest, and hands the HTTPS
// requests inside them, decrypted, to the caller's handler, which answers
// them. Every other connection, and those made before the guest trusts the
// CA, reach the inner backend byte for byte.
//
//   tlsIntercept(inner, { intercept: ["api.example.com"], handler: (req) => answer(req) })
//   tlsIntercept(inner, { hosts: ["svc.test"], handler: (req) => new Response("hi") })
//
// Per connection on `ports` (443): accepted at once, the guest's bytes held
// until its ClientHello is in (net-policy.ts's sniffTls), then decided from
// the SNI before any byte goes back: intercepted when the CA is installed,
// the name is one of `hosts` or `intercept` says so, and the ClientHello is
// one this server can answer (TLS 1.3 with its algorithms, ALPN with
// http/1.1: tls-server.ts negotiate()); else passed through, with the held
// bytes replayed to the inner backend once it connects (a failed connect is
// a reset). An intercepted connection is TLS 1.3 here (tls-server.ts), with
// a leaf for the name (tls-cert.ts), and HTTP/1.1 inside (net-fetch.ts
// httpServe(), with request bodies), each request answered by `handler`
// (a throw, a rejection or no Response is a 502).
//
// The guest trusts the CA from attachGuest() on (createKernel() calls it
// once kwtty answers; it needs vsock and inline mode): a script run as root
// writes it to /usr/local/share/ca-certificates/unkernel.crt (the one copy,
// replaced at each install; update-ca-certificates keeps it when it runs)
// and replaces a marked block at the end of ca-certificates.crt, so
// OpenSSL, GnuTLS and everything reading the system bundle trust it (not
// programs that look CAs up by hash links in /etc/ssl/certs only). It
// persists with the root (on a data disk), at most one such CA; with the
// default CA, whose key is non-extractable and only in this process, it is
// of no use once the session ends. /etc/profile.d/kw-ca.sh sets
// NODE_EXTRA_CA_CERTS and REQUESTS_CA_BUNDLE in login shells while that
// file exists. Until the script succeeded nothing is intercepted. `hosts`
// resolve to addresses of 192.0.2.0/24 (TEST-NET-1, one of NetStack's own
// ranges) and are refused until then.

import type { NetBackend, NetConnection, NetConnectionEvents, NetDatagramEvents, NetDatagramSocket, NetGuestExec } from "./net.ts";
import { sniffTls } from "./net-policy.ts";
import { HOP_HEADERS, httpServe, type HttpServeConnection } from "./net-fetch.ts";
import { generateTlsCa, LeafStore, loadTlsCa, type LoadedCa, type TlsCa } from "./tls-cert.ts";
import { TlsServerConnection, negotiate, parseClientHello, serverGroups } from "./tls-server.ts";

/** One connection the guest makes, as `intercept` sees it. */
export interface TlsInterceptInfo {
	/** The ClientHello's server name (lower case, no trailing dot). */
	name: string;
	/** The address the guest connected to. */
	host: string;
	port: number;
}

/** What a handler gets besides the Request: the connection, and the guest's request headers as they came (a browser's Request drops some, e.g. Cookie). */
export interface TlsRequestInfo extends TlsInterceptInfo {
	headers: [string, string][];
}

/** Answers one decrypted request. A throw, a rejection or anything but a Response is answered 502. */
export type TlsInterceptHandler = (req: Request, info: TlsRequestInfo) => Response | Promise<Response>;

export interface TlsInterceptOptions {
	/**
	 * Which server names to intercept: a list (exact names, or "*.example.com"
	 * for the names under it), or a function asked per connection (sync or a
	 * Promise; a throw or rejection passes the connection through). Default:
	 * none, beyond `hosts`.
	 */
	intercept?: readonly string[] | ((info: TlsInterceptInfo) => boolean | Promise<boolean>);
	/** Names only this backend serves (no real host behind them): they resolve to 192.0.2.0/24 and are always intercepted. */
	hosts?: readonly string[];
	/** Answers every intercepted request (required: nothing else answers them). */
	handler: TlsInterceptHandler;
	/**
	 * The CA to sign with; default a new one per tlsIntercept() (generateTlsCa(), its key non-extractable).
	 * The guest keeps the last installed CA on its root (the data disk) after the feature is off: with a CA
	 * whose key outlives the session (this option, or an extractable one), the guest trusts whoever holds that key.
	 */
	ca?: TlsCa;
	/** The ports whose TLS connections can be intercepted; default [443]. */
	ports?: readonly number[];
	/** Install the CA in the guest through attachGuest() (default true). false: interception starts at once, and the caller makes the guest trust certificate(). */
	install?: boolean;
	/** Request bodies up to this many bytes (read in full before the handler runs); default 16 MiB, larger is 413. */
	maxBodyBytes?: number;
	/** Time from connect to a complete ClientHello before the connection is passed through; default 10 s. */
	timeoutMs?: number;
	log?: (msg: string) => void;
}

export interface TlsInterceptStatus {
	/** The guest trusts the CA (or `install: false`): connections are intercepted. */
	armed: boolean;
	/** Why the install failed. */
	error?: string;
	intercepted: number;
	passed: number;
}

/** close() drops every connection and closes the inner backend. */
export interface TlsInterceptBackend extends NetBackend {
	/** The CA certificate (PEM). */
	certificate(): Promise<string>;
	/** Resolves once connections are intercepted (the guest trusts the CA); rejects when the install failed. */
	readonly ready: Promise<void>;
	readonly status: TlsInterceptStatus;
	/**
	 * Environment for programs the host starts itself (spawn(), exec(): no
	 * login shell, so /etc/profile.d does not run) that have trust stores of
	 * their own: NODE_EXTRA_CA_CERTS, REQUESTS_CA_BUNDLE.
	 */
	readonly guestEnv: Readonly<Record<string, string>>;
	close(): void;
}

const LOCAL_BASE = (192 << 24 | 0 << 16 | 2 << 8) >>> 0;
const MAX_HOSTS = 254;
const MAX_HELD = 32 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_BODY = 16 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 120_000;
/** The one place the guest keeps the CA (update-ca-certificates' directory for local CAs), overwritten at each install. */
const CA_FILE = "/usr/local/share/ca-certificates/unkernel.crt";
const BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const GUEST_ENV = { NODE_EXTRA_CA_CERTS: CA_FILE, REQUESTS_CA_BUNDLE: BUNDLE };

const ipStr = (ip: number) => `${ip >>> 24}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;
const normName = (s: string) => s.toLowerCase().replace(/\.$/, "");

function cat(parts: readonly Uint8Array[], total: number): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	const b = new Uint8Array(total);
	let o = 0;
	for (const p of parts) { b.set(p, o); o += p.length; }
	return b;
}

/** The first handshake message (the ClientHello) of a stream of TLS records, once complete. */
function helloMessage(b: Uint8Array): Uint8Array | undefined {
	const parts: Uint8Array[] = [];
	let have = 0;
	for (let off = 0; off + 5 <= b.length && b[off] === 22;) {
		const len = (b[off + 3]! << 8) | b[off + 4]!;
		const body = b.subarray(off + 5, Math.min(off + 5 + len, b.length));
		parts.push(body);
		have += body.length;
		off += 5 + len;
		if (have >= 4) {
			const hs = cat(parts, have);
			const n = 4 + ((hs[1]! << 16) | (hs[2]! << 8) | hs[3]!);
			if (have >= n) return hs.slice(0, n);
		}
	}
	return undefined;
}

// --- the guest's trust ----------------------------------------------------------

/** The profile script (/etc/profile.d/kw-ca.sh): runtimes with trust stores of their own get the CA file while it exists. */
const PROFILE = [
	"# unkernel: written by tlsIntercept() of the unkernel SDK: runtimes with trust stores of",
	`# their own also trust the CA in ${CA_FILE} (the last one the host installed).`,
	`if [ -s ${CA_FILE} ]; then`,
	`\texport NODE_EXTRA_CA_CERTS="\${NODE_EXTRA_CA_CERTS:-${GUEST_ENV.NODE_EXTRA_CA_CERTS}}"`,
	`\texport REQUESTS_CA_BUNDLE="\${REQUESTS_CA_BUNDLE:-${GUEST_ENV.REQUESTS_CA_BUNDLE}}"`,
	"fi",
].join("\n");

/**
 * A bundle without the earlier or the new CA where update-ca-certificates
 * put them (CA_FILE's certificate, unmarked among the others): awk, with the
 * two PEMs in the environment as `old`, `new`. Only run when the bundle has
 * one of them outside our block (busybox awk takes about 0.4 s on Alpine's).
 */
const BUNDLE_FILTER = [
	"/^-----BEGIN CERTIFICATE-----$/ { cert = $0; inc = 1; next }",
	"inc { cert = cert \"\\n\" $0; if (/^-----END CERTIFICATE-----$/) { inc = 0; if (cert != ENVIRON[\"old\"] && cert != ENVIRON[\"new\"]) print cert } next }",
	"{ print }",
].join("\n");

/**
 * The script that makes the guest trust `pem` (idempotent; a later run
 * replaces the CA, so the guest holds at most one): it writes CA_FILE (where
 * update-ca-certificates, run later by the guest or a package, finds it) and
 * replaces a `# kw-ca:` block at the end of the bundle, the same on every
 * image; it never runs update-ca-certificates, whose rehash costs seconds.
 * Nothing is written when the guest has this CA already. Prints "kw-ca: ok"
 * once the bundle holds the CA.
 */
export function installScript(pem: string): string {
	if (!/^[A-Za-z0-9+/=\n -]+$/.test(pem)) throw new Error("tlsIntercept: unexpected characters in the CA's PEM");
	return [
		`f=${CA_FILE} b=${BUNDLE}`,
		"umask 022",
		`pem='${pem.trim()}'`,
		"has() { case \"$(cat \"$1\" 2>/dev/null)\" in *\"$pem\"*) return 0;; esac; return 1; }",
		"if ! has $f || ! has $b; then",
		"\tmkdir -p \"${f%/*}\" \"${b%/*}\" || exit 2",
		"\told=$(cat $f 2>/dev/null)",
		"\tif [ \"$old\" != \"$pem\" ]; then",
		"\t\tprintf '%s\\n' \"$pem\" > $f.kw-new && mv -f $f.kw-new $f || exit 2",
		// update-ca-certificates' link to the file (and its hash link, through it) would now be the new CA under
		// the old one's hash: without it the old hash link leads nowhere, and the tool's next run links and rehashes.
		"\t\trm -f /etc/ssl/certs/unkernel.pem",
		"\tfi",
		"\tn=$b.kw-new",
		"\t{ [ ! -f $b ] || sed '/^# kw-ca: begin/,/^# kw-ca: end/d' $b; } > $n || exit 4",
		"\tk=$(cat $n) x=",
		"\tcase \"$k\" in *\"$pem\"*) x=1;; esac",
		"\t[ -z \"$old\" ] || case \"$k\" in *\"$old\"*) x=1;; esac",
		`\tif [ -n "$x" ]; then old="$old" new="$pem" awk '${BUNDLE_FILTER}' $n > $n.2 && mv -f $n.2 $n || exit 4; fi`,
		"\t{ echo '# kw-ca: begin (unkernel tlsIntercept)'; cat $f; echo '# kw-ca: end'; } >> $n && mv -f $n $b || exit 4",
		"\thas $b || { echo \"kw-ca: $b does not hold the CA\" >&2; exit 5; }",
		"fi",
		"p=/etc/profile.d/kw-ca.sh",
		`want='${PROFILE}'`,
		"if [ -d /etc/profile.d ] && [ \"$(cat $p 2>/dev/null)\" != \"$want\" ]; then printf '%s\\n' \"$want\" > $p || exit 6; fi",
		"echo 'kw-ca: ok'",
	].join("\n");
}

// --- the backend --------------------------------------------------------------

const failure = (status: number, why: string) => new Response(`unkernel tlsIntercept: ${why}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Wrap `inner` (or nothing: then only `hosts` exist) so that TLS
 * connections to the chosen names are answered here, decrypted, by
 * `opts.handler` (see the top of this file). Off unless used; nothing is
 * intercepted before the guest trusts the CA.
 */
export function tlsIntercept(inner: NetBackend | undefined, opts: TlsInterceptOptions): TlsInterceptBackend {
	const handler = opts?.handler;
	if (handler !== undefined && typeof handler !== "function") throw new TypeError("tlsIntercept: handler must be a function");
	if (!handler && (opts?.intercept !== undefined || opts?.hosts !== undefined))
		throw new TypeError("tlsIntercept: intercepting names (intercept, hosts) needs a handler to answer their requests");
	opts ??= {} as TlsInterceptOptions;
	const log = opts.log;
	const ports = new Set(opts.ports ?? [443]);
	const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
	const maxBody = opts.maxBodyBytes ?? MAX_BODY;
	const byName = new Map<string, string>();
	const byIp = new Map<string, string>();
	for (const n of opts.hosts ?? []) {
		if (byName.size >= MAX_HOSTS) throw new Error(`tlsIntercept: more than ${MAX_HOSTS} hosts`);
		const name = normName(n), ip = ipStr(LOCAL_BASE + byName.size + 1);
		byName.set(name, ip);
		byIp.set(ip, name);
	}
	const list = Array.isArray(opts.intercept) ? (opts.intercept as readonly string[]).map(normName) : undefined;
	const pick = typeof opts.intercept === "function" ? opts.intercept : undefined;
	const listed = (name: string) => !!list?.some((p) => p === name || (p.startsWith("*.") && name.endsWith(p.slice(1))));

	const caP: Promise<LoadedCa> = (opts.ca ? loadTlsCa(opts.ca) : generateTlsCa().then(loadTlsCa));
	caP.catch(() => {});
	const leaves = caP.then((ca) => new LeafStore(ca));
	leaves.catch(() => {});
	const status: TlsInterceptStatus = { armed: opts.install === false, intercepted: 0, passed: 0 };
	let ready!: { resolve: () => void; reject: (e: Error) => void };
	const readyP = new Promise<void>((resolve, reject) => { ready = { resolve, reject }; });
	readyP.catch(() => {});
	if (status.armed) ready.resolve();
	let attached = false, closed = false, toldUnarmed = false;
	const installCtl = new AbortController();
	const conns = new Set<() => void>();
	const innerUdp = inner?.udp?.bind(inner);
	const innerPing = inner?.ping?.bind(inner);

	const refusedError = (why: string) => Object.assign(new Error(why), { code: "ECONNREFUSED" });
	const refused = (ev: NetConnectionEvents, why: string): NetConnection => {
		let dead = false;
		queueMicrotask(() => { if (!dead) ev.onClose(refusedError(why)); });
		return { write() {}, end() {}, destroy() { dead = true; }, pause() {}, resume() {}, buffered: 0 };
	};

	async function install(exec: NetGuestExec): Promise<void> {
		try {
			const ca = await caP;
			const t = setTimeout(() => installCtl.abort(), INSTALL_TIMEOUT_MS);
			let r;
			try {
				r = await exec(installScript(ca.pem), installCtl.signal);
			} finally {
				clearTimeout(t);
			}
			if (closed) return;
			if (r.exitCode !== 0 || !r.stdout.includes("kw-ca: ok"))
				throw new Error(`the install script exited ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
			status.armed = true;
			log?.("[net] tls: the guest trusts the CA; intercepting from now on");
			ready.resolve();
		} catch (e) {
			const msg = (e as Error)?.message ?? String(e);
			status.error = msg;
			log?.(`[net] tls: installing the CA in the guest failed, so nothing is intercepted: ${msg}`);
			ready.reject(new Error(`tlsIntercept: installing the CA in the guest failed: ${msg}`));
		}
	}

	/** The plaintext side of an intercepted connection: HTTP/1.1, each request to the handler. */
	function serveHttp(info: TlsInterceptInfo, ev: NetConnectionEvents): HttpServeConnection {
		const origin = `https://${info.name}${info.port === 443 ? "" : `:${info.port}`}`;
		return httpServe(ev, {
			maxBody,
			copyHeaders: "all",
			failStatus: 502,
			url: origin,
			log,
			answer: async (raw, signal) => {
				// An absolute-form target's authority takes the place of Host (RFC 9112 3.2.2): either must be the SNI's name.
				const hostHdr = raw.authority ?? raw.headers.find(([k]) => k === "host")?.[1];
				const what = raw.authority !== undefined ? "request target's host" : "Host header";
				const host = hostHdr === undefined ? undefined : normName(hostHdr.startsWith("[") ? hostHdr : hostHdr.replace(/:\d*$/, ""));
				if (host !== undefined && host !== info.name) return failure(421, `the ${what} (${hostHdr}) is not the TLS server name (${info.name})`);
				if (raw.headers.some(([k, v]) => k === "upgrade" && /websocket/i.test(v)))
					return failure(501, "WebSocket upgrades are not carried on intercepted connections");
				const url = origin + raw.path;
				const headers = new Headers();
				for (const [k, v] of raw.headers) if (!HOP_HEADERS.has(k)) headers.append(k, v);
				let res: unknown;
				try {
					const req = new Request(url, { method: raw.method, headers, signal, ...(raw.body?.length ? { body: raw.body } : {}) });
					res = await handler!(req, { ...info, headers: raw.headers.map(([k, v]) => [k, v]) });
				} catch (e) {
					if (signal.aborted) throw e;
					log?.(`[net] tls ${url}: the handler failed: ${(e as Error)?.message ?? e}`);
					return failure(502, `the handler failed: ${(e as Error)?.message ?? e}`);
				}
				if (res instanceof Response) return res;
				log?.(`[net] tls ${url}: the handler returned no Response`);
				return failure(502, "the handler returned no Response");
			},
		});
	}

	/** An intercept port's connection: held until the ClientHello decides it. */
	function gated(addr: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
		// One of `hosts`, by its address or (a wrapper connecting by name) its name.
		const localName = byIp.get(addr.host) ?? (byName.has(normName(addr.host)) ? normName(addr.host) : undefined);
		let state: "sniff" | "wait" | "open" | "dead" = "sniff";
		let held: Uint8Array[] = [], heldBytes = 0;
		let ended = false, paused = false;
		let conn: NetConnection | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const kill = () => {
			state = "dead";
			clearTimeout(timer);
			conns.delete(abort);
			held = [];
			heldBytes = 0;
		};
		const abort = () => {
			if (state === "dead") return;
			const c = conn;
			kill();
			c?.destroy();
			ev.onClose(new Error("backend closed"));
		};
		conns.add(abort);
		const reset = (why: string) => {
			if (state === "dead") return;
			kill();
			ev.onClose(new Error(why));
		};

		/** intercept, pass (through to inner) or refuse, with why. */
		async function choose(name: string | undefined): Promise<{ how: "intercept" | "pass" | "refuse"; why?: string; name?: string; groups?: number[] }> {
			const nope = (why: string) => ({ how: localName ? "refuse" as const : "pass" as const, why });
			if (!name) return nope("no server name");
			if (localName && name !== localName) return nope(`server name ${name} on ${localName}'s address`);
			if (!status.armed) {
				if (!toldUnarmed) log?.(`[net] tls: ${name}: not intercepted: the guest does not trust the CA (yet)${status.error ? `: ${status.error}` : ""}`);
				toldUnarmed = true;
				return nope("the CA is not installed");
			}
			let want = byName.has(name) || listed(name);
			if (!want && pick) {
				try {
					want = !!await pick({ name, host: addr.host, port: addr.port });
				} catch (e) {
					log?.(`[net] tls: intercept(${name}) failed: ${(e as Error)?.message ?? e}`);
					want = false;
				}
			}
			if (!want) return nope("not chosen");
			const hello = helloMessage(cat(held, heldBytes));
			if (!hello) return nope("no ClientHello");
			let why: string;
			try {
				const groups = await serverGroups();
				const n = negotiate(parseClientHello(hello), groups);
				if (typeof n !== "string") return { how: "intercept", name, groups };
				why = n;
			} catch (e) {
				why = (e as Error)?.message ?? String(e);
			}
			log?.(`[net] tls: ${name}: not intercepted: ${why}`);
			return nope(why);
		}

		function decide(name: string | undefined): void {
			state = "wait";
			clearTimeout(timer);
			void choose(name).then((c) => {
				if (state === "dead") return;
				if (c.how === "refuse") return reset(`tlsIntercept: ${c.why}`);
				if (c.how === "pass") {
					status.passed++;
					if (!inner) return reset("tlsIntercept: no inner backend");
					return connectInner();
				}
				status.intercepted++;
				const info: TlsInterceptInfo = { name: c.name!, host: addr.host, port: addr.port };
				const tev: NetConnectionEvents = {
					onConnect: () => {},
					onData: (d) => ev.onData(d),
					onEnd: () => ev.onEnd(),
					onDrain: () => ev.onDrain(),
					onClose: (err) => { if (state === "dead") return; kill(); ev.onClose(err); },
				};
				conn = new TlsServerConnection(tev, {
					groups: c.groups!,
					credentials: async () => {
						const leaf = await (await leaves).get(info.name);
						return { chain: [leaf.der], key: leaf.key };
					},
					open: (appEv) => serveHttp(info, appEv),
					log,
					label: `${info.name}:${info.port}`,
				});
				replay(true);
			}).catch((e: unknown) => {
				// choose() or a synchronous throw of the inner connect(): a reset, not an unhandled rejection.
				const c = conn;
				reset(`tlsIntercept: ${(e as Error)?.message ?? e}`);
				c?.destroy();
			});
		}

		function connectInner(): void {
			let up = false;
			const c = inner!.connect({ host: addr.host, port: addr.port }, {
				onConnect: () => {
					up = true;
					if (conn && state === "wait") replay();
				},
				onData: (u8) => { if (state === "open") ev.onData(u8); },
				onEnd: () => { if (state === "open") ev.onEnd(); },
				onDrain: () => { if (state === "open") ev.onDrain(); },
				onClose: (err) => {
					if (state === "dead") return;
					const wasOpen = state === "open";
					kill();
					// Accepted already: a failed connect must reach the guest as a reset.
					ev.onClose(!wasOpen && !err ? new Error("connection refused") : err);
				},
			});
			if (state === "dead") return;
			conn = c;
			if (up) replay();
		}

		/** The chosen side gets the held bytes (and a held end and pause). An intercepted one stays on the list close() ends. */
		function replay(local = false): void {
			state = "open";
			if (!local) conns.delete(abort);
			const c = conn!;
			if (paused) c.pause();
			const r = held, had = heldBytes;
			held = [];
			heldBytes = 0;
			for (const b of r) {
				if (state !== "open") return;
				c.write(b);
			}
			if (state !== "open") return;
			if (ended) c.end();
			if (had) ev.onDrain();
		}

		queueMicrotask(() => { if (state !== "dead") ev.onConnect(); });
		timer = setTimeout(() => { if (state === "sniff") decide(undefined); }, timeoutMs);

		return {
			write(u8) {
				if (state === "dead") return;
				if (state === "open") return conn!.write(u8);
				held.push(u8.slice());
				heldBytes += u8.length;
				if (state !== "sniff") return;
				const s = sniffTls(cat(held, heldBytes).subarray(0, MAX_HELD));
				if (s) decide(s.name);
				else if (heldBytes >= MAX_HELD) decide(undefined);
			},
			end() {
				if (state === "dead") return;
				if (state === "open") return conn!.end();
				ended = true;
				if (state === "sniff") decide(undefined);
			},
			destroy() {
				if (state === "dead") return;
				const c = conn;
				kill();
				c?.destroy();
			},
			pause() {
				paused = true;
				if (state === "open") conn!.pause();
			},
			resume() {
				paused = false;
				if (state === "open") conn!.resume();
			},
			get buffered() { return heldBytes + (state === "open" ? conn!.buffered : 0); },
		};
	}

	return {
		connect(addr, ev) {
			const local = byIp.has(addr.host) || byName.has(normName(addr.host));
			if (ports.has(addr.port)) return gated(addr, ev);
			if (local) return refused(ev, `connection refused (tlsIntercept serves ${[...ports].join(", ")} only)`);
			return inner ? inner.connect(addr, ev) : refused(ev, "connection refused");
		},
		...(innerUdp && {
			udp(addr: { host: string; port: number }, ev: NetDatagramEvents): NetDatagramSocket {
				if (byIp.has(addr.host) || byName.has(normName(addr.host))) {
					ev.onClose(refusedError("connection refused"));
					return { send() {}, close() {} };
				}
				return innerUdp(addr, ev);
			},
		}),
		lookup(name) {
			const ip = byName.get(normName(name));
			if (ip) return Promise.resolve([ip]);
			return inner ? inner.lookup(name) : Promise.reject({ code: "ENOTFOUND" });
		},
		...(innerPing && {
			ping: (host: string, timeoutMs: number) => byIp.has(host) ? Promise.resolve(true) : innerPing(host, timeoutMs),
		}),
		attachGuest(exec) {
			inner?.attachGuest?.(exec);
			if (attached || closed || opts.install === false) return;
			attached = true;
			void install(exec);
		},
		certificate: () => caP.then((ca) => ca.pem),
		ready: readyP,
		status,
		guestEnv: GUEST_ENV,
		close() {
			closed = true;
			// The trust was this guest's: an object used again for another guest (which attachGuest() no longer
			// sets up once closed) must not intercept for it.
			if (opts.install !== false) status.armed = false;
			installCtl.abort();
			for (const abort of [...conns]) abort();
			inner?.close?.();
		},
	};
}
