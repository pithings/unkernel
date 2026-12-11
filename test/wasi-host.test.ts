// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// node --test test/wasi-host.test.ts (uses the bundled kernel, or UNKERNEL_TEST_KERNEL).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { bundledKernelUrl, createKernel, loadKernelModule, nodeFs, prepareWasiModule, serveWasiPrograms, wasiHostReference } from "../js/node.ts";

// (module (import "env" "memory" (memory 1 2)) (func (export "_start")))
const command = Uint8Array.of(
	0, 97, 115, 109, 1, 0, 0, 0,
	1, 4, 1, 0x60, 0, 0,
	2, 16, 1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 1, 1, 2,
	3, 2, 1, 0,
	7, 10, 1, 6, 95, 115, 116, 97, 114, 116, 0, 0,
	10, 4, 1, 2, 0, 11,
);

function withLargeCustomSection(): Uint8Array<ArrayBuffer> {
	// More than 1 MiB before the import section. The custom name is empty.
	const size = (1 << 20) + 1;
	const padded = new Uint8Array(command.length + 4 + size);
	padded.set(command.subarray(0, 8));
	padded.set([0, 0x81, 0x80, 0x40], 8);
	padded.set(command.subarray(8), 12 + size);
	return padded;
}

test("host preparation bounds input, accepts Promise<Response>, and reports CompileError for invalid wasm", async () => {
	const padded = withLargeCustomSection();
	await assert.rejects(prepareWasiModule(new Response(padded), { maxModuleBytes: padded.length - 1 }), /exceeds/);
	const chunked = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let offset = 0; offset < padded.length; offset += 4096) controller.enqueue(padded.subarray(offset, offset + 4096));
			controller.close();
		},
	});
	await assert.rejects(prepareWasiModule(new Response(chunked), { maxModuleBytes: padded.length - 1 }), /exceeds/);
	await assert.rejects(prepareWasiModule(new Response(null, { status: 404 })), /HTTP 404/);
	const badImportKind = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 2, 5, 1, 0, 0, 99, 0);
	await assert.rejects(prepareWasiModule(badImportKind), WebAssembly.CompileError);
	await assert.rejects(prepareWasiModule(new Response(new TextEncoder().encode("<html>not wasm</html>"))), WebAssembly.CompileError);
	await assert.rejects(prepareWasiModule("not-a-source" as unknown as BufferSource), TypeError);
	assert.throws(() => wasiHostReference("../bad"), /invalid host WASI module ID/);
});

test("two WASI services share a prepared module, cache settled references, and resolve only registered IDs", { timeout: 30_000 }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "unkernel-wasi-host-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const id = "test/command@1";
	const reference = wasiHostReference(id);
	const malformed = reference.slice();
	malformed[malformed.length - 1] = 0;
	const memory64 = Uint8Array.of(...command.subarray(0, 14), 3, 2, 1, 0, 5, 3, 1, 4, 1, ...command.subarray(36));
	for (const [name, bytes] of [["host", reference], ["guest", command], ["bad", malformed], ["memory64", wasiHostReference("test/memory64@1")]] as const) {
		writeFileSync(path.join(dir, name), bytes, { mode: 0o755 });
	}
	const kernel = await loadKernelModule(readFileSync(process.env.UNKERNEL_TEST_KERNEL ?? bundledKernelUrl));
	const preparedMemory64 = await prepareWasiModule(new Response(memory64));
	const compile = t.mock.method(WebAssembly, "compileStreaming");
	const padded = withLargeCustomSection();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let offset = 0; offset < padded.length; offset += 4096) controller.enqueue(padded.subarray(offset, offset + 4096));
			controller.close();
		},
	});
	// Also exercises PromiseLike<Response> input.
	const prepared = prepareWasiModule(Promise.resolve(new Response(stream)));
	const hostModulesMap = new Map([[id, prepared], ["test/memory64@1", Promise.resolve(preparedMemory64)]]);
	const hostModulesRecord = { [id]: prepared, "test/memory64@1": preparedMemory64 };
	const boot = async () => {
		const vm = await createKernel({ kernel, mounts: { "/mnt/host-wasi": { fs: nodeFs(dir), readOnly: true } } });
		t.after(() => vm.stop());
		assert.ok(vm.vsock);
		return { vm, vsock: vm.vsock };
	};
	const [a, b] = await Promise.all([boot(), boot()]);
	const exec = (vm: typeof a.vm, name: string) => vm.exec(`/mnt/host-wasi/${name}`, [], { user: "root" });
	const aHost = serveWasiPrograms(a.vsock, { hostModules: hostModulesMap });
	const bEmpty = serveWasiPrograms(b.vsock);
	const missing = await exec(b.vm, "host");
	assert.equal(missing.exitCode, 126);
	assert.match(missing.stderr, /not registered/);
	bEmpty.close();
	const bHost = serveWasiPrograms(b.vsock, { hostModules: hostModulesRecord });
	// Wait past kwwasi's 2 s UNSETTLED ctime window so settled identity caching applies.
	await new Promise((r) => setTimeout(r, 2100));
	const hosted = await Promise.all([exec(a.vm, "host"), exec(b.vm, "host")]);
	for (const result of hosted) assert.equal(result.exitCode, 0, result.stderr);
	assert.equal(compile.mock.callCount(), 1);
	assert.equal(aHost.stats.receivedBytes, reference.byteLength);
	assert.equal(bHost.stats.receivedBytes, reference.byteLength);
	// Repeated and concurrent executions reuse the cached identity without re-sending the reference.
	const repeated = await Promise.all([exec(a.vm, "host"), exec(a.vm, "host"), exec(a.vm, "host")]);
	for (const result of repeated) assert.equal(result.exitCode, 0, result.stderr);
	assert.equal(aHost.stats.received, 1);
	assert.equal(aHost.stats.receivedBytes, reference.byteLength);
	assert.equal(aHost.stats.cached, 0);
	const ordinary = await exec(a.vm, "guest");
	assert.equal(ordinary.exitCode, 0, ordinary.stderr);
	assert.equal(aHost.stats.receivedBytes, reference.byteLength + command.byteLength);
	const invalid = await exec(a.vm, "bad");
	assert.equal(invalid.exitCode, 126);
	assert.match(invalid.stderr, /invalid host WASI module reference/);
	const unsupportedMemory = await exec(a.vm, "memory64");
	assert.equal(unsupportedMemory.exitCode, 126);
	assert.match(unsupportedMemory.stderr, /a wasm64 module \(64-bit memory\)/);
});
