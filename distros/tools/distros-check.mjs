#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Check a directory of distro images before it is released: its
// distros.json (distros-json.mjs) names exactly the distros a release
// carries, each as an erofs image with an image id, and each file has the
// size and SHA-256 the index gives.
//
//   node distros/tools/distros-check.mjs DIR
//
// The SDK's release (.github/workflows/sdk-release.yml) and
// distros/release.sh run it. A new distro is added to EXPECTED.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const EXPECTED = "alpine,debian";

const [dir, extra] = process.argv.slice(2);
if (!dir || extra) {
	console.error("usage: distros-check.mjs DIR");
	process.exit(2);
}
const fail = (m) => {
	console.error(`${process.env.GITHUB_ACTIONS ? "::error::" : ""}distros.json: ${m}`);
	process.exit(1);
};
const index = path.join(dir, "distros.json");
if (!existsSync(index)) fail(`no ${index}`);
const { distros } = JSON.parse(readFileSync(index, "utf8"));
const names = distros.map((d) => d.name).sort().join(",");
if (names !== EXPECTED) fail(`distros ${names}, expected ${EXPECTED}`);
for (const d of distros) {
	if (!/^[a-z0-9]+\.erofs$/.test(d.file)) fail(`${d.name}: ${d.file} is not an erofs image`);
	if (!existsSync(path.join(dir, d.file))) fail(`no ${d.file}`);
	const b = readFileSync(path.join(dir, d.file));
	const sum = createHash("sha256").update(b).digest("hex");
	if (b.length !== d.size || sum !== d.sha256) fail(`${d.file}: ${b.length} bytes, ${sum}`);
	if (!d.image) fail(`${d.name}: no image id`);
}
console.log(`ok: ${distros.map((d) => `${d.file} ${d.image}`).join(", ")}`);
