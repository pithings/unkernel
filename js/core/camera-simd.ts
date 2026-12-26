// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Lazy Wasm SIMD128 acceleration for camera-pixels.ts and va.ts (built from
// camera-simd.zig). Instantiated on first call; returns false when Wasm SIMD
// is unavailable so callers fall back to pure JS. Universal.

import type { PlaneLayout } from "./camera-pixels.ts";

const MEM_PAGES = 2;
const MEM_BYTES = MEM_PAGES * 65536;

/** @internal Base64-encoded camera-simd.wasm (built from camera-simd.zig with Zig 0.16.0). */
export const CAMERA_SIMD_WASM_B64 =
	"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" +
	"IARJDQALCyAKQQJqIgogBUkNAAsLCw==";

interface CameraSimdExports {
	rgba_to_420(inOff: number, yOff: number, uOff: number, vOff: number, width: number, rows: number, planar: number): void;
	rgba_to_yuyv(inOff: number, outOff: number, width: number, rows: number): void;
	interleave_uv(uOff: number, vOff: number, outOff: number, count: number): void;
	deinterleave_uv(inOff: number, uOff: number, vOff: number, count: number): void;
	yuv420_to_yuyv_row(yOff: number, uOff: number, vOff: number, outOff: number, width: number, isNv12: number): void;
}

interface SimdState {
	fn: CameraSimdExports;
	mem: Uint8Array;
}

let cached: SimdState | null | undefined;

