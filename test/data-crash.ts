// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ibisrat
// Kill a machine at random moments while programs append to files on its data
// disk, and look for zeros in the files (.agents/data-disk.md, Known limits).
// One machine writes; each copy of its disk image is what a kill at that
// moment leaves. e2fsck replays the copy's journal and debugfs reads the files.
// Lines missing at the end are what a kill costs; zeros or a line cut in the
// middle are not. Exit 1 if there are any. Needs e2fsprogs and GNU cp.
//
//   node test/data-crash.ts [--kills N] [--bulk] [--cpus N] [--mount OPTIONS]
//   UNKERNEL_TEST_KERNEL=path ...   another bundle instead of the bundled kernel
//
// --bulk appends 64 KiB at a time to new files instead of single lines.
// --mount remounts /data first, for example --mount nobuffered_iomap.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, createKernel } from "../js/node.ts";

const { values: opt } = parseArgs({ options: { kills: { type: "string", default: "40" }, bulk: { type: "boolean", default: false }, cpus: { type: "string", default: "1" }, mount: { type: "string" } } });
const kernel = readFileSync(process.env.UNKERNEL_TEST_KERNEL ?? bundledKernelUrl);
const dir = mkdtempSync(path.join(tmpdir(), "unkernel-data-crash-"));
const [image, copy, out] = ["data.img", "copy.img", "out"].map((n) => path.join(dir, n)) as [string, string, string];
const env = { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` };
/** A host command's output; `ok` is its highest exit code that is no failure. */
function host(ok: number, cmd: string, ...args: string[]): string {
	const r = spawnSync(cmd, args, { encoding: "utf8", env });
	if (r.error) throw r.error;
	if (r.status === null || r.status > ok) throw new Error(`${cmd} ${args.join(" ")}: exit ${r.status}: ${r.stdout}${r.stderr}`);
	return r.stdout;
}

const LONG = "x".repeat(300);
const appends = `
	(i=0; while :; do i=$((i+1)); echo "$i short" >> /data/f.short; usleep 7000; done) &
	(i=0; while :; do i=$((i+1)); echo "$i ${LONG}" >> /data/f.long; usleep 7000; done) &
	i=0; while :; do i=$((i+1)); echo "$i ${LONG}"; usleep 5000; done > /data/f.open`;
const bulk = `
	yes 0123456789abcde | head -c 65536 > /tmp/chunk
	n=0; while :; do n=$((n+1)); k=0; while [ $k -lt 64 ]; do k=$((k+1)); cat /tmp/chunk; usleep 15000; done > /data/f.$n; done`;

try {
	await createImageFromKwsparse(image, bundledBoot(await WebAssembly.compile(kernel)).datadisk!);
	const vm = await createKernel({ kernel, cpus: Number(opt.cpus), memoryMiB: 512, vsock: true, disks: [{ kind: "file", path: image }], log: () => {} });
	const sh = (cmd: string) => vm.exec("sh", ["-c", cmd], { user: "root" });
	if (opt.mount) await sh(`mount -o remount,${opt.mount} /data`);
	console.log((await sh("grep ' /data ' /proc/mounts")).stdout.trim());
	void sh(opt.bulk ? bulk : appends).catch(() => {}); // until stop()
	await sleep(1500);
	const found = { files: 0, whole: 0, zeros: 0, cut: 0 };
	for (let kill = 0; kill < Number(opt.kills); kill++) {
		await sleep(100 + Math.random() * 500);
		host(0, "cp", "--sparse=always", image, copy); // on the machine's thread, so nothing is written meanwhile
		host(1, "e2fsck", "-fy", copy);
		const names = [...host(0, "debugfs", "-R", "ls -p /", copy).matchAll(/\/(f\.\w+)\//g)].map((m) => m[1]!);
		// Bulk: the files before the last two were written long ago.
		for (const name of opt.bulk ? names.sort((a, b) => +a.slice(2) - +b.slice(2)).slice(-2) : names) {
			host(0, "debugfs", "-R", `dump /${name} ${out}`, copy);
			const data = readFileSync(out);
			if (!data.length) continue;
			found.files++;
			const zeros = data.reduce((n, b) => n + +!b, 0);
			if (zeros) {
				found.zeros++;
				console.log(`kill ${kill}: ${name} has ${zeros} zero bytes in ${data.length}`);
			} else if (data.at(-1) !== 10) found.cut++;
			else found.whole++;
		}
	}
	await vm.stop({ reason: "done" });
	console.log(JSON.stringify(found));
	process.exitCode = found.zeros || found.cut || !found.files ? 1 : 0;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
