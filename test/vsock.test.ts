// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A vsock connection whose guest program sends from, or receives into, a
// mapping of a file on a host file system: a page fault in the copy waits,
// with the socket locked, for a packet of another connection
// (net/vmw_vsock/kwvsock.c, rx_backlog). On the UP kernel and with 2 CPUs.
// The guest program is test/vsock/fault.c (built here with zig cc, static
// aarch64 musl, from a host directory mounted over 9p). The rest of kwvsock
// is in test/api.test.ts.
//
//   node --test test/vsock.test.ts
//   UNKERNEL_TEST_KERNEL=path ...        another bundle instead of vendor/build/bundle/unkernel.wasm
//   ZIG=path ...                         zig for the guest program (default: zig on PATH)
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const SIZE = 4 << 20;

const dir = mkdtempSync(path.join(tmpdir(), "kw-vsock-test-"));
before(() => {
	const cc = spawnSync(process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s", "-o", path.join(dir, "fault"), path.join(root, "test/vsock/fault.c")], { encoding: "utf8" });
	assert.equal(cc.status, 0, `building fault: ${cc.stderr}`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** `p`, or an error after `ms`: what hangs here is the vsock, and with it every exec(). */
async function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`${what}: no answer in ${ms} ms`)), ms); });
	return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

for (const cpus of [1, 2]) describe(`a page fault on a host file system under a vsock socket's lock, ${cpus} CPU(s)`, { concurrency: 1 }, () => {
	for (const way of ["send", "recv"] as const) test(way, { timeout: 120000 }, async () => {
		// The pages that the other way has read are cached: a kernel, and files, for each.
		const files = Array.from({ length: 4 }, (_, i) => `f${i}`);
		const vm = await createKernel({ kernel, cpus, worker: true, log: () => {}, onProgress: () => {},
			mounts: { "/mnt/t": { fs: nodeFs(dir), readOnly: true }, "/mnt/f": { fs: Object.fromEntries(files.map((f) => [f, new Uint8Array(SIZE).fill(0x5a)])), readOnly: true } } });
		try {
			const got = files.map(() => 0);
			files.forEach((_, i) => vm.vsock!.listen(5000 + i, async (c) => {
				const w = c.writable.getWriter();
				// The host sends too, so that its packets meet a locked socket in both ways.
				const writes = (async () => {
					if (way === "recv") await w.write(new Uint8Array(SIZE).fill(0x5a));
					else for (let k = 0; k < 500; k++) await w.write(new Uint8Array(1));
				})().catch(() => {});
				for await (const b of c.readable) got[i]! += b.length;
				await writes;
			}));
			await within(30000, "exec() before", vm.exec("/mnt/t/fault", []));
			const runs = files.map((f, i) => vm.exec("/mnt/t/fault", [way, `/mnt/f/${f}`, String(5000 + i)]));
			for (const r of await within(60000, `${way} from four programs`, Promise.all(runs)))
				assert.deepEqual([r.stdout, r.stderr, r.exitCode], [`${way === "send" ? "sent" : "received"} ${SIZE}\n`, "", 0]);
			assert.equal((await within(10000, "exec() after", vm.exec("echo", ["ok"]))).stdout, "ok\n");
			if (way === "send") assert.deepEqual(got, files.map(() => SIZE));
			assert.doesNotMatch((await vm.exec("dmesg", [])).stdout, /WARNING|BUG|Oops|Call trace|INFO: rcu|blocked for more/);
		} finally {
			await vm.stop();
		}
	});
});
