// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Browser demo for the Tailscale client: log in, list the tailnet, ping peers,
// and open an SSH shell over a Tailscale TCP stream. The page is rendered by
// Alpine; all packet, TCP, and terminal objects live outside Alpine's scope.
import { TailscaleClient } from "@unkernel/tailscale";
import { TailscaleTcpStream } from "@unkernel/tailscale/tcp";
import { parseIPv4, parseTCP } from "@unkernel/tailscale/packet";
import { WTerm } from "@wterm/dom";
import "@wterm/dom/css";
import { connectSshRust } from "ssh-rs";

const $ = (id) => document.getElementById(id);
const HOSTKEY_PREFIX = "tailscale-js:host-key:";
const AUTH_KEY_STORAGE = "tailscale-js:auth-key";

let client = null;
const tcpConns = new Map(); // "dstAddr:dport-sport" -> TailscaleTcpStream
let statsTimer = null;

let sshPeer = null;
let sshSession = null;
let sshStarting = false;
let sshAborted = false;
let activeStream = null;
let term = null;
let hostKeyResolve = null;
let pendingHostKey = null;
let lastFilteredLogged = null;

/**
 * Alpine data for the page. The function exposed as `demoApp` wraps this
 * object with `Alpine.reactive()` so mutations made by the networking and SSH
 * code update the page. Runtime objects stay in module scope.
 */
let ui = {
	state: "idle",
	hasClient: false,
	address: "no address",
	derp: "DERP —",
	authKey: readStoredAuthKey(),
	controlURL: "",
	authURL: "",
	authMessage: "",
	peers: [],
	logText: "",

	sshPeerName: "",
	sshPeerAddress: "",
	sshState: "idle",
	sshUser: "root",
	sshPort: "22",
	sshAuth: "password",
	sshFieldsOpen: true,
	sshPass: "",
	sshKey: "",
	sshPassphrase: "",
	hostKeyFingerprint: "",
	sshError: "",

	connect() {
		startTailscale();
	},
	rememberAuthKey() {
		persistAuthKey(ui.authKey);
	},
	disconnect() {
		void stopTailscale();
	},
	ping(peer) {
		pingPeer(peer).catch((error) => log(`ping failed: ${error?.message ?? error}`));
	},
	openSsh(peer) {
		void openSshPanel(peer);
	},
	connectSsh() {
		void startSsh();
	},
	disconnectSsh() {
		void stopSsh();
	},
	closeDialog() {
		void closeSshDialog();
	},
	trustHostKey() {
		settleHostKey(true);
	},
	rejectHostKey() {
		settleHostKey(false);
	},
};

let reactiveUi = null;

/**
 * Alpine evaluates this when it initializes the page. Returning an already
 * reactive object gives the module a single proxy to update later.
 *
 * @returns {typeof ui}
 */
globalThis.demoApp = () => {
	if (!reactiveUi) {
		const alpine = globalThis.Alpine;
		reactiveUi = alpine && typeof alpine.reactive === "function" ? alpine.reactive(ui) : ui;
		ui = reactiveUi;
	}
	return ui;
};

/**
 * Append a timestamped line to the event log.
 *
 * @param {string} message
 * @returns {void}
 */
function log(message) {
	const stamp = new Date().toISOString().slice(11, 19);
	ui.logText += `[${stamp}] ${message}\n`;
	if (ui.logText.length > 80_000) ui.logText = ui.logText.slice(-60_000);
	requestAnimationFrame(() => {
		const el = $("log");
		if (el) el.scrollTop = el.scrollHeight;
	});
}

/**
 * Read a remembered auth key. Storage can be unavailable in private windows.
 *
 * @returns {string}
 */
function readStoredAuthKey() {
	try {
		return localStorage.getItem(AUTH_KEY_STORAGE) ?? "";
	} catch {
		return "";
	}
}

/**
 * Remember an auth key, or remove it when the user chooses interactive login.
 *
 * @param {string} value
 * @returns {void}
 */
function persistAuthKey(value) {
	const authKey = value.trim();
	try {
		if (authKey) localStorage.setItem(AUTH_KEY_STORAGE, authKey);
		else localStorage.removeItem(AUTH_KEY_STORAGE);
	} catch {
		// Storage may be unavailable in private mode.
	}
}

/**
 * @param {number} n
 * @returns {string}
 */
function fmtBytes(n) {
	if (!n) return "0";
	const units = ["B", "K", "M", "G"];
	let value = n;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return value.toFixed(unit ? 1 : 0) + units[unit];
}

/**
 * @param {number | string | null | undefined} value
 * @returns {string}
 */
function fmtTime(value) {
	if (!value) return "—";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString();
}

