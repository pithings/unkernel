// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Verify the prebuilt ssh-rs wasm shipped by the dev dependency. The npm
// package does not include the engine's build scripts, so demo:ssh only
// checks the artifact; rebuilding lives in the ssh-rs repository.

import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "ssh-rs", "dist");
for (const file of ["ssh_bg.wasm", "ssh_bg.wasm.br", "ssh_bg.wasm.gz"]) {
	try {
		const info = await stat(join(dist, file));
		if (!info.isFile() || info.size === 0) throw new Error("empty");
		console.log(`ok ${file} (${info.size} bytes)`);
	} catch {
		console.error(`missing ${join(dist, file)}; run: npm install github:image72/ssh-rs`);
		process.exitCode = 1;
	}
}