function decodeBase64(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function getSimd(): SimdState | null {
	if (cached !== undefined) return cached;
	try {
		const memory = new WebAssembly.Memory({ initial: MEM_PAGES, maximum: MEM_PAGES });
		const mod = new WebAssembly.Module(decodeBase64(CAMERA_SIMD_WASM_B64) as Uint8Array<ArrayBuffer>);
		const inst = new WebAssembly.Instance(mod, { env: { memory } });
		cached = { fn: inst.exports as unknown as CameraSimdExports, mem: new Uint8Array(memory.buffer) };
	} catch {
		cached = null;
	}
	return cached;
}

/** @internal True if the Wasm SIMD128 pixel module loaded on this engine. */
export function cameraSimdAvailable(): boolean {
	return getSimd() !== null;
}

function asBytes(src: ArrayLike<number>): Uint8Array | null {
	if (src instanceof Uint8Array) return src;
	if (src instanceof Uint8ClampedArray) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
	return null;
}

/** The plane's rows are all inside `src` (else the plain loops, which read missing bytes as 0). */
function planeFits(src: Uint8Array, p: PlaneLayout, rowBytes: number, rows: number): boolean {
	return p.offset >= 0 && p.stride >= 0 && p.offset + (rows - 1) * p.stride + rowBytes <= src.length;
}

/** @internal Accelerated RGBA -> I420/NV12; returns false if fallback is needed. */
export function rgbaTo420Simd(src: ArrayLike<number>, width: number, height: number, out: Uint8Array, planar: boolean): boolean {
	if (width < 16 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) return false;
	const bytes = asBytes(src);
	if (!bytes || bytes.length < width * height * 4 || out.length < width * height * 3 / 2) return false;
	const simd = getSimd();
	if (!simd) return false;
	const pairBytes = width * 11; // 2 rows RGBA (8w) + 2 rows Y (2w) + 1 row chroma (w)
	const maxPairs = Math.floor(MEM_BYTES / pairBytes);
	if (maxPairs < 1) return false;
	const { fn, mem } = simd;
	const w4 = width * 4, cw = width >> 1, n = width * height;
	const uvBase = n, vBase = n + (n >> 2);
	const pl = planar ? 1 : 0;
	for (let y = 0; y < height;) {
		const pairs = Math.min(maxPairs, (height - y) >> 1);
		const rows = pairs << 1;
		const inBytes = rows * w4;
		const yBytes = rows * width;
		const yOff = inBytes;
		const uOff = yOff + yBytes;
		const cBytes = pairs * cw;
		const vOff = planar ? uOff + cBytes : uOff;
		mem.set(bytes.subarray(y * w4, y * w4 + inBytes), 0);
		fn.rgba_to_420(0, yOff, uOff, vOff, width, rows, pl);
		out.set(mem.subarray(yOff, yOff + yBytes), y * width);
		const cy = y >> 1;
		if (planar) {
			out.set(mem.subarray(uOff, uOff + cBytes), uvBase + cy * cw);
			out.set(mem.subarray(vOff, vOff + cBytes), vBase + cy * cw);
		} else {
			out.set(mem.subarray(uOff, uOff + pairs * width), uvBase + cy * width);
		}
		y += rows;
	}
	return true;
}

/** @internal Accelerated RGBA -> YUYV; returns false if fallback is needed. */
export function rgbaToYuyvSimd(src: ArrayLike<number>, width: number, height: number, out: Uint8Array): boolean {
	if (width < 16 || height < 1 || (width & 1) !== 0) return false;
	const bytes = asBytes(src);
	if (!bytes || bytes.length < width * height * 4 || out.length < width * height * 2) return false;
	const simd = getSimd();
	if (!simd) return false;
	const rowBytes = width * 6; // RGBA (4w) + YUYV (2w)
	const maxRows = Math.floor(MEM_BYTES / rowBytes);
	if (maxRows < 1) return false;
	const { fn, mem } = simd;
	const w4 = width * 4, w2 = width * 2;
	for (let y = 0; y < height;) {
		const rows = Math.min(maxRows, height - y);
		const inBytes = rows * w4;
		const outBytes = rows * w2;
		mem.set(bytes.subarray(y * w4, y * w4 + inBytes), 0);
		fn.rgba_to_yuyv(0, inBytes, width, rows);
		out.set(mem.subarray(inBytes, inBytes + outBytes), y * w2);
		y += rows;
	}
	return true;
}

/** @internal Interleave planar U and V planes into NV12 UV plane; returns false if fallback is needed. */
export function interleaveUvSimd(
	srcU: Uint8Array, uOff0: number, uStride: number,
	srcV: Uint8Array, vOff0: number, vStride: number,
	dst: Uint8Array, dstOff0: number, dstStride: number,
	cw: number, ch: number,
): boolean {
	if (cw < 16 || ch < 1) return false;
	const simd = getSimd();
	if (!simd) return false;
	const { fn, mem } = simd;
	const chunkCap = 32768; // U [0..32K), V [32K..64K), UV [64K..128K)
	if (uStride === cw && vStride === cw && dstStride === cw * 2) {
		const total = cw * ch;
		for (let at = 0; at < total;) {
			const n = Math.min(chunkCap, total - at);
			mem.set(srcU.subarray(uOff0 + at, uOff0 + at + n), 0);
			mem.set(srcV.subarray(vOff0 + at, vOff0 + at + n), chunkCap);
			fn.interleave_uv(0, chunkCap, chunkCap * 2, n);
			dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n * 2), dstOff0 + at * 2);
			at += n;
		}
		return true;
	}
	if (cw > chunkCap) return false;
	const maxRows = Math.floor(chunkCap / cw);
	for (let y = 0; y < ch;) {
		const rows = Math.min(maxRows, ch - y);
		for (let r = 0; r < rows; r++) {
			const u = uOff0 + (y + r) * uStride;
			const v = vOff0 + (y + r) * vStride;
			mem.set(srcU.subarray(u, u + cw), r * cw);
			mem.set(srcV.subarray(v, v + cw), chunkCap + r * cw);
		}
		fn.interleave_uv(0, chunkCap, chunkCap * 2, rows * cw);
		for (let r = 0; r < rows; r++) {
			const o = chunkCap * 2 + r * cw * 2;
			dst.set(mem.subarray(o, o + cw * 2), dstOff0 + (y + r) * dstStride);
		}
		y += rows;
	}
	return true;
}