/**
 * Replace the reactive peer list. Display strings are prepared here so the
 * Alpine template stays declarative and never needs `innerHTML`.
 *
 * @param {unknown} status
 * @returns {void}
 */
function render(status) {
	ui.state = status?.state ?? "idle";
	ui.address = status?.addresses?.[0] ?? "no address";
	const home = status?.derp?.find((region) => region.home);
	ui.derp = home ? `DERP ${home.region}${home.rttMs ? ` · ${Math.round(home.rttMs)}ms` : ""}` : "DERP —";

	if (status?.lastFiltered && status.lastFiltered !== lastFilteredLogged) {
		lastFilteredLogged = status.lastFiltered;
		log(`[tailscale] dropped inbound packet: ${status.lastFiltered}`);
	}

	ui.peers = (status?.peers ?? []).map((peer) => {
		const addresses = peer.addresses ?? [];
		const hasIpv4 = addresses.some((address) => /^100\./.test(address));
		return {
			...peer,
			key: `${peer.name}|${addresses.join(",")}`,
			addressText: addresses.join(", ") || "—",
			onlineText: peer.online === null ? "?" : peer.online ? "yes" : "no",
			onlineClass: peer.online === null ? "off" : peer.online ? "on" : "off",
			handshakeText: fmtTime(peer.lastHandshake),
			bytesText: `${fmtBytes(peer.rxBytes)} / ${fmtBytes(peer.txBytes)}`,
			hasIpv4,
		};
	});
}

/** Send an ICMP echo through the tunnel and wait for the reply. */
async function pingPeer(peer) {
	const dstStr = peer.addresses?.find((address) => /^100\./.test(address));
	if (!dstStr) throw new Error("peer has no 100.x address");
	if (!client) throw new Error("not connected");
	const rtt = await client.ping(dstStr);
	log(`pong from ${dstStr} ${rtt.toFixed(1)} ms`);
	if (client) render(client.status());
}

/** Dispatch an inbound IP packet to ICMP replies or a waiting TCP stream. */
function onPacket(ip) {
	const packet = parseIPv4(ip);
	if (!packet) return;
	if (packet.proto === 6) {
		const segment = parseTCP(packet.payload);
		if (!segment) return;
		const conn = tcpConns.get(`${packet.src}:${segment.sport}-${segment.dport}`);
		conn?.handle(segment);
	}
}

// ---- Tailscale control ----

/**
 * Validate an interactive-login URL before handing it to the template.
 *
 * @param {string} url
 * @returns {void}
 */
function showAuthURL(url) {
	try {
		const target = new URL(url, location.href);
		if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("unsupported URL");
		ui.authURL = target.href;
		ui.authMessage = "";
	} catch {
		ui.authURL = "";
		ui.authMessage = url;
	}
}

/** Create and start the Tailscale node. */
function startTailscale() {
	if (client) return;
	ui.authURL = "";
	ui.authMessage = "";
	persistAuthKey(ui.authKey);
	client = new TailscaleClient({
		hostname: `ts-demo-${Math.random().toString(36).slice(2, 6)}`,
		authKey: ui.authKey.trim() || undefined,
		controlURL: ui.controlURL.trim() || undefined,
		onPacket,
		answerPings: true,
		onStatus: render,
		onAuthURL: showAuthURL,
		log,
	});
	ui.hasClient = true;
	client.start();
	clearInterval(statsTimer);
	statsTimer = setInterval(() => {
		// Packet counters do not trigger onStatus; poll while connected so rx/tx moves.
		if (client) render(client.status());
	}, 1000);
	log("starting…");
}

/** Stop Tailscale and any SSH session that is still open. */
async function stopTailscale() {
	await stopSsh();
	clearInterval(statsTimer);
	statsTimer = null;
	const previous = client;
	client = null;
	ui.hasClient = false;
	try {
		await previous?.close?.();
	} finally {
		ui.authURL = "";
		ui.authMessage = "";
		ui.state = "stopped";
		ui.address = "no address";
		ui.derp = "DERP —";
		ui.peers = [];
		setSshState("idle");
		log("disconnected");
	}
}

// ---- SSH over the tunnel ----

/**
 * @param {string} state
 * @returns {void}
 */
function setSshState(state) {
	ui.sshState = state;
}

/**
 * @param {TailscaleTcpStream} stream
 * @returns {string}
 */
const streamKey = (stream) => `${stream.dstAddr}:${stream.dstPort}-${stream.srcPort}`;

/**
 * Remove a failed attempt from the packet table. The stream is disposed rather
 * than gracefully closed because a rejected SSH handshake cannot be reused.
 *
 * @param {TailscaleTcpStream | null} stream
 * @returns {void}
 */
