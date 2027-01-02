#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Write distros.json, the index of a directory's distro images (a release's
// assets, and what the SDK's fetchDistro() reads):
//
//   node distros/tools/distros-json.mjs DIR [-o DIR/distros.json]
//
//   { "distros": [{ "name": "alpine", "file": "alpine.erofs", "size": <bytes>,
//                   "sha256": "<hex>", "image": "<kw-image id>" }, ...] }
//
// One entry per distro in DIR: NAME.erofs, or NAME.ext4 when there is no
// .erofs; Alpine first, then by name. The image id is NAME.id, which
// distros/lib/image.sh writes next to the images. The index names no base
// bundle: an image also runs on a newer one than it was built with.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const sha256 = (file) => new Promise((resolve, reject) => {
	const h = createHash("sha256");
	createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
});

/** The index of the images in `dir` (see the top). */
export async function distrosIndex(dir) {
	const names = new Set(readdirSync(dir).filter((f) => /^[a-z0-9]+\.(erofs|ext4)$/.test(f)).map((f) => f.replace(/\.\w+$/, "")));
	const distros = [];
	for (const name of [...names].sort((a, b) => (a === "alpine" ? -1 : b === "alpine" ? 1 : a < b ? -1 : a > b ? 1 : 0))) {
		const file = existsSync(path.join(dir, `${name}.erofs`)) ? `${name}.erofs` : `${name}.ext4`;
		const idFile = path.join(dir, `${name}.id`);
		if (!existsSync(idFile)) throw new Error(`no ${idFile} (an image built before image ids were recorded: rebuild it with distros/build.sh distro ${name})`);
		const full = path.join(dir, file);
		distros.push({ name, file, size: statSync(full).size, sha256: await sha256(full), image: readFileSync(idFile, "utf8").trim() });
	}
	return { distros };
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	const take = (name) => {
		const i = args.indexOf(name);
		if (i < 0) return undefined;
		const v = args[i + 1];
		args.splice(i, 2);
		return v;
	};
	const out = take("-o");
	const [dir, extra] = args;
	if (!dir || extra) {
		console.error("usage: distros-json.mjs DIR [-o FILE]");
		process.exit(2);
	}
	const file = out ?? path.join(dir, "distros.json");
	try {
		const index = await distrosIndex(dir);
		writeFileSync(`${file}.tmp`, `${JSON.stringify(index, null, "\t")}\n`);
		renameSync(`${file}.tmp`, file);
		console.log(`distros.json: ${file} (${index.distros.map((d) => `${d.file} ${d.image}`).join(", ") || "no images"})`);
	} catch (e) {
		console.error(`distros.json: ${e.message}`);
		process.exit(1);
	}
}
