// SPDX-License-Identifier: MIT
// Copyright (C) 2027 Pooya Parsa <pooya@pi0.io>
// Exporting the data disk of a running machine from the kernel worker
// (WorkerKernel.openDiskExport(), as the page does): an OpfsDisk, here over
// a directory of plain files, read while the guest writes to it. The image
// must be a file system with what the guest had synced when the export
// started. This file is also the worker's entry.
//
//   node --test test/disk-export.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { createKernelOn } from "../js/core/create-kernel.ts";
import { extendDevices, type DataDiskSpec } from "../js/core/devices.ts";
import { exportStream } from "../js/core/disk-export.ts";
import { gzipBlob } from "../js/core/kwsparse.ts";
import type { OpfsDiskDir, OpfsSyncFile } from "../js/core/opfs-disk.ts";
import type { WorkerKernel } from "../js/core/worker-host.ts";
import type { WorkerEndpoint } from "../js/core/worker-protocol.ts";
import { serveKernel } from "../js/core/worker-serve.ts";
import { nodeDevices } from "../js/node/devices.ts";
import { nodePlatform, nodeReadFile } from "../js/node/platform.ts";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, createKernel } from "../js/node.ts";
import { openDataDisk } from "../js/web/disk.ts";

/** OpfsDiskDir over a directory of plain files. */
function fileDir(dir: string): OpfsDiskDir {
	return {
		list: async () => fs.readdirSync(dir),
		async open(name: string, create: boolean): Promise<OpfsSyncFile> {
			const file = path.join(dir, name);
			if (!create && !fs.existsSync(file)) throw Object.assign(new Error(`${name}: not found`), { name: "NotFoundError" });
			const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT);
			return {
				read: (buf, { at }) => fs.readSync(fd, buf, 0, buf.length, at),
				write: (buf, { at }) => fs.writeSync(fd, buf, 0, buf.length, at),
				truncate: (size: number) => fs.ftruncateSync(fd, size),
				getSize: () => fs.fstatSync(fd).size,
				flush() {},
				close: () => fs.closeSync(fd),
			} as OpfsSyncFile;
		},
		remove: async (name: string) => fs.rmSync(path.join(dir, name), { force: true }),
	};
}

if (!isMainThread && parentPort && workerData?.diskExport) {
	const port = parentPort;
	serveKernel({ post: (msg, transfer) => port.postMessage(msg, transfer), listen: (h) => port.on("message", h) }, {
		readFile: nodeReadFile(),
		devices: extendDevices(nodeDevices, {
			disks: {
				data: (spec: DataDiskSpec) => openDataDisk({ backend: "opfs", dir: fileDir(workerData.diskExport), template: spec.template as Uint8Array, log: () => {} }),
			},
		}),
	});
} else test("export of a running machine's disk: a file system as it was at the start, while the guest writes on", { timeout: 120_000 }, async (t) => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unkernel-export-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const opfs = path.join(tmp, "opfs"), image = path.join(tmp, "data.img");
	fs.mkdirSync(opfs);
	const platform = {
		...nodePlatform(bundledKernelUrl),
		spawnWorker() {
			const w = new Worker(new URL(import.meta.url), { workerData: { diskExport: opfs } });
			return {
				post: (msg: unknown, transfer?: ArrayBuffer[]) => w.postMessage(msg, transfer),
				listen(h: Parameters<WorkerEndpoint["listen"]>[0]) {
					w.on("message", h.message);
					w.on("error", h.error);
					w.on("exit", h.exit);
				},
				terminate: () => void w.terminate(),
			};
		},
	};
	const template = bundledBoot(await WebAssembly.compile(fs.readFileSync(bundledKernelUrl))).datadisk!;
	const vm = await createKernelOn(platform, { worker: true, log: () => {}, disks: [{ kind: "data", template, backend: "opfs" }] }) as WorkerKernel;
	t.after(() => vm.stop());
	const sh = async (cmd: string) => {
		const r = await vm.exec("sh", ["-c", cmd]);
		assert.equal(r.exitCode, 0, `${cmd}: ${r.stderr}`);
		return r.stdout;
	};
	const sums = await sh("cd /data && for i in 1 2 3 4 5 6; do dd if=/dev/urandom of=f$i bs=1M count=8 2>/dev/null; done; sha256sum f? | tee sums; sync");
	const e = await vm.openDiskExport(0);
	assert.ok(e.blocks * 4096 > 48 * 1048576, `${e.blocks} blocks`);
	await assert.rejects(vm.openDiskExport(0), /exported already/);
	// Every file changes before its blocks are read.
	await sh("cd /data && rm f1 && dd if=/dev/zero of=f2 bs=1M count=8 conv=notrunc 2>/dev/null; dd if=/dev/urandom of=f3 bs=1M count=8 conv=notrunc 2>/dev/null; cat f4 >> f5; mv f6 f7; sync; fstrim /data 2>/dev/null; sync");
	const gz = await gzipBlob(exportStream(e));
	await vm.stop();

	await createImageFromKwsparse(image, new Uint8Array(await gz.arrayBuffer()));
	const vm2 = await createKernel({ log: () => {}, worker: true, disks: [{ kind: "file", path: image }] });
	t.after(() => vm2.stop());
	const r = await vm2.exec("sh", ["-c", "cd /data && cat sums && sha256sum -c sums && ls"]);
	assert.equal(r.exitCode, 0, r.stdout + r.stderr);
	assert.ok(r.stdout.startsWith(sums));
	assert.doesNotMatch(r.stdout, /^f7$/m);
});
