// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page's files of a release, for a page that loads them from a mirror of
// the release's assets (CORS) instead of copying them into its own output.
//
//   node web/scripts/page-assets.ts <dir> [--tag <tag> | --base]
//
// <dir> holds the release's assets (the release workflow's out/):
// unkernel.wasm and distros.json, optionally the graphics layer's artifacts
// (graphics/artifacts.ts: virgl.mjs and virgl.wasm, the GL renderer, and
// kwvk-naga.wasm, the Vulkan translator). It adds:
//   unkernel-up.wasm   the UP kernel the page boots: the base bundle without
//                      its SMP patch section (byte for byte the bundle when
//                      it has none)
//   unkernel-smp.wasm  the SMP kernel the patch makes (same initramfs,
//                      command line and data disk template); not written
//                      without an SMP patch
//   <file>.wasm.gz     every .wasm there gzipped (level 9, no name or time in
//                      the header, so the same bytes every run), for a page
//                      that loads them through DecompressionStream("gzip"):
//                      the mirror sends files as they are, and gzip is the
//                      one format every browser's DecompressionStream has
//   page.json          what a page build needs without downloading any of
//                      them: the tag, the bundle's kwemu ABI, base id and
//                      Linux release (its banner), the files (kernel,
//                      kernelSmp, gl, vk; null where there is none), each
//                      with its name, size and sha256 and those of its .gz
//                      (`gz`, where there is one), and distros.json's entries
// With --base <dir> needs unkernel.wasm only, and instead of page.json gets
// base.json, the base bundle's part of it (abi, base, linux, kernel,
// kernelSmp), which base/release.sh adds to.
// The images stay as they are: the page reads them with Range requests, and
// erofs compresses inside. virgl.mjs too: the page imports it as a module,
// which finds virgl.wasm next to itself.
// The split is scripts/kernel.ts baseSplit(), the one a page build does.
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { constants, gunzipSync, gzipSync } from "node:zlib";
import { GX_ARTIFACTS } from "../../graphics/artifacts.ts";
import { banner, baseSplit, bundleInfo } from "./kernel.ts";

interface FileEntry { file: string; size: number; sha256: string; gz?: { file: string; size: number; sha256: string } }

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const exists = async (f: string) => { try { return (await stat(f)).isFile(); } catch { return false; } };
const die = (msg: string): never => { console.error(`page-assets: ${msg}`); process.exit(1); };

const args = process.argv.slice(2);
const baseOnly = args.includes("--base");
if (baseOnly) args.splice(args.indexOf("--base"), 1);
const t = args.indexOf("--tag");
const tag = t >= 0 ? args.splice(t, 2)[1] : undefined;
if (args.length !== 1 || (t >= 0 && (!tag || baseOnly))) die("usage: page-assets.ts <dir> [--tag <tag> | --base]");
const dir = path.resolve(args[0]!);

/** The .gz of each .wasm (gzipAll()), by the .wasm's name. */
const gzipped = new Map<string, { file: string; size: number; sha256: string }>();

async function entry(file: string, bytes?: Uint8Array): Promise<FileEntry> {
	const b = bytes ?? new Uint8Array(await readFile(path.join(dir, file)));
	const gz = gzipped.get(file);
	return { file, size: b.length, sha256: sha256(b), ...(gz ? { gz } : {}) };
}

/** <file>.gz of every .wasm in dir, checked by decompressing it again. */
async function gzipAll(): Promise<void> {
	for (const file of (await readdir(dir)).filter((f) => f.endsWith(".wasm")).sort()) {
		const raw = new Uint8Array(await readFile(path.join(dir, file)));
		const gz = new Uint8Array(gzipSync(raw, { level: constants.Z_BEST_COMPRESSION }));
		if (Buffer.compare(gunzipSync(gz), raw) !== 0) die(`${file}.gz does not decompress to ${file}`);
		await writeFile(path.join(dir, `${file}.gz`), gz);
		gzipped.set(file, { file: `${file}.gz`, size: gz.length, sha256: sha256(gz) });
	}
}

const bundlePath = path.join(dir, "unkernel.wasm");
const bundle = new Uint8Array(await readFile(bundlePath));
const index = baseOnly ? null : JSON.parse(await readFile(path.join(dir, "distros.json"), "utf8")) as { distros: unknown[] };
const info = await bundleInfo(bundle);
if (info.abi === null || !info.base) die(`unkernel.wasm is no base bundle: kwemu ABI ${info.abi ?? "unknown"}, base ${info.base ?? "unknown"}`);
const linux = banner(bundle);
if (!linux) die("unkernel.wasm has no Linux banner");

const { up, smp } = await baseSplit(bundlePath);
await writeFile(path.join(dir, "unkernel-up.wasm"), up);
if (smp) await writeFile(path.join(dir, "unkernel-smp.wasm"), smp);
await gzipAll();
const kernel = await entry("unkernel-up.wasm", up);
const kernelSmp = smp ? await entry("unkernel-smp.wasm", smp) : null;
const parts = { abi: info.abi, base: info.base, linux, kernel, kernelSmp };
const done = `Linux ${linux}, ABI ${info.abi}, base ${info.base}: ` +
	`${kernel.file} ${kernel.size} bytes, ${kernelSmp ? `${kernelSmp.file} ${kernelSmp.size} bytes` : "no SMP kernel"}`;
const gzips = `gzipped: ${[...gzipped].map(([f, g]) => `${f} ${g.size} bytes`).join(", ")}`;

if (!index) {
	await writeFile(path.join(dir, "base.json"), `${JSON.stringify(parts, null, "\t")}\n`);
	console.log(`page-assets: ${done}; ${gzips}`);
	process.exit(0);
}

// The graphics layer's artifacts, by their keys: a list of files, or the one file.
const gx: Record<string, FileEntry | FileEntry[] | null> = {};
for (const a of GX_ARTIFACTS) {
	const have = await Promise.all(a.files.map((f) => exists(path.join(dir, f))));
	if (have.some(Boolean) && !have.every(Boolean)) die(`only some of ${a.files.join(", ")} (${a.files[0]} loads the others next to itself)`);
	const files = have.every(Boolean) ? await Promise.all(a.files.map((f) => entry(f))) : null;
	gx[a.key] = files && files.length === 1 ? files[0]! : files;
}

const page = { tag: tag ?? null, ...parts, ...gx, distros: index.distros };
await writeFile(path.join(dir, "page.json"), `${JSON.stringify(page, null, "\t")}\n`);
console.log(`page-assets: ${tag ?? "(no tag)"}, ${done}, ${GX_ARTIFACTS.map((a) => `${a.what}: ${gx[a.key] ? "yes" : "none"}`).join(", ")}; ${gzips}`);
