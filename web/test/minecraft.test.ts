// SPDX-License-Identifier: MIT
// The Minecraft app's launcher script (web/src/apps/games/minecraft.ts):
// portablemc comes from uv's tool environment, and the Debian image keeps
// python3, which uv needs for that environment.
//   node --test web/test/minecraft.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import minecraft from "../src/apps/games/minecraft.ts";
import type { AppFiles } from "../src/apps/types.ts";

const files = minecraft.files as AppFiles;
const mc = files["mc.sh"];
const sh = typeof mc === "string" ? mc : mc!.content;

test("mc.sh installs portablemc with uv and never calls pipx", () => {
	assert.match(sh, /uv tool install --force "portablemc<5"/);
	assert.ok(!/\bpipx\b/.test(sh));
	assert.match(sh, /UV_TOOL_DIR:-\$HOME\/\.local\/share\/uv\/tools/);
	execFileSync("sh", ["-n"], { input: sh });
});

test("the Debian packages keep python3 for uv's tool environment", () => {
	const debian = minecraft.packages?.debian ?? [];
	assert.ok(debian.includes("python3"));
	assert.ok(!debian.includes("pipx"));
});
