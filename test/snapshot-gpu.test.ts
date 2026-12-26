// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The renderer blob (gpuBytes) in the KWSNAP1 file: an opaque section
// between the input and the memory chunks, in version 3 files only, which
// may also have CowDisk overlays after the chunks (as version 2 files do).
// And what a worker posts
// to its owner (toOwner): the gpu bytes transferred, an ArrayBuffer memory
// transferred, a shared one (newSnapshotMemory, from 2 GiB) by reference,
// which encodes as an ArrayBuffer copy does.
//
//   node --test test/snapshot-gpu.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { SHARED_SNAPSHOT_BYTES, copySnapshotMemory, decodeSnapshot, encodeSnapshot, newSnapshotMemory, receivedSnapshot, sentSnapshot, type KernelSnapshot } from "../js/core/snapshot.ts";
import { encodeOverlay } from "../js/core/block.ts";
import { toOwner } from "../js/core/worker-serve.ts";

const CHUNK = 65536;

function snap(gpu?: Uint8Array, overlay?: Map<number, Uint8Array>): KernelSnapshot {
	const memory = new Uint8Array(3 * CHUNK); // chunks 0 and 2 used, 1 zero
	memory[5] = 7;
	memory[2 * CHUNK + 9] = 9;
	return {
		version: 1, fingerprint: "fp", cpus: 1, memory64: false, memory, freeBytes: 0, monotonicMs: 12, consoleSize: 0,
		input: Uint8Array.of(10, 11), disks: overlay ? [{ ...disk, overlay }] : [], devices: {}, ...(gpu ? { gpu } : {}),
	};
}

const disk = { name: "data.img", identity: "base:1", gen: 0 };
/** A forkDisks overlay: block 0 written, block 5 written as zeros. */
const overlayOf = () => new Map([[0, new Uint8Array(4096).fill(3)], [5, new Uint8Array(0)]]);

function headerOf(bytes: Uint8Array): { h: Record<string, unknown>; end: number } {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const hlen = dv.getUint32(8, true);
	return { h: JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + hlen))), end: 12 + hlen };
}

/** The documented layout, built by hand: MAGIC, u32 header length, JSON header, input, [gpu], chunks, [overlays]. */
function handBuilt(s: KernelSnapshot, header: object, gpu?: Uint8Array, overlays: Uint8Array[] = []): Uint8Array {
	const hb = new TextEncoder().encode(JSON.stringify(header));
	const parts: Uint8Array[] = [new TextEncoder().encode("KWSNAP1\n"), new Uint8Array(4), hb, s.input];
	new DataView(parts[1]!.buffer).setUint32(0, hb.length, true);
	if (gpu) parts.push(gpu);
	for (const c of [0, 2]) {
		const idx = new Uint8Array(4);
		new DataView(idx.buffer).setUint32(0, c, true);
		parts.push(idx, s.memory.subarray(c * CHUNK, (c + 1) * CHUNK));
	}
	parts.push(...overlays);
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let p = 0;
	for (const part of parts) { out.set(part, p); p += part.length; }
	return out;
}

const baseHeader = (s: KernelSnapshot, gpuBytes?: number) => ({
	version: gpuBytes ? 3 : 1, fingerprint: s.fingerprint, cpus: 1, memory64: false, memoryBytes: s.memory.byteLength,
	freeBytes: 0, monotonicMs: 12, consoleSize: 0, inputBytes: 2, ...(gpuBytes ? { gpuBytes } : {}), chunks: 2, disks: [], devices: {},
});

test("round trip keeps gpu bytes", () => {
	const gpu = Uint8Array.of(1, 2, 3);
	const s = snap(gpu);
	const bytes = encodeSnapshot(s);
	assert.equal(headerOf(bytes).h.gpuBytes, 3);
	const out = decodeSnapshot(bytes);
	assert.deepEqual(out.gpu, gpu);
	assert.deepEqual(out.memory, s.memory);
	assert.deepEqual(out.input, s.input);
});

test("a file with gpu bytes is version 3, one without them version 1 (2 with overlays); each decodes, another version is refused", () => {
	const gpu = Uint8Array.of(1, 2, 3);
	// versions 1 and 2 are what a decoder from before the gpu bytes takes: it refuses this file by its version
	assert.equal(headerOf(encodeSnapshot(snap(gpu))).h.version, 3);
	assert.equal(headerOf(encodeSnapshot(snap(gpu, overlayOf()))).h.version, 3);
	assert.equal(headerOf(encodeSnapshot(snap())).h.version, 1);
	assert.equal(headerOf(encodeSnapshot(snap(undefined, overlayOf()))).h.version, 2);
	assert.deepEqual(decodeSnapshot(encodeSnapshot(snap(gpu))).gpu, gpu);
	for (const v of [0, 4, "3"]) {
		const bytes = handBuilt(snap(gpu), { ...baseHeader(snap(gpu), 3), version: v }, gpu);
		assert.throws(() => decodeSnapshot(bytes), { message: `unsupported snapshot version ${v}` }, String(v));
	}
});

