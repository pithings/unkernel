// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The terminals' emulation core: Ghostty's (libghostty-vt in wasm,
// @wterm/ghostty). Each terminal needs a core of its own; the Ghostty module
// and its wasm load and compile once. If it fails to load, or the console's
// takes too long (coreWithin()), the terminals use wterm's built-in core: the
// Kernel log says why at once, and once a terminal runs on it
// (usingFallback()) a notice says what that costs: copy from programs (OSC
// 52) and Kitty images, which only Ghostty's has. Once a load, not while the
// page is going, and only while the page is shown and no other notice is up.
import type { GhosttyCore } from "@wterm/ghostty";
import { pageLeaving } from "./autosuspend.ts";
import { KW } from "./kw.ts";
import { ui$ } from "./store.ts";

let failed = false, noted = false, gone = false;
addEventListener("pagehide", () => { gone = true; });

/** A new core for one terminal, or undefined for wterm's built-in one (WTerm loads it itself). */
export async function newCore(): Promise<GhosttyCore | undefined> {
	if (failed) return undefined;
	try {
		const { GhosttyCore } = await import("@wterm/ghostty");
		return await GhosttyCore.load();
	} catch (e) {
		fail(`did not load (${(e as Error)?.message ?? e})`);
		return undefined;
	}
}

/** Ghostty's core is out for this load: the Kernel log says why (once). */
function fail(why: string): void {
	if (failed) return;
	failed = true;
	KW.ui?.hostLog(`[host] terminal: Ghostty's core ${why}; the terminals use wterm's built-in one`);
}

/** A terminal started on wterm's built-in core (no core given): the notice, once a load (see the top). */
export function usingFallback(): void {
	if (!failed || noted) return;
	noted = true;
	const show = () => {
		if (gone || pageLeaving()) return;
		if (document.hidden || ui$().get().toast) { setTimeout(show, 1000); return; }
		KW.ui?.toast("Terminals use basic emulation: copy from programs and Kitty images are off (the Kernel log says why)", { ms: 8000 });
	};
	show();
}

/** core, or undefined (wterm's built-in one) when it is not there within ms; a late one is freed. */
export function coreWithin(core: Promise<GhosttyCore | undefined>, ms: number): Promise<GhosttyCore | undefined> {
	return new Promise((resolve) => {
		let late = false;
		const timer = setTimeout(() => { late = true; fail(`did not load within ${ms / 1000} s`); resolve(undefined); }, ms);
		void core.then((c) => {
			if (late) c?.dispose();
			else { clearTimeout(timer); resolve(c); }
		});
	});
}
