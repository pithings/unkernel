// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The virtio-gpu 2D model (graphics/js/virtio-gpu.ts) on a split ring
// (js/core/virtio.ts) without a kernel: transfers of every pixel format
// against a plain byte loop, from contiguous, scattered and short backings,
// full and partial rectangles, on plain and shared memories that grow, and
// what a transfer may not reach.
//
//   node --test graphics/test/virtio-gpu.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DisplaySource } from "../../js/core/display.ts";
import { FORMATS, GPU_CMD, GPU_RESP, VirtioGpu } from "../js/virtio-gpu.ts";
import { Virtqueue } from "../../js/core/virtio.ts";

const NUM = 8, DESC = 0, AVAIL = 0x100, USED = 0x200, REQ = 0x1000, ANS = 0x8000, DATA = 0x10000;
const FENCE = 1, RING_IDX = 2;

function device(shared: boolean) {
	const memory = new WebAssembly.Memory({ initial: 40, maximum: 64, shared });
	let source: DisplaySource | null = null;
	const gpu = new VirtioGpu({
		memory: () => memory,
		display: { wantedSize: () => ({ width: 640, height: 480 }), setScanout: (s) => void (source = s) },
	});
	const q = new Virtqueue(0, NUM, DESC, AVAIL, USED, () => memory, () => {});
	let sent = 0;
	/** Send a command split over two readable buffers, its answer over `answer` writable ones. */
	const send = (type: number, words: number[], flags = 0, answer = 1): DataView => {
		const dv = new DataView(memory.buffer);
		const len = 24 + 4 * words.length;
		new Uint8Array(memory.buffer, REQ, len).fill(0);
		dv.setUint32(REQ, type, true);
		dv.setUint32(REQ + 4, flags, true);
		dv.setBigUint64(REQ + 8, 0x1122334455667788n + BigInt(sent), true);
		dv.setUint32(REQ + 16, 0xa1b2c3d4, true);
		dv.setUint8(REQ + 20, 5);
		words.forEach((w, i) => dv.setUint32(REQ + 24 + 4 * i, w, true));
		const bufs = [[REQ, 10, 0], [REQ + 10, len - 10, 0], ...(answer === 1 ? [[ANS, 24, 2]] : [[ANS, 7, 2], [ANS + 7, 17, 2]])];
		bufs.forEach(([addr, n, f], i) => {
			dv.setBigUint64(DESC + 16 * i, BigInt(addr!), true);
			dv.setUint32(DESC + 16 * i + 8, n!, true);
			dv.setUint16(DESC + 16 * i + 12, f! | (i + 1 < bufs.length ? 1 : 0), true);
			dv.setUint16(DESC + 16 * i + 14, i + 1, true);
		});
		dv.setUint16(AVAIL + 4 + 2 * (sent % NUM), 0, true);
		dv.setUint16(AVAIL + 2, ++sent & 0xffff, true);
		gpu.notify(q);
		assert.equal(dv.getUint16(USED + 2, true), sent & 0xffff, "the chain was not returned");
		assert.equal(dv.getUint32(USED + 4 + 8 * ((sent - 1) % NUM) + 4, true), 24);
		return new DataView(memory.buffer.slice(ANS, ANS + 24));
	};
	const ok = (type: number, words: number[]) => assert.equal(send(type, words).getUint32(0, true), GPU_RESP.OK_NODATA);
	return { memory, send, ok, pixels: () => source!.pixels()! };
}

type Range = [addr: number, len: number];

/** `total` bytes of backing in one run, in adjacent entries, or scattered (an empty entry and odd lengths among them). */
function layout(kind: string, total: number): Range[] {
	if (kind === "contiguous") return [[DATA, total]];
	const out: Range[] = [];
	for (let off = 0, i = 0; off < total; i++) {
		const len = Math.min(kind === "adjacent" ? 4096 : [4096, 1021, 0, 8192, 7][i % 5]!, total - off);
		// Scattered: the entries go down in memory, so that none follows the one before.
		out.push([kind === "adjacent" ? DATA + off : DATA + total - off - len, len]);
		off += len;
	}
	return out;
}