test("gpu bytes and disk overlays in one file: the gpu bytes after the input, the overlays after the chunks; both come back", () => {
	const gpu = Uint8Array.of(4, 5, 6, 7);
	const s = snap(gpu, overlayOf());
	const bytes = encodeSnapshot(s);
	const o = encodeOverlay(overlayOf());
	assert.deepEqual(bytes, handBuilt(s, { ...baseHeader(s, 4), disks: [{ ...disk, overlayBytes: o.length }] }, gpu, [o]));
	const out = decodeSnapshot(bytes);
	assert.deepEqual(out.gpu, gpu);
	assert.deepEqual(out.memory, s.memory);
	assert.deepEqual(out.input, s.input);
	assert.equal(out.disks.length, 1);
	const { overlay, ...state } = out.disks[0]!;
	assert.deepEqual(state, disk);
	assert.deepEqual([...overlay!.keys()], [0, 5]);
	assert.deepEqual(overlay!.get(0), new Uint8Array(4096).fill(3));
	assert.equal(overlay!.get(5)!.length, 0);
	// cut inside the overlay, or with a byte more: refused as in version 2
	assert.throws(() => decodeSnapshot(bytes.subarray(0, -1)), /invalid disk overlay length/);
	const longer = new Uint8Array(bytes.length + 1);
	longer.set(bytes);
	assert.throws(() => decodeSnapshot(longer), /invalid disk overlay data/);
});

test("version 1 and version 2 files (forkDisks overlays, no gpu bytes) decode as before, with their overlays", () => {
	const s1 = snap();
	const one = decodeSnapshot(handBuilt(s1, baseHeader(s1)));
	assert.deepEqual(one.memory, s1.memory);
	assert.deepEqual(one.disks, []);
	assert.equal("gpu" in one, false);
	const s2 = snap(undefined, overlayOf());
	const o = encodeOverlay(overlayOf());
	const two = handBuilt(s2, { ...baseHeader(s2), version: 2, disks: [{ ...disk, overlayBytes: o.length }] }, undefined, [o]);
	assert.deepEqual(encodeSnapshot(s2), two);
	const out = decodeSnapshot(two);
	assert.equal("gpu" in out, false);
	assert.deepEqual(out.memory, s2.memory);
	assert.deepEqual(out.disks[0]!.overlay!.get(0), new Uint8Array(4096).fill(3));
	assert.equal(out.disks[0]!.overlay!.get(5)!.length, 0);
	// version 2 without an overlay is still refused
	assert.throws(() => decodeSnapshot(handBuilt(s1, { ...baseHeader(s1), version: 2 })), /invalid disk overlay data/);
});

test("gpuBytes only in a version 3 file, and there always", () => {
	const gpu = Uint8Array.of(1, 2, 3);
	const s = snap(gpu);
	for (const version of [1, 2]) {
		const bytes = handBuilt(s, { ...baseHeader(s, 3), version }, gpu);
		assert.throws(() => decodeSnapshot(bytes), { message: `snapshot: gpuBytes in a version ${version} file` }, String(version));
	}
	const none = snap();
	assert.throws(() => decodeSnapshot(handBuilt(none, { ...baseHeader(none), version: 3 })), { message: "snapshot: bad gpuBytes undefined" });
});

test("no gpu, no key", () => {
	const s = snap();
	const bytes = encodeSnapshot(s);
	assert.equal("gpuBytes" in headerOf(bytes).h, false);
	assert.deepEqual(bytes, handBuilt(s, baseHeader(s)));
});

test("old file decodes", () => {
	const s = snap();
	const out = decodeSnapshot(handBuilt(s, baseHeader(s)));
	assert.equal(out.gpu, undefined);
	assert.equal("gpu" in out, false);
	assert.deepEqual(out.memory, s.memory);
	assert.deepEqual(out.input, s.input);
});

test("empty gpu is no gpu", () => {
	const s = { ...snap(), gpu: new Uint8Array(0) };
	const bytes = encodeSnapshot(s);
	assert.equal("gpuBytes" in headerOf(bytes).h, false);
	assert.deepEqual(bytes, encodeSnapshot(snap()));
	assert.equal(decodeSnapshot(bytes).gpu, undefined);
});

test("gpuBytes sits right after inputBytes and the gpu bytes after the input", () => {
	const gpu = Uint8Array.of(4, 5, 6, 7);
	const s = snap(gpu);
	const bytes = encodeSnapshot(s);
	const { h, end } = headerOf(bytes);
	const keys = Object.keys(h);
	assert.equal(keys[keys.indexOf("inputBytes") + 1], "gpuBytes");
	assert.deepEqual(bytes, handBuilt(s, baseHeader(s, 4), gpu));
	assert.deepEqual(bytes.subarray(end, end + 2), s.input);
	assert.deepEqual(bytes.subarray(end + 2, end + 6), gpu);
});

