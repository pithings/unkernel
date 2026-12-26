// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page's service worker, registered by the SDK's servePreview() at scope
// /vm/ (src/preview.ts). Its one job, the guest preview, is the SDK's
// preview-sw.js (js/web/, served at /preview-sw.js: vite.config.ts), imported
// below; .agents/js.md, Guest preview, has the design. This file adds what
// is the page's own: the end of the old offline copy.
//
// A plain script, not a module, and not part of the TypeScript build, so
// that every engine with service workers runs it as it is.
"use strict";

/**
 * Running in the old scope-/ registration of builds that kept an offline
 * copy. Such a worker only serves pages of those builds: it leaves their
 * requests to the network, so the next load of / is the newest page (whose
 * sw.ts unregisters this scope), and tells them an update is ready. Their
 * previews wait for that reload too.
 */
const LEGACY = self.registration.scope === `${location.origin}/`;

// /vm-ws.js is the network's (public/vm-ws.js): a document an older worker served may ask for it after
// this one took over, and the preview's worker would relay it to the guest. Registered before the
// import, so the preview's listener does not run for it.
self.addEventListener("fetch", (event) => {
	if (new URL(event.request.url).pathname === "/vm-ws.js") event.stopImmediatePropagation();
});

if (LEGACY) {
	self.addEventListener("install", () => { self.skipWaiting(); });
	self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });
	// {t: "kw-check", entry} with a MessagePort: the update check of builds that
	// kept an offline copy. Such a page is outdated by definition, so the answer
	// is "update" (its status line offers a reload, which now loads the newest
	// page from the network).
	self.addEventListener("message", (event) => {
		const d = event.data, port = event.ports[0];
		if (!port || d?.t !== "kw-check") return;
		port.postMessage({ t: "kw-check", update: true, offline: false });
	});
} else {
	importScripts("/preview-sw.js");
}

// The old offline copy's caches (kw-app-v1), at either scope. kw-apk-index-v1 is apk.ts's: never touched.
self.addEventListener("activate", (event) => {
	event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith("kw-app-")).map((n) => caches.delete(n)))));
});