function check(shared: boolean): void {
	const dev = device(shared);
	let id = 0, seed = 1;
	for (const [format, order] of Object.entries(FORMATS)) for (const kind of ["contiguous", "adjacent", "scattered", "short"]) {
		// 257 x 131 pixels: rows and pages do not line up.
		const width = 257, height = 131, stride = width * 4, size = stride * height;
		const ranges = layout(kind === "short" ? "scattered" : kind, kind === "short" ? size - 40 * stride - 6 : size);
		id++;
		dev.ok(GPU_CMD.RESOURCE_CREATE_2D, [id, Number(format), width, height]);
		dev.ok(GPU_CMD.RESOURCE_ATTACH_BACKING, [id, ranges.length, ...ranges.flatMap(([addr, len]) => [addr, 0, len, 0])]);
		const want = new Uint8Array(size);
		const direct = order[0] === 0;
		const transfer = (x: number, y: number, w: number, h: number) => {
			const mem = new Uint8Array(dev.memory.buffer);
			const back = new Uint8Array(size);
			let have = 0;
			for (const [addr, len] of ranges) back.set(mem.subarray(addr, addr + len), have), (have += len);
			for (let r = y; r < y + h; r++) for (let at = r * stride + x * 4, end = at + w * 4; at < end; at += 4) for (let c = 0; c < 4; c++) {
				// Past the backing: the bytes stay as they are, or are zeros to convert.
				if (direct) want[at + c] = at + c < have ? back[at + c]! : want[at + c]!;
				else want[at + c] = c === 3 ? 0xff : back[at + order[c]!]!;
			}
		};
		const paint = () => {
			const mem = new Uint8Array(dev.memory.buffer, DATA, size);
			for (let i = 0; i < size; i++) mem[i] = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 16;
		};
		const same = (what: string) => assert.ok(Buffer.compare(dev.pixels(), want) === 0, `format ${format}, ${kind}, ${what}`);
		paint();
		dev.ok(GPU_CMD.SET_SCANOUT, [0, 0, width, height, 0, id]);
		transfer(0, 0, width, height);
		same("scanout");
		for (const [x, y, w, h] of [[0, 0, width, height], [0, 7, width, 90], [3, 5, 101, 120], [256, 0, 1, 131], [9, 9, 0, 9]]) {
			paint();
			dev.ok(GPU_CMD.TRANSFER_TO_HOST_2D, [x!, y!, w!, h!, y! * stride + x! * 4, 0, id, 0]);
			transfer(x!, y!, w!, h!);
			same(`${w}x${h}+${x}+${y}`);
		}
		// A grown memory has another buffer: a kept view of the old one is detached or too short.
		if (id % 4 === 0) dev.memory.grow(1);
	}
}

test("2D transfers match a plain conversion", () => {
	check(false);
	check(true);
});

test("a transfer stays inside its backing and its resource", () => {
	const dev = device(false);
	const size = dev.memory.buffer.byteLength;
	const status = (type: number, words: number[]) => dev.send(type, words).getUint32(0, true);
	new Uint8Array(dev.memory.buffer, DATA, 8192).fill(0x55);
	dev.ok(GPU_CMD.RESOURCE_CREATE_2D, [1, 2, 16, 16]);
	for (const [lo, hi, len] of [[size - 4, 0, 8], [DATA, 1, 4], [0, 0xffffffff, 0xffffffff]])
		assert.equal(status(GPU_CMD.RESOURCE_ATTACH_BACKING, [1, 2, DATA, 0, 4, 0, lo!, hi!, len!, 0]), GPU_RESP.ERR_INVALID_PARAMETER);
	// Only empty entries: nothing to copy.
	dev.ok(GPU_CMD.RESOURCE_ATTACH_BACKING, [1, 2, DATA, 0, 0, 0, DATA, 0, 0, 0]);
	dev.ok(GPU_CMD.SET_SCANOUT, [0, 0, 16, 16, 0, 1]);
	assert.ok(dev.pixels().every((b) => b === 0));
	// Adjacent entries (merged), the last short of the resource by half a row.
	dev.ok(GPU_CMD.RESOURCE_ATTACH_BACKING, [1, 2, DATA, 0, 512, 0, DATA + 512, 0, 480, 0]);
	for (const [lo, hi] of [[992, 0], [1024, 0], [0, 1], [0xffffffff, 0xffffffff]]) {
		dev.ok(GPU_CMD.TRANSFER_TO_HOST_2D, [0, 0, 16, 16, lo!, hi!, 1, 0]);
		assert.ok(dev.pixels().every((b) => b === 0), `offset ${hi}:${lo}`);
	}
	for (const r of [[1, 0, 16, 1], [0, 16, 1, 1], [0xffffffff, 0, 2, 1], [0, 1, 1, 0xffffffff]])
		assert.equal(status(GPU_CMD.TRANSFER_TO_HOST_2D, [...r, 0, 0, 1, 0]), GPU_RESP.ERR_INVALID_PARAMETER);
	assert.ok(dev.pixels().every((b) => b === 0));
	dev.ok(GPU_CMD.TRANSFER_TO_HOST_2D, [0, 0, 16, 16, 0, 0, 1, 0]);
	assert.ok(dev.pixels().every((b, i) => b === (i < 992 ? 0x55 : 0)));
});

test("an answer carries the fence fields of a fenced request only", () => {
	const { send } = device(false);
	for (const answer of [1, 2]) {
		const plain = send(GPU_CMD.RESOURCE_FLUSH, new Array(6).fill(0), RING_IDX, answer);
		assert.deepEqual([plain.getUint32(4, true), plain.getBigUint64(8, true), plain.getUint32(16, true), plain.getUint8(20)], [0, 0n, 0, 0]);
		const fenced = send(GPU_CMD.RESOURCE_FLUSH, new Array(6).fill(0), FENCE | RING_IDX | 0x100, answer);
		assert.equal(fenced.getUint32(4, true), FENCE | RING_IDX);
		assert.equal(fenced.getBigUint64(8, true) >> 8n, 0x11223344556677n);
		assert.equal(fenced.getUint32(16, true), 0xa1b2c3d4);
		assert.equal(fenced.getUint8(20), 5);
	}
});
