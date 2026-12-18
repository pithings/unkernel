// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page's service worker (public/vm-sw.js, which imports the SDK's
// preview-sw.js): the SDK's servePreview() registers it at /vm/ (preview.ts)
// and looks for a new script then; this file looks again later, and drops an
// old build's registration. The scope is /vm/, the guest preview only: the
// page and its build's files always come from the network (and the HTTP cache).
// .agents/js.md, Guest preview, has the design; .agents/web.md the page's part.

/** The tab came back after this long: check for a new vm-sw.js again. */
const RECHECK_MS = 3600_000;

/**
 * Once the preview's worker is active at `scope`: look for a new script
 * whenever the tab is shown an hour after the last look (loads of / are
 * outside the scope, so the browser's own check on navigation never runs).
 */
export function watchUpdates(scope: string): void {
	let checkedAt = Date.now();
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible" || Date.now() - checkedAt < RECHECK_MS) return;
		checkedAt = Date.now();
		navigator.serviceWorker.getRegistration(location.origin + scope).then((r) => {
			if (!r || new URL(r.scope).pathname !== scope) throw new Error(`no service worker registered at ${scope}`);
			return r.update();
		}).catch((e: Error) => console.warn(`[preview] the update check failed: ${e.message}`));
	});
}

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