function disposeStream(stream) {
	if (!stream) return;
	tcpConns.delete(streamKey(stream));
	if (activeStream === stream) activeStream = null;
	try {
		if (!stream.isClosed) stream.dispose();
	} catch {
		// The stream may already have been torn down by EOF.
	}
}

/** Forget a closed SSH stream and return the dialog to a reconnectable state. */
function finishSsh(stream) {
	if (stream && activeStream !== stream) return;
	if (stream) {
		tcpConns.delete(streamKey(stream));
		if (!stream.isClosed) void stream.close().catch((error) => log(`ssh close: ${error?.message ?? error}`));
		if (activeStream === stream) activeStream = null;
	}
	if (sshSession?.stream === stream) sshSession = null;
	if (sshStarting) return;
	ui.sshError = "";
	ui.hostKeyFingerprint = "";
	setSshState("idle");
}

/** Let the browser lay out the modal before WTerm measures it. */
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

/**
 * Create WTerm on first use. Keeping the instance across sessions preserves
 * scrollback and avoids rebuilding the wasm terminal core.
 *
 * @returns {Promise<WTerm>}
 */
async function ensureTerm() {
	if (term) {
		await nextFrame();
		term.fit();
		return term;
	}
	const element = $("term");
	await nextFrame();
	const instance = new WTerm(element, { scrollbackLines: 2000 });
	// WTerm keys -> SSH stdin; SSH stdout (onData in startSsh) -> WTerm.write.
	instance.onData = (data) => {
		const accepted = sshSession?.write(data);
		if (accepted === false) console.warn("ssh: input queue full, keystroke dropped");
	};
	instance.onResize = (cols, rows) => sshSession?.resize(rows, cols);
	await instance.init();
	instance.fit();
	term = instance;
	return term;
}

/**
 * Select a peer and open the native SSH dialog.
 *
 * @param {import("@unkernel/tailscale").TailscalePeerStatus} peer
 * @returns {Promise<void>}
 */
async function openSshPanel(peer) {
	sshPeer = peer;
	ui.sshPeerName = peer.name;
	ui.sshPeerAddress = peer.addresses?.find((address) => /^100\./.test(address)) ?? "";
	ui.sshError = "";
	ui.hostKeyFingerprint = "";
	ui.sshFieldsOpen = true;
	if (!sshSession && !sshStarting) setSshState("idle");

	const dialog = $("ssh-dialog");
	if (!dialog.open) dialog.showModal();
	try {
		await ensureTerm();
	} catch (error) {
		const message = error?.message ?? String(error);
		ui.sshError = message;
		log(`ssh terminal failed: ${message}`);
	}
}

/**
 * Show the host-key fingerprint and wait for Trust/Reject.
 *
 * @param {string} fingerprint
 * @returns {Promise<boolean>}
 */
async function askHostKey(fingerprint) {
	if (hostKeyResolve) {
		const previous = hostKeyResolve;
		hostKeyResolve = null;
		previous(false);
	}
	ui.hostKeyFingerprint = fingerprint;
	requestAnimationFrame(() => $("ssh-dialog")?.querySelector(".hostkey")?.scrollIntoView({ block: "nearest" }));
	return await new Promise((resolve) => {
		hostKeyResolve = resolve;
	});
}

/**
 * @param {boolean} trusted
 * @returns {void}
 */
function settleHostKey(trusted) {
	ui.hostKeyFingerprint = "";
	const resolve = hostKeyResolve;
	hostKeyResolve = null;
	resolve?.(trusted);
}

/** Cancel a pending host-key prompt, for example when the dialog is closed. */
function cancelHostKeyPrompt() {
	pendingHostKey = null;
	settleHostKey(false);
}

/**
 * Open a TCP stream to the selected peer, authenticate with the Rust SSH
 * engine, and attach the shell to the terminal.
 *
 * @returns {Promise<void>}
 */
