// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Bundle the browser demo: esbuild for the page, and copy the Rust SSH engine.

import { existsSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

await build({
	entryPoints: [join(here, "main.js")],
	bundle: true,
	format: "esm",
	platform: "browser",
	target: ["es2022"],
	outdir: out,
	sourcemap: true,
	minify: false,
	logLevel: "info",
});

await copyFile(join(here, "index.html"), join(out, "index.html"));
const rustDist = join(here, "..", "node_modules", "ssh-rs", "dist");
for (const file of ["ssh_bg.wasm"]) {
	if (!existsSync(join(rustDist, file))) {
		throw new Error(`missing ${file}; run npm run demo:ssh first`);
	}
	await copyFile(join(rustDist, file), join(out, file));
}
for (const file of ["ssh_bg.wasm.br", "ssh_bg.wasm.gz"]) {
	if (existsSync(join(rustDist, file))) await copyFile(join(rustDist, file), join(out, file));
}
console.log(`built ${out}`);
