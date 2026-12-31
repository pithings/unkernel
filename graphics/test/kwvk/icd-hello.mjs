#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The ICD's side of the version negotiation (graphics/kwvk/PROTOCOL.md, "Versions"),
// without a GPU or a browser: the native ICD, through the host's Vulkan
// loader, against stand-in hosts that answer the hello each in one way;
// checks what vkCreateInstance returns and what the ICD prints without
// KWVK_DEBUG.
//
//   graphics/kwvk/icd/build.sh native && node graphics/test/kwvk/icd-hello.mjs
//
// Needs cc, the host's Vulkan headers and loader. The other side is in
// graphics/test/vk.test.ts.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frame } from "../../js/vk-host.ts";

const here = dirname(fileURLToPath(import.meta.url));
const build = resolve(process.env.KW_BUILD || join(here, "../../../vendor/build"));
const icd = join(build, "vk/native/kw_icd.json");
if (!existsSync(icd)) {
	console.error(`no ${icd} (graphics/kwvk/icd/build.sh native)`);
	process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "kwvk-hello-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const prog = join(work, "icd-hello");
if (spawnSync("cc", ["-O2", "-Wall", "-o", prog, join(here, "icd-hello.c"), "-lvulkan"], { stdio: "inherit" }).status !== 0) process.exit(2);

const OK = 0, INCOMPATIBLE = -9;
/** reply: the host's answer to a hello (null: it closes the stream); versions: what the ICD's hellos say, one per stream. */
const cases = [
	{ name: "a host that predates the negotiation", reply: () => ({ version: 1 }), versions: [2], result: OK, err: /^$/ },
	{ name: "a host of the same version", reply: () => ({ version: 2, minVersion: 1, maxVersion: 2 }), versions: [2], result: OK, err: /^$/ },
	{ name: "a newer host that serves version 2", reply: () => ({ version: 2, minVersion: 2, maxVersion: 5 }), versions: [2], result: OK, err: /^$/ },
	{ name: "a host that serves version 1 only", reply: (h) => (h.version === 1 ? { version: 1 } : { err: "no", minVersion: 1, maxVersion: 1 }), versions: [2, 1], result: OK, err: /^$/ },
	{ name: "a host that dropped version 2", reply: () => ({ err: "no", minVersion: 3, maxVersion: 4 }), versions: [2], result: INCOMPATIBLE,
		err: /^kwvk: the host speaks protocol versions 3 to 4, this ICD 1 to 2: update the distro image\n$/ },
	{ name: "a reply without a version", reply: () => ({}), versions: [2], result: INCOMPATIBLE, err: /^kwvk: the host speaks protocol versions 0 to 0, this ICD 1 to 2: update the SDK\n$/ },
	{ name: "a refusal without a range", reply: () => ({ err: "not today" }), versions: [2], result: INCOMPATIBLE, err: /^kwvk: the host refused the link: not today\n$/ },
	{ name: "a host that closes the stream", reply: () => null, versions: [2], result: INCOMPATIBLE, err: /^kwvk: device lost: the host closed the link\n$/ },
];

let fails = 0;
for (const c of cases) {
	const versions = [];
	const server = net.createServer((s) => {
		let buf = Buffer.alloc(0);
		s.on("error", () => {});
		s.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			if (buf.length < 8 || buf.length < 8 + buf.readUInt32LE(0)) return;
			const hello = JSON.parse(buf.subarray(8, 8 + buf.readUInt32LE(4)).toString());
			buf = Buffer.alloc(0);
			versions.push(hello.version);
			const reply = c.reply(hello);
			if (reply) s.write(frame({ ...reply, r: hello.r }));
			if (!reply || reply.err) s.end();
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const env = { ...process.env, KWVK_LINK: `tcp:127.0.0.1:${server.address().port}`, VK_DRIVER_FILES: icd, VK_ICD_FILENAMES: icd, VK_LOADER_LAYERS_DISABLE: "~all~" };
	delete env.KWVK_DEBUG;
	delete env.VK_LOADER_DEBUG;
	const p = spawn(prog, { env, timeout: 20000 });
	let out = "", err = "";
	p.stdout.on("data", (d) => (out += d));
	p.stderr.on("data", (d) => (err += d));
	const status = await new Promise((r) => p.on("close", (code, sig) => r(sig ?? code)));
	server.close();
	const ok = status === 0 && Number(out) === c.result && out !== "" && c.err.test(err) && JSON.stringify(versions) === JSON.stringify(c.versions);
	if (!ok) fails++;
	console.log(`${ok ? "ok" : "FAIL"} ${c.name}: vkCreateInstance ${out.trim()}, hello ${versions.join(", ")}${err ? `, stderr: ${err.trim()}` : ""}${ok ? "" : ` (exit ${status})`}`);
}
console.log(fails ? `${fails} of ${cases.length} failed` : `all ${cases.length} passed`);
process.exit(fails ? 1 : 0);
