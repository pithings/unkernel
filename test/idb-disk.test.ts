// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Unit tests for the IndexedDB data disk (web/disk.ts: IdbStore under
// openDataDisk() and importDataDisk(), the default backend) over an
// in-memory IndexedDB (idb-fake.ts): an import with a machine snapshot's uid
// and generation, and a snapshot that travels with its exported data disk
// to another browser.
//
//   node --test test/idb-disk.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import type { CowDisk, DiskSnapshotState } from "../js/core/block.ts";
import { encodeKwsparse } from "../js/core/kwsparse.ts";
import { snapshotDiskMismatch } from "../js/core/snapshot.ts";
import { importDataDisk, openDataDisk } from "../js/web/disk.ts";
import { FakeIdbFactory, inProfile } from "./idb-fake.ts";

const B = 4096;
const MiB = 1048576;
const DB = "kwdisk:kwdata-v1";
const fill = (v: number, n = B) => new Uint8Array(n).fill(v);
const quiet = { log: () => {} };

async function rd(d: CowDisk, off: number, len: number): Promise<Uint8Array> {
	const v = new Uint8Array(len);
	await d.read(off, [v]);
	return v;
}

/** The small template the data disk tests seed from. */
function template(size = 64 * MiB) {
	return { size, bytes: encodeKwsparse({ size, blocks: [[0, fill(0xa0)], [1, fill(0xa1)], [3, fill(0xa3)]] }) };
}

const identity = (size: number, uid: string) => `store ${DB} kwdata-v1 size=${size} bs=${B} uid=${uid}`;

/** As the page lets go of the disk: the saves done, the database closed. */
async function release(d: CowDisk): Promise<void> {
	await d.flush();
	await d.store!.close!();
}

test("IndexedDB: import with a snapshot's uid and gen: the disk is that snapshot's until its first write, which takes a new uid, saved with that generation", async () => {
	const idb = new FakeIdbFactory();
	await inProfile(idb, async () => {
		const t = template();
		const img = encodeKwsparse({ size: t.size, blocks: [[3, fill(3)]] });
		await assert.rejects(importDataDisk(img, { uid: "XYZ", ...quiet }), /uid: hex digits only/);
		await assert.rejects(importDataDisk(img, { gen: -1, ...quiet }), /gen: a non-negative integer/);
		const r = await importDataDisk(img, { uid: "0123abcd", gen: 5, ...quiet });
		assert.deepEqual(r, { size: t.size, blocks: 1, uid: "0123abcd" });
		const meta = idb.records(DB, "meta")!;
		const next = meta.get("nextUid");
		assert.deepEqual([meta.get("uid"), meta.get("gen")], ["0123abcd", 5]);
		assert.match(String(next), /^[0-9a-f]{32}$/, "the uid the first write generation takes");

		const d = await openDataDisk({ template: t.bytes, ...quiet });
		assert.deepEqual(d.snapshotState(), { name: DB, identity: identity(t.size, "0123abcd"), gen: 5 });
		assert.deepEqual(await rd(d, 3 * B, B), fill(3));
		assert.deepEqual(await rd(d, 0, B), fill(0), "the image, not the template");
		await d.write(0, [fill(1)]);
		assert.deepEqual(d.snapshotState(), { name: DB, identity: identity(t.size, String(next)), gen: 6 });
		await d.flush();
		assert.deepEqual([meta.get("uid"), meta.get("gen"), meta.has("nextUid")], [next, 6, false], "saved with the generation");
		await release(d);

		const again = await openDataDisk({ template: t.bytes, ...quiet });
		assert.deepEqual(again.snapshotState(), d.snapshotState());
		await release(again);

		// A plain import: a new uid, generation 0, and none to take later.
		await importDataDisk(img, quiet);
		assert.deepEqual([meta.get("gen"), meta.has("nextUid")], [undefined, false]);
		assert.notEqual(meta.get("uid"), next);
	});
});

test("IndexedDB: import with a snapshot's uid and gen, twice: one life's later snapshot never passes for the other's disk", async () => {
	await inProfile(new FakeIdbFactory(), async () => {
		const t = template();
		const img = encodeKwsparse({ size: t.size, blocks: [[3, fill(3)]] });
		const tpl = { name: DB, identity: identity(t.size, "0123abcd"), gen: 5 };
		// A page imports the template disk of a snapshot (uid 0123abcd, generation 5), the user works, the page suspends.
		const life = async (v: number) => {
			await importDataDisk(img, { uid: "0123abcd", gen: 5, ...quiet });
			const d = await openDataDisk({ template: t.bytes, ...quiet });
			assert.deepEqual(d.snapshotState(), tpl, "until its first write, the disk is the template snapshot's");
			await d.write(0, [fill(v)]);
			const { state, done } = d.snapshotSeal();
			await done;
			await release(d);
			return state;
		};
		const first = await life(1), second = await life(2);
		assert.deepEqual([first.gen, second.gen], [6, 6]);
		assert.notEqual(second.identity, first.identity, "the first life's suspend snapshot does not match the second life's blocks");
		const d = await openDataDisk({ template: t.bytes, ...quiet });
		assert.match(snapshotDiskMismatch([first], [d]) ?? "", /is not the disk of the snapshot/);
		assert.equal(snapshotDiskMismatch([second], [d]), null);
		await release(d);
	});
});

test("IndexedDB: a snapshot travels with its exported data disk: export, import with the snapshot's uid and gen in another browser, restore", async () => {
	const t = template();
	// The first browser: the machine writes, a snapshot seals the disk (as Kernel.snapshot() does), the page exports it.
	const { state, bytes } = await inProfile(new FakeIdbFactory(), async () => {
		const d = await openDataDisk({ template: t.bytes, ...quiet });
		await d.write(5 * B, [fill(5)]);
		await d.flush();
		const { state, done } = d.snapshotSeal();
		await done;
		const { parts } = await d.exportParts();
		await release(d);
		return { state, bytes: new Uint8Array(await new Blob(parts).arrayBuffer()) };
	});
	assert.equal(state.gen, 1);
	// Another browser takes the snapshot and the file.
	await inProfile(new FakeIdbFactory(), async () => {
		const uid = /uid=([0-9a-f]+)$/.exec(state.identity)![1]!;
		await importDataDisk(bytes, { uid, gen: state.gen, ...quiet });
		const d = await openDataDisk({ template: t.bytes, ...quiet });
		assert.equal(snapshotDiskMismatch([state], [d]), null, "the restore takes the imported disk");
		assert.deepEqual(await rd(d, 5 * B, B), fill(5));
		assert.deepEqual(await rd(d, 0, 2 * B), Uint8Array.from([...fill(0xa0), ...fill(0xa1)]), "the template's blocks came along");
		// The restored machine runs on: from its first write the disk is its own.
		await d.write(6 * B, [fill(6)]);
		const now: DiskSnapshotState = d.snapshotState();
		assert.equal(now.gen, state.gen + 1);
		assert.match(snapshotDiskMismatch([state], [d]) ?? "", /is not the disk of the snapshot/);
		await release(d);
		// Imported once more (the user starts over from the same snapshot): the snapshot restores again.
		await importDataDisk(bytes, { uid, gen: state.gen, ...quiet });
		const e = await openDataDisk({ template: t.bytes, ...quiet });
		assert.equal(snapshotDiskMismatch([state], [e]), null);
		assert.deepEqual(await rd(e, 6 * B, B), fill(0), "the last life's writes are gone with it");
		await release(e);
	});
});