/** @internal Deinterleave NV12 UV plane into planar U and V planes; returns false if fallback is needed. */
export function deinterleaveUvSimd(
	src: Uint8Array, uvOff0: number, uvStride: number,
	dst: Uint8Array, uOff0: number, vOff0: number,
	cw: number, ch: number,
): boolean {
	if (cw < 16 || ch < 1) return false;
	const simd = getSimd();
	if (!simd) return false;
	const { fn, mem } = simd;
	const chunkCap = 32768; // UV [0..64K), U [64K..96K), V [96K..128K)
	if (uvStride === cw * 2) {
		const total = cw * ch;
		for (let at = 0; at < total;) {
			const n = Math.min(chunkCap, total - at);
			mem.set(src.subarray(uvOff0 + at * 2, uvOff0 + (at + n) * 2), 0);
			fn.deinterleave_uv(0, chunkCap * 2, chunkCap * 3, n);
			dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n), uOff0 + at);
			dst.set(mem.subarray(chunkCap * 3, chunkCap * 3 + n), vOff0 + at);
			at += n;
		}
		return true;
	}
	if (cw > chunkCap) return false;
	const maxRows = Math.floor(chunkCap / cw);
	for (let y = 0; y < ch;) {
		const rows = Math.min(maxRows, ch - y);
		for (let r = 0; r < rows; r++) {
			const c = uvOff0 + (y + r) * uvStride;
			mem.set(src.subarray(c, c + cw * 2), r * cw * 2);
		}
		const n = rows * cw;
		fn.deinterleave_uv(0, chunkCap * 2, chunkCap * 3, n);
		dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n), uOff0 + y * cw);
		dst.set(mem.subarray(chunkCap * 3, chunkCap * 3 + n), vOff0 + y * cw);
		y += rows;
	}
	return true;
}

/** @internal Accelerated 4:2:0 (I420 or NV12) -> YUYV; returns false if fallback is needed. */
export function yuv420ToYuyvSimd(
	src: Uint8Array, yp: PlaneLayout, up: PlaneLayout, vp: PlaneLayout,
	isNv12: boolean, width: number, height: number, out: Uint8Array,
): boolean {
	if (width < 16 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) return false;
	const cw = width >> 1, ch = height >> 1, w2 = width * 2;
	if (out.length < w2 * height || !planeFits(src, yp, width, height)) return false;
	if (isNv12 ? !planeFits(src, up, width, ch) : !planeFits(src, up, cw, ch) || !planeFits(src, vp, cw, ch)) return false;
	const simd = getSimd();
	if (!simd) return false;
	// Scratch layout per 2 rows: Y0 (w) + Y1 (w) + chroma (w) + YUYV0 (2w) + YUYV1 (2w) = 7w
	if (width * 7 > MEM_BYTES) return false;
	const { fn, mem } = simd;
	const y0Off = 0;
	const y1Off = width;
	const uOff = y1Off + width;
	const vOff = isNv12 ? uOff : uOff + cw;
	const out0Off = uOff + width;
	const out1Off = out0Off + w2;
	const nv = isNv12 ? 1 : 0;
	for (let y = 0; y < height; y += 2) {
		const yi0 = yp.offset + y * yp.stride;
		const yi1 = yi0 + yp.stride;
		const cy = y >> 1;
		mem.set(src.subarray(yi0, yi0 + width), y0Off);
		mem.set(src.subarray(yi1, yi1 + width), y1Off);
		if (isNv12) {
			const c = up.offset + cy * up.stride;
			mem.set(src.subarray(c, c + width), uOff);
		} else {
			const u = up.offset + cy * up.stride;
			const v = vp.offset + cy * vp.stride;
			mem.set(src.subarray(u, u + cw), uOff);
			mem.set(src.subarray(v, v + cw), vOff);
		}
		fn.yuv420_to_yuyv_row(y0Off, uOff, vOff, out0Off, width, nv);
		fn.yuv420_to_yuyv_row(y1Off, uOff, vOff, out1Off, width, nv);
		out.set(mem.subarray(out0Off, out0Off + w2 * 2), y * w2);
	}
	return true;
}
