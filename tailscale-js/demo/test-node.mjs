// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Minimal Node.js demo: SSH over a plain TCP socket, no terminal UI.
// Node has no WTerm/xterm (they need a DOM); the PTY stdout bytes go
// straight to process.stdout and the keyboard comes from process.stdin.
// The browser demo (main.js) wires the exact same two callbacks to WTerm.
//
//   SSH_HOST=100.81.0.11 SSH_USER=me SSH_PASSWORD=... node demo/node.mjs
//
// For the tailnet variant, wrap a TailscaleTcpStream from
// @unkernel/tailscale/tcp instead of the net.Socket below — connectSshRust()
// only needs a byte stream, it does not care where it comes from.

import { connect } from "node:net";
import { createInterface } from "node:readline";
import { connectSshRust } from "ssh-rs";

const host = process.env.SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.SSH_PORT ?? 22);
const username = process.env.SSH_USER ?? process.env.USER;
const password = process.env.SSH_PASSWORD;
if (!password) throw new Error("set SSH_PASSWORD");

const socket = connect({ host, port, noDelay: true });
await new Promise((resolve, reject) => {
	socket.once("connect", resolve);
	socket.once("error", reject);
});

// Minimal byte-stream adapter: what connectSshRust() requires.
// onTcpData receives bytes FROM the server; write() sends bytes TO it.
const tcp = {
	onTcpData: null,
	onEnd: null,
	onClose: null,
	write: (data) => socket.write(data),
	close: () => socket.end(),
};
socket.on("data", (chunk) => tcp.onTcpData?.(new Uint8Array(chunk)));
socket.on("end", () => tcp.onEnd?.());
socket.on("close", () => tcp.onClose?.());

/**
 * ssh-rs passes the fingerprint as OpenSSH's display form —
 * `"SHA256:<b64> <short type>"` — so `SSH_HOST_KEY` can be given either with
 * or without the type suffix. Normalize to the bare digest for comparison.
 *
 * @param {string} fingerprint fingerprint from ssh-rs, e.g. `SHA256:abc ed25519`
 * @returns {string} the bare `SHA256:<b64>` digest
 */
function bareFingerprint(fingerprint) {
	return fingerprint.replace(/\s+\S+$/, "");
}

// Host keys already trusted this run (bare SHA256 digests). The callback
// must answer synchronously (ssh-rs cannot await it), so the first attempt
// rejects, the error is caught below, the user is asked asynchronously, and
// the connection is retried — the same flow the browser demo uses with
// window.confirm().
const trustedHostKeys = new Set(process.env.SSH_HOST_KEY?.trim() ? [process.env.SSH_HOST_KEY.trim()] : []);
let lastRejectedKey = null;

/**
 * @param {string} fingerprint SHA-256 fingerprint from the server
 * @param {string} algorithm key algorithm, e.g. ed25519
 * @returns {boolean} true when this fingerprint is already trusted
 */
function checkHostKey(fingerprint, algorithm) {
	const bare = bareFingerprint(fingerprint);
	lastRejectedKey = { fingerprint: bare, algorithm };
	return trustedHostKeys.has(bare);
}

/**
 * Ask the user once whether to trust the last rejected host key.
 * Uses readline (async, no shell, works on Windows/macOS/Linux).
 *
 * @returns {Promise<boolean>}
 */
function promptHostKey() {
	const { fingerprint, algorithm } = lastRejectedKey;
	return new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin, output: process.stderr });
		rl.question(`Trust host key ${fingerprint} (${algorithm})? [y/N] `, (answer) => {
			rl.close();
			resolve(["y", "yes"].includes(answer.trim().toLowerCase()));
		});
		rl.once("close", () => resolve(false));
	});
}

if (process.env.SSH_TRUST_HOST_KEY === "1") trustedHostKeys.add("*");

/**
 * Connect once; on an untrusted host key, ask and retry with the trusted
 * fingerprint.
 *
 * @returns {Promise<ReturnType<typeof connectSshRust>>}
 */
async function connectOnce() {
	try {
		return await connectSshRust({
			tcp,
			username,
			password,
			onHostKey: (fingerprint, algorithm) =>
				trustedHostKeys.has("*") || checkHostKey(fingerprint, algorithm),
			// onData = the remote PTY's stdout; Node's "term" is process.stdout.
			onData: (bytes) => process.stdout.write(bytes),
			onDone: () => {
				process.stdout.write("\n[disconnected]\n");
				process.exitCode = 0;
			},
		});
	} catch (error) {
		if (!/host key rejected/.test(error?.message ?? "")) throw error;
		if (trustedHostKeys.has("*") || !lastRejectedKey) throw error;
		const trusted = await promptHostKey();
		if (!trusted) throw error;
		trustedHostKeys.add(lastRejectedKey.fingerprint);
		return connectOnce();
	}
}

const session = await connectOnce();

// stdin raw mode: every keystroke is forwarded verbatim to the SSH session.
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (data) => session.write(data));
process.on("SIGINT", async () => {
	await session.close();
	socket.end();
});
