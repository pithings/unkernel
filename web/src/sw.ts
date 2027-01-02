// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page's service worker (public/vm-sw.js, which imports the SDK's
// preview-sw.js): the SDK's servePreview() registers it at /vm/ (preview.ts)
// and looks for new scripts; this file drops an old build's registration.
// The scope is /vm/, the guest preview only: the page and its build's files
// always come from the network (and the HTTP cache).
// .agents/js.md, Guest preview, has the design; .agents/web.md the page's part.

/**
 * Builds that kept an offline copy registered the same script at scope /,
 * where it answered / and /assets/ from the Cache API. Drop that
 * registration (the worker itself deleted its caches when the new
 * vm-sw.js reached it). Called on every load, not only once the preview
 * starts, so that the next load cannot come from it.
 */
export function dropLegacyScope(): void {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !isSecureContext) return;
	navigator.serviceWorker.getRegistration("/").then((old) => {
		if (old && new URL(old.scope).pathname === "/") return old.unregister();
	}).catch(() => {});
}
