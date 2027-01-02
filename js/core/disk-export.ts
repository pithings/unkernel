// SPDX-License-Identifier: MIT
// Copyright (C) 2027 Pooya Parsa <pooya@pi0.io>
// Exporting a disk in use as a kwsparse image (kwsparse.ts) without holding
// it in memory. The image starts with the list of its blocks, so a disk
// (CowDisk, OpfsDisk) is read twice: once for the blocks that are not all
// zeros, then block by block as the reader takes them.
//
// The image is the disk as it was when the export started. The guest writes
// on meanwhile, so before a block that the export has yet to read changes,
// the disk keeps its old content here (ExportState.kept): an export costs
// the memory of the blocks overwritten while it runs, and no more.

import { kwsparseHeader } from "./kwsparse.ts";

/** Most bytes of block data read() returns at once. */
export const EXPORT_CHUNK: number = 1048576;

/** A kwsparse image (uncompressed) read piece by piece. */
export interface DiskExport {
	/** The disk's size in bytes. */
	size: number;
	/** Blocks in the image. */
	blocks: number;
	/** The next bytes of the image (the caller's to keep), or undefined at its end. Rejects if the disk is detached meanwhile. */
	read(): Promise<Uint8Array<ArrayBuffer> | undefined>;
	/** Stop early: the disk keeps nothing for it any more. */
	cancel(): void;
}

/** What a disk remembers of the export it is being read for. */
export class ExportState {
	/** The image's blocks found so far, ascending. */
	indices: number[] = [];
	/** indices[pos] is the next block to hand over. */
	pos = 0;
	/** Blocks from here on were not looked at yet (Infinity once all were). */
	bound = 0;
	/** Blocks changed since the start, as they were then (an empty one: zeros). */
	kept: Map<number, Uint8Array> = new Map();
	/** Why the export cannot go on. */
	error?: Error;

	/** Will the export still read block b, and from the disk? */
	needs(b: number): boolean {
		if (this.error || this.kept.has(b)) return false;
		if (b >= this.bound) return true;
		const a = this.indices;
		let lo = this.pos, hi = a.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1, v = a[mid]!;
			if (v === b) return true;
			if (v < b) lo = mid + 1; else hi = mid - 1;
		}
		return false;
	}

	/** Give up: nothing is kept any more, and the next read() rejects. */
	fail(e: Error): void {
		this.error ??= e;
		this.kept.clear();
	}
}

/** The DiskExport of a state whose blocks are all found: the header, then next() until it has nothing left; end() is called once. */
export function diskExport(ex: ExportState, size: number, blockSize: number, next: () => Promise<Uint8Array<ArrayBuffer>>, end: () => void): DiskExport {
	let started = false, ended = false;
	const finish = () => {
		if (ended) return;
		ended = true;
		ex.kept.clear();
		end();
	};
	return {
		size,
		blocks: ex.indices.length,
		async read() {
			if (ended && !ex.error) return undefined;
			try {
				if (ex.error) throw ex.error;
				if (!started) {
					started = true;
					return kwsparseHeader(size, blockSize, ex.indices) as Uint8Array<ArrayBuffer>;
				}
				if (ex.pos < ex.indices.length) {
					const chunk = await next();
					if (ex.error) throw ex.error;
					return chunk;
				}
			} catch (e) {
				finish();
				throw e;
			}
			finish();
			return undefined;
		},
		cancel: finish,
	};
}

/** The image as a stream, read only as fast as it is consumed. */
export function exportStream(e: DiskExport): ReadableStream<Uint8Array<ArrayBuffer>> {
	return new ReadableStream({
		async pull(c) {
			const chunk = await e.read();
			if (chunk) c.enqueue(chunk);
			else c.close();
		},
		cancel() { e.cancel(); },
	}, { highWaterMark: 0 });
}

/** The whole image in parts: Blobs, so that a browser can keep them out of the JS heap. */
export async function exportParts(e: DiskExport): Promise<{ size: number; blocks: number; parts: BlobPart[] }> {
	const parts: BlobPart[] = [];
	for (let chunk; (chunk = await e.read());) parts.push(parts.length ? new Blob([chunk]) : chunk);
	return { size: e.size, blocks: e.blocks, parts };
}