async function startSsh() {
	if (!client || !sshPeer || sshSession || sshStarting) return;
	const host = sshPeer.addresses?.find((address) => /^100\./.test(address));
	if (!host) {
		ui.sshError = "Peer has no 100.x address.";
		log("ssh: peer has no 100.x address");
		return;
	}

	const username = ui.sshUser.trim();
	const useKey = ui.sshAuth === "key";
	const password = useKey ? "" : ui.sshPass;
	const privateKey = useKey ? ui.sshKey.trim() : "";
	const privateKeyPassphrase = useKey ? ui.sshPassphrase : "";
	const port = Number(ui.sshPort) || 22;
	if (!username || (!password && !privateKey)) {
		ui.sshError = "User and credential are required.";
		log("ssh: user and credential required");
		return;
	}

	pendingHostKey = null;
	sshStarting = true;
	sshAborted = false;
	ui.sshError = "";
	ui.hostKeyFingerprint = "";
	ui.sshFieldsOpen = false;
	setSshState("connecting");

	let terminal = null;
	try {
		terminal = await ensureTerm();
		for (;;) {
			setSshState("connecting");
			terminal.write(`\x1b[2mconnecting to ${username}@${host}:${port}…\x1b[0m\r\n`);
			const attempt = new TailscaleTcpStream(client, host, port);
			attempt.trafficLog = (message) => log(`tcp ${message}`);
			activeStream = attempt;
			tcpConns.set(streamKey(attempt), attempt);
			try {
				await attempt.open();
				sshSession = await connectSshRust({
					tcp: attempt,
					username,
					password,
					privateKey,
					privateKeyPassphrase,
					cols: terminal.cols || 80,
					rows: terminal.rows || 24,
					connectTimeoutMs: 15_000,
					onHostKey: (fingerprint) => {
						const storageKey = `${HOSTKEY_PREFIX}${host}:${port}`;
						try {
							if (localStorage.getItem(storageKey) === fingerprint) return true;
						} catch {
							// Storage may be unavailable in private mode.
						}
						pendingHostKey = { storageKey, fingerprint };
						return false;
					},
					onData: (bytes) => terminal.write(bytes),
					onError: (message) => log(`ssh: ${message}`),
					onConnected: () => log("ssh: connected"),
					onDone: () => {
						log("ssh: session ended");
						finishSsh(attempt);
					},
				});
				setSshState("shell");
				ui.sshPass = "";
				ui.sshPassphrase = "";
				terminal.focus();
				return;
			} catch (error) {
				const message = error?.message ?? String(error);
				if (sshAborted) {
					disposeStream(attempt);
					sshSession = null;
					return;
				}
				if (/host key rejected/.test(message) && pendingHostKey) {
					const hostKey = pendingHostKey;
					pendingHostKey = null;
					disposeStream(attempt);
					setSshState("host-key");
					const trusted = await askHostKey(hostKey.fingerprint);
					if (sshAborted) return;
					if (trusted) {
						try {
							localStorage.setItem(hostKey.storageKey, hostKey.fingerprint);
						} catch (err) {
							log(`ssh: could not persist host key: ${err?.message ?? err}`);
						}
						continue;
					}
					ui.sshError = "Host key rejected.";
					ui.sshFieldsOpen = true;
					setSshState("error");
					terminal.write("\x1b[31mhost key rejected\x1b[0m\r\n");
					return;
				}
				console.error("ssh start failed", error);
				disposeStream(attempt);
				sshSession = null;
				ui.sshError = message;
				ui.sshFieldsOpen = true;
				setSshState("error");
				log(`ssh failed: ${message}`);
				terminal.write(`\x1b[31mssh failed: ${message}\x1b[0m\r\n`);
				return;
			}
		}
	} catch (error) {
		if (sshAborted) {
			disposeStream(activeStream);
			sshSession = null;
			return;
		}
		const message = error?.message ?? String(error);
		disposeStream(activeStream);
		sshSession = null;
		ui.sshError = message;
		ui.sshFieldsOpen = true;
		setSshState("error");
		log(`ssh failed: ${message}`);
		terminal?.write(`\x1b[31mssh failed: ${message}\x1b[0m\r\n`);
	} finally {
		sshStarting = false;
		if (sshAborted) {
			ui.hostKeyFingerprint = "";
			setSshState("idle");
		}
	}
}

/**
 * Close the active SSH session and TCP stream, leaving the dialog and its
 * scrollback available for a reconnect.
 *
 * @returns {Promise<void>}
 */
async function stopSsh() {
	sshAborted = sshStarting && !sshSession;
	cancelHostKeyPrompt();
	const session = sshSession;
	const stream = session?.stream ?? activeStream;
	sshSession = null;
	if (activeStream === stream) activeStream = null;
	if (stream) tcpConns.delete(streamKey(stream));
	if (session) {
		try {
			await session.close();
		} catch (error) {
			log(`ssh close: ${error?.message ?? error}`);
		}
	}
	if (stream && !stream.isClosed) {
		try {
			await stream.close();
		} catch (error) {
			log(`ssh close: ${error?.message ?? error}`);
		}
	}
	term?.write("\r\n\x1b[2m[disconnected]\x1b[0m\r\n");
	ui.hostKeyFingerprint = "";
	ui.sshError = "";
	ui.sshFieldsOpen = true;
	setSshState("idle");
}

/** Disconnect and close the native modal. */
async function closeSshDialog() {
	const dialog = $("ssh-dialog");
	if (dialog?.open) dialog.close();
	await stopSsh();
	sshPeer = null;
	ui.sshPeerName = "";
	ui.sshPeerAddress = "";
}

log("demo ready — set an auth key (or connect for an interactive login URL)");