test("sent and received keep gpu", () => {
	const gpu = Uint8Array.of(1, 2, 3);
	const s = snap(gpu);
	const sent = sentSnapshot(s);
	assert.deepEqual(sent.gpu, gpu);
	const got = receivedSnapshot(structuredClone(sent));
	assert.deepEqual(got.gpu, gpu);
	const dec = receivedSnapshot(sentSnapshot(decodeSnapshot(encodeSnapshot(s))));
	assert.deepEqual(dec.gpu, gpu);
});

test("toOwner: an ArrayBuffer memory is transferred, a shared one crosses by reference and encodes as the ArrayBuffer copy; the gpu bytes are transferred", () => {
	assert.equal(SHARED_SNAPSHOT_BYTES, 2 ** 31);
	assert.ok(newSnapshotMemory(4 * CHUNK).buffer instanceof ArrayBuffer, "under 2 GiB: an ArrayBuffer");
	const mem = new Uint8Array(4 * CHUNK);
	mem[5] = 7;
	mem[CHUNK + 3] = 1; // in a free page: left out
	mem[3 * CHUNK + 9] = 9;
	const free = new Uint8Array(32);
	free[2] = 0x01; // page 16, the first of chunk 1
	const s = (memory: Uint8Array, freeBytes: number): KernelSnapshot => ({ ...snap(Uint8Array.of(1, 2, 3)), memory, freeBytes });
	for (const [f, bits] of [[free, 64], [null, 0]] as const) {
		const plain = copySnapshotMemory(mem, f, bits);
		assert.ok(plain.memory.buffer instanceof ArrayBuffer);
		// what newSnapshotMemory gives a memory of 2 GiB or more, at a test's size
		const shared = new Uint8Array(new SharedArrayBuffer(mem.byteLength, { maxByteLength: mem.byteLength }), 0, mem.byteLength);
		shared.set(plain.memory);
		const want = encodeSnapshot(s(plain.memory, plain.freeBytes));
		assert.deepEqual(encodeSnapshot(s(shared, plain.freeBytes)), want);
		const [sentPlain, movePlain] = toOwner(s(plain.memory, plain.freeBytes));
		assert.ok(movePlain.includes(plain.memory.buffer as ArrayBuffer), "the ArrayBuffer is transferred");
		assert.ok(movePlain.includes(sentPlain.gpu!.buffer as ArrayBuffer));
		const [sentShared, moveShared] = toOwner(s(shared, plain.freeBytes));
		assert.ok(!moveShared.some((b) => (b as unknown) === shared.buffer), "the SharedArrayBuffer is not in the transfer list");
		assert.ok(moveShared.includes(sentShared.gpu!.buffer as ArrayBuffer));
		const crossed = receivedSnapshot(structuredClone(sentShared, { transfer: moveShared }));
		assert.deepEqual(encodeSnapshot(crossed), want);
		crossed.memory[1] = 5;
		assert.equal(shared[1], 5, "posted by reference: the same memory");
	}
});

test("a hostile gpuBytes: zero, negative, fractional, past 2 GiB or past the file, refused", () => {
	const s = snap();
	const gpu = Uint8Array.of(1, 2, 3, 4);
	for (const bad of [0, -1, -4, 1.5, 0.25, "4", null, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
		const bytes = handBuilt(s, { ...baseHeader(s), version: 3, gpuBytes: bad }, gpu);
		assert.throws(() => decodeSnapshot(bytes), { message: `snapshot: bad gpuBytes ${bad}` }, String(bad));
	}
	// larger than what follows the input: the gpu bytes, both chunks and one byte more
	const rest = 4 + 2 * (4 + CHUNK);
	const tooLarge = handBuilt(s, baseHeader(s, rest + 1), gpu);
	assert.throws(() => decodeSnapshot(tooLarge), { message: `snapshot: the file ended early (gpuBytes ${rest + 1}, ${rest} bytes left)` });
});

test("a file cut inside its gpu bytes is refused", () => {
	const gpu = new Uint8Array(1000).map((_, i) => i);
	const bytes = encodeSnapshot(snap(gpu));
	const { end } = headerOf(bytes);
	for (const at of [end + 2, end + 2 + 1, end + 2 + 999]) {
		const cut = bytes.slice(0, at);
		assert.throws(() => decodeSnapshot(cut), { message: `snapshot: the file ended early (gpuBytes 1000, ${at - end - 2} bytes left)` }, String(at));
	}
	// cut one byte later, inside the first chunk: the gpu bytes are whole
	assert.deepEqual(decodeSnapshot(bytes).gpu, gpu);
});
