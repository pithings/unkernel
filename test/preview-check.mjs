#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
// The guest preview (servePreview(), js/web/preview-sw.js) in headless
// Chromium, without a kernel: a cross-origin isolated page on
// http://localhost:<port>/ runs servePreview() on the SDK's sources (types
// stripped on the fly) with a stand-in guest whose connect() is a WebSocket
// to this script, which bridges it to a local "guest" server (HTTP and a
// WebSocket echo, which the page addresses as port 9: the browser itself
// refuses that port, so only the preview reaches it). Checks:
//
//   1  an iframe on preview.url() loads the guest's page through the
//      service worker, with its root-relative stylesheet
//   2  the page's WebSockets (root-relative, ws://localhost:<port>, the
//      preview URL) echo through the shim, and an other host's does not
//      take the shim's way; its form POST reaches the guest with the
//      guest's own Origin
//   3  the preview URL in a tab of its own works while the page is open
//   4  after preview.close() the iframe's reload gets the 502 page
//
//   node test/preview-check.mjs [--port N] [--chrome BIN] [--verbose]
//
// Exit 0 when every check passed, 1 on a failure, 2 when it could not run.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { connect as tcpConnect } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPage, opt, sleep, verbose } from "../web/test/lib.mjs";
import { acceptWebSocket } from "./ws-server.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(opt("port", "8094"));
/**
 * The guest's port as the page sees it (discard, a port browsers refuse, so
 * only the preview reaches the guest); the bridge maps it to the server's.
 */
const guestPort = 9;
const ISOLATION = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "same-origin" };

const HARNESS = `<!doctype html><meta charset="utf-8"><title>preview check</title>
<iframe id="f" style="width:600px;height:300px"></iframe>
<script type="module">
import { fetchOver } from "/js/core/http.ts";
import { servePreview } from "/js/web/preview.ts";
// The guest's loopback: a WebSocket to the check script, which connects to the guest's server.
function connect(port) {
	const ws = new WebSocket("ws://" + location.host + "/tcp?port=" + port);
	ws.binaryType = "arraybuffer";
	return new Promise((resolve, reject) => {
		ws.onerror = () => reject(new Error("connect failed"));
		ws.onopen = () => resolve({
			readable: new ReadableStream({
				start(c) { ws.onmessage = (e) => c.enqueue(new Uint8Array(e.data)); ws.onclose = () => { try { c.close(); } catch {} }; },
				cancel() { ws.close(); },
			}),
			writable: new WritableStream({ write(chunk) { ws.send(chunk); }, abort() { ws.close(); } }),
		});
	});
}
const vm = { fetch: (u, i) => fetchOver((p) => connect(p), u, i), connect: (p) => connect(p) };
window.preview = servePreview(vm, { serviceWorker: "/preview-sw.js" });
await window.preview.ready();
window.ready = true;
</script>`;

// The guest's page: a stylesheet by a root-relative URL, and WebSockets three ways.
const GUEST_PAGE = (g) => `<!doctype html><meta charset="utf-8"><title>guest</title>
<link rel="stylesheet" href="/style.css"><p id="p">guest page</p>
<script>
const echo = (url) => new Promise((resolve) => {
	const ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	ws.onopen = () => ws.send("hi " + url);
	ws.onmessage = (e) => { resolve(new TextDecoder().decode(e.data)); ws.close(); };
	ws.onerror = () => resolve("error " + url);
});
const local = "ws://localhost:${g}/ws";
const own = new URL("ws", location.href).href.replace(/^http/, "ws");
window.results = Promise.all([echo("/ws"), echo(local), echo(own)]);
window.done = true;
window.other = new WebSocket("ws://127.0.0.2:9/").constructor === WebSocket;
// A form's navigation: Chromium shows the worker its Origin (not a subresource fetch()'s).
window.origin_ = new Promise((resolve) => {
	const frame = document.createElement("iframe");
	frame.name = "post";
	document.body.append(frame);
	const form = Object.assign(document.createElement("form"), { method: "POST", action: "origin", target: "post" });
	document.body.append(form);
	frame.onload = () => { if (frame.contentWindow.location.pathname.endsWith("/origin")) resolve(frame.contentDocument.body.innerText); };
	form.submit();
});
</script>`;

const guest = createServer((req, res) => {
	if (req.url === "/origin") { res.writeHead(200, { "content-type": "text/plain" }); res.end(req.headers.origin ?? "none"); return; }
	if (req.url === "/style.css") { res.writeHead(200, { "content-type": "text/css" }); res.end("#p { color: rgb(1, 2, 3); }"); return; }
	if (req.url === "/" || req.url === "/index.html") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(GUEST_PAGE(guestPort)); return; }
	res.writeHead(404, { "content-type": "text/plain" });
	res.end("not found");
});
guest.on("upgrade", (req, socket, head) => {
	const ws = acceptWebSocket(req, socket, head, (msg) => ws.send(Buffer.from(`echo ${msg}`)), () => {});
});

