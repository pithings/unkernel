// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import assert from "node:assert/strict";
import test from "node:test";

// Exercise the patched package with canvas/GL stand-ins, without a browser.
const { GpuGrid } = await import(new URL("gpu-renderer.js", import.meta.resolve("@wterm/dom")).href);

test("the terminal draws into its displayed WebGL canvas and releases it on destroy", (t) => {
	const contexts: string[] = [];
	const viewports: number[][] = [];
	const draws: number[] = [];
	let lost = false, removed = false, lostEvents = 0;
	const canvas = Object.assign(new EventTarget(), {
		width: 0, height: 0, style: {},
		setAttribute() {},
		remove() { removed = true; },
		getContext(type: string) { contexts.push(type); return type === "webgl2" ? gl : null; },
	});
	const gl = new Proxy({
		get drawingBufferWidth() { return canvas.width; },
		get drawingBufferHeight() { return canvas.height; },
		getShaderParameter: () => true,
		getProgramParameter: () => true,
		isContextLost: () => lost,
		getExtension(name: string) {
			assert.equal(name, "WEBGL_lose_context");
			return { loseContext() { lost = true; canvas.dispatchEvent(new Event("webglcontextlost")); } };
		},
		viewport(...args: number[]) { viewports.push(args); },
		drawArraysInstanced(_mode: unknown, _first: number, _vertices: number, count: number) { draws.push(count); },
	}, { get: (target, key) => Reflect.get(target, key) ?? (() => ({})) });
	for (const [name, value] of Object.entries({
		window: { devicePixelRatio: 2 },
		document: { createElement: () => canvas },
		OffscreenCanvas: class {
			getContext(type: string) { contexts.push(`offscreen:${type}`); return {}; }
		},
	})) {
		const original = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { value, configurable: true });
		t.after(() => {
			if (original) Object.defineProperty(globalThis, name, original);
			else Reflect.deleteProperty(globalThis, name);
		});
	}

	const grid = GpuGrid.create(() => { lostEvents++; });
	assert.equal(grid.canvas, canvas);
	const metrics = { charWidth: 8, rowHeight: 16, fontFamily: "monospace", fontSize: 14 };
	const palette = { fg: 0xffffff, bg: 0, cursor: 0xffffff, ansi: [] };
	grid.configure(20, 6, metrics, palette);
	grid.draw();
	grid.configure(30, 8, metrics, palette);
	grid.draw();
	assert.deepEqual(contexts, ["webgl2", "offscreen:2d"]);
	assert.deepEqual(viewports, [[0, 0, 320, 192], [0, 0, 480, 256]]);
	assert.deepEqual(draws, [120, 240]);

	canvas.dispatchEvent(new Event("webglcontextlost"));
	assert.equal(lostEvents, 1);
	grid.destroy();
	assert.equal(removed, true);
	assert.equal(lost, true);
	assert.equal(lostEvents, 1, "intentional cleanup does not trigger unexpected context loss handling");
});