const page = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://x");
	try {
		if (url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", HARNESS);
		if (url.pathname === "/preview-sw.js") return send(res, 200, "text/javascript", await readFile(path.join(root, "js/web/preview-sw.js")), { "cache-control": "no-cache" });
		if (url.pathname.startsWith("/js/") && url.pathname.endsWith(".ts")) {
			const file = path.join(root, path.normalize(url.pathname));
			if (!file.startsWith(path.join(root, "js") + path.sep)) return send(res, 403, "text/plain", "outside js/");
			return send(res, 200, "text/javascript", stripTypeScriptTypes(await readFile(file, "utf8")));
		}
		// What the server answers when the worker did not (a shift-reload, a closed preview's leftovers).
		if (url.pathname.startsWith("/vm/")) return send(res, 503, "text/plain", "preview: from the server");
		send(res, 404, "text/plain", "not found");
	} catch (e) {
		send(res, 500, "text/plain", String(e));
	}
});
// The stand-in guest's connect(): bytes between a WebSocket and a TCP connection.
page.on("upgrade", (req, socket, head) => {
	// The guest's server only, and only for this page.
	const target = Number(new URL(req.url ?? "/", "http://x").searchParams.get("port"));
	if (target !== guestPort || req.headers.origin !== `http://localhost:${port}`) { socket.destroy(); return; }
	const tcp = tcpConnect(guestReal, "127.0.0.1");
	const ws = acceptWebSocket(req, socket, head, (msg) => tcp.write(msg), () => tcp.end());
	tcp.on("data", (d) => ws.send(d));
	tcp.on("end", () => ws.close());
	tcp.on("error", () => ws.close(1011));
	socket.on("close", () => tcp.destroy());
});

function send(res, status, type, body, extra = {}) {
	res.writeHead(status, { "content-type": type, ...ISOLATION, ...extra });
	res.end(body);
}

let guestReal = 0;
let failures = 0;
const check = (ok, what, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && detail ? `: ${detail}` : ""}`);
	if (!ok) failures++;
};

let browser, started = false;
try {
	await new Promise((r, j) => { guest.once("error", j); guest.listen(0, "127.0.0.1", r); });
	guestReal = guest.address().port;
	await new Promise((r, j) => { page.once("error", j); page.listen(port, "127.0.0.1", r); });
	browser = await openPage("preview");
	started = true; // from here a failure is the preview's
	await browser.send("Page.navigate", { url: `http://localhost:${port}/` });
	await browser.waitFor("window.ready === true", "the preview's service worker", 20000);
	const url = await browser.evaluate(`preview.url(${guestPort}, "/")`);
	await browser.evaluate(`document.getElementById("f").src = ${JSON.stringify(url)}`);
	await browser.waitFor(`document.getElementById("f").contentWindow?.done === true && document.getElementById("f").contentDocument?.readyState === "complete"`, "the guest page in the iframe", 20000);

	const frame = (expr) => browser.evaluate(`(async () => { const w = document.getElementById("f").contentWindow; return ${expr}; })()`);
	check(await frame(`w.getComputedStyle(w.document.getElementById("p")).color`) === "rgb(1, 2, 3)", "1 the guest page loads in an iframe, with its root-relative stylesheet");
	const shimmed = await frame(`[...w.document.scripts].some((s) => s.src.includes("preview-sw.js?unkernel-ws="))`);
	check(shimmed, "1 the document carries the WebSocket shim");
	const results = await frame("Promise.race([w.results, new Promise((r) => setTimeout(() => r('timeout'), 10000))])");
	const want = (u) => `echo hi ${u}`;
	const own = `ws://localhost:${port}${url}ws`;
	check(JSON.stringify(results) === JSON.stringify([want("/ws"), want(`ws://localhost:${guestPort}/ws`), want(own)]), "2 WebSockets echo through the page (root-relative, localhost:<port>, the preview URL)", JSON.stringify(results));
	check(await frame("w.other") === false, "2 another host's WebSocket is the browser's own");
	const origin = await frame("Promise.race([w.origin_, new Promise((r) => setTimeout(() => r('timeout'), 10000))])");
	check(origin === `http://localhost:${guestPort}`, "2 a form POST reaches the guest with the guest's own Origin", origin);

	const tab = await browser.newTab("tab");
	await tab.send("Page.navigate", { url: `http://localhost:${port}${url}` });
	await tab.waitFor(`window.done === true && document.readyState === "complete"`, "the preview in a tab", 20000);
	check(JSON.stringify(await tab.evaluate("Promise.race([window.results, new Promise((r) => setTimeout(() => r('timeout'), 10000))])")) === JSON.stringify([want("/ws"), want(`ws://localhost:${guestPort}/ws`), want(own)]), "3 the preview URL works in a tab of its own");
	await tab.close();

	await browser.evaluate("preview.close()");
	await browser.evaluate(`document.getElementById("f").contentWindow.location.reload()`);
	await browser.waitFor(`/No open page runs VM/.test(document.getElementById("f").contentDocument?.body?.innerText ?? "")`, "the 502 page after close()", 20000);
	check(true, "4 after close() the iframe's reload gets the 502 page");
	if (verbose) console.log(browser.consoleLines.join("\n"));
	check(browser.exceptions.length === 0, "no exceptions in the page", browser.exceptions.join("; "));
} catch (e) {
	if (started) check(false, "the checks ran to the end", e?.stack ?? e);
	else {
		console.error(`could not run: ${e?.stack ?? e}`);
		failures = -1;
	}
} finally {
	await browser?.close();
	guest.closeAllConnections();
	guest.close();
	page.closeAllConnections();
	page.close();
	await sleep(0);
}
console.log(failures === 0 ? "all checks passed" : failures > 0 ? `${failures} check(s) failed` : "");
process.exit(failures === 0 ? 0 : failures > 0 ? 1 : 2);
