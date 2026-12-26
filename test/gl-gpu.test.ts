// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for virtio-gpu 3D's device side (core/gl-gpu.ts,
// VirglGpuBackend) against a fake renderer link: a dumb-buffer KMS client
// leaves the renderer unloaded, the contexts made before it loads are made
// first when it does, what blocks a snapshot (3D
// resources, contexts that submitted commands; not a context that only had
// buffers attached, as a Wayland relay's), and how a restored device makes
// such a context again in the renderer when a command first names it. And
// the renderer side (GpuRenderer) against fake renderer cores: a lost
// WebGL2 context, the stale ids it leaves, a new renderer for the next new
// GL context, twice, and without `renew` a final loss; video() (a
// VideoFrame drawn into a resource's texture) and the state it restores.
// Snapshot sessions: the device's records, its blocker, saveState and
// restoreState over a fake link, and GpuRenderer's save and restore over
// fake modules; the kernel's side (VirtioGpu, VirtioHost): the drain of
// commands in flight at the snapshot point, the scanout after a restore,
// the interrupt after one.
//
//   node --test test/gl-gpu.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { GpuRenderer, VIRGL_CAPSETS, VirglGpuBackend, inlineGpuLink, type GpuLink, type GpuRendererCore, type GpuRequest, type VirglDeviceState } from "../js/core/gl-gpu.ts";
import { GpuRestoreError, SNAPSHOT_BUSY_RETRIES, type KernelSnapshot } from "../js/core/snapshot.ts";
import { GPU_CMD, GPU_RESP, VirtioGpu, type GpuBackend, type GpuBackendContext } from "../js/core/virtio-gpu.ts";
import { VirtioHost } from "../js/core/virtio.ts";
import { Kernel } from "../js/core/kernel.ts";
import { STACK_DROPPED } from "../js/core/wasi.ts";
import { dropGl, prepareGl } from "../js/core/gl.ts";
import { createKernelOn } from "../js/core/create-kernel.ts";
import type { Platform } from "../js/core/instance.ts";
import { FOURCC_XRGB8888, type DisplaySource } from "../js/core/display.ts";

function fakeLink() {
	const sent: GpuRequest[] = [];
	const starts: number[] = [];
	const link: GpuLink = {
		init: Promise.resolve({ capsets: [], formats: new Uint32Array(512) }),
		start() {
			starts.push(sent.length);
		},
		call(req) {
			sent.push(req);
			return { code: 0 };
		},
		post(req) {
			sent.push(req);
		},
		reset() {},
	};
	return { link, sent, starts };
}

const ctx: GpuBackendContext = { memory: () => new WebAssembly.Memory({ initial: 1 }), backing: () => null };

/** A command: header (type, ctx_id) and then little-endian words. */
function cmd(type: number, ctxId: number, words: number[] = []): Uint8Array {
	const b = new Uint8Array(24 + 4 * Math.max(words.length, 18));
	const dv = new DataView(b.buffer);
	dv.setUint32(0, type, true);
	dv.setUint32(16, ctxId, true);
	words.forEach((w, i) => dv.setUint32(24 + 4 * i, w, true));
	return b;
}

/** RESOURCE_CREATE_3D of a 64x64 B8G8R8X8 texture. */
const create3d = (id: number) => cmd(GPU_CMD.RESOURCE_CREATE_3D, 0, [id, 2, 2, 2 | 8, 64, 64, 1, 1, 0, 0, 0]);
const sentAs = (sent: GpuRequest[]) => sent.map((r) => {
	const dv = new DataView(r.cmd.buffer, r.cmd.byteOffset);
	return `${dv.getUint32(0, true).toString(16)}:${dv.getUint32(16, true)}`;
});

async function backend() {
	const { link, sent, starts } = fakeLink();
	const b = new VirglGpuBackend(link);
	await link.init;
	return { b, sent, starts };
}

test("a dumb-buffer KMS client does not load the renderer", async () => {
	const { b, sent, starts } = await backend();
	// what the driver sends for kms-dumb with virgl on: its DRM file's context
	// at the first dumb buffer (resource 2, a 2D one), the scanout off, the exit
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.SET_SCANOUT, 0, [0, 0, 0, 0, 0, 0]), ctx);
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 1), ctx);
	// a context from before a restore, used for dumb buffers only
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 7, [3]), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 7), ctx);
	assert.deepEqual(starts, []);
	assert.deepEqual(sentAs(sent), []);
	assert.equal(b.blocker(), "");
});

test("contexts made before the renderer loads are made there first when it does", async () => {
	const { b, sent, starts } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [2]), ctx);
	b.command(cmd(GPU_CMD.CTX_CREATE, 3), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 3), ctx);
	// a GL client (another file): its context, then the first 3D resource
	b.command(cmd(GPU_CMD.CTX_CREATE, 4), ctx);
	assert.deepEqual(starts, []);
	b.command(create3d(9), ctx);
	assert.deepEqual(starts, [0]);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 4, [9]), ctx);
	b.command(cmd(GPU_CMD.SUBMIT_3D, 4, [0, 0]), ctx);
	assert.deepEqual(sentAs(sent), ["200:1", "200:4", "204:0", "202:4", "207:4"]);
	// the held CTX_CREATE as the guest sent it (its debug name)
	assert.equal(sent[0]!.cmd.length, cmd(GPU_CMD.CTX_CREATE, 1).length);
	// once loaded, contexts go to the renderer as they come
	b.command(cmd(GPU_CMD.CTX_CREATE, 5), ctx);
	b.command(cmd(GPU_CMD.CTX_DESTROY, 1), ctx);
	assert.deepEqual(sentAs(sent).slice(5), ["200:5", "201:1"]);
	assert.equal(b.blocker(), "virtio-gpu resources");
});

test("a context that only had buffers attached does not block a snapshot", async () => {
	const { b } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	assert.equal(b.blocker(), "");
	b.command(create3d(5), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [5]), ctx);
	assert.equal(b.blocker(), "virtio-gpu resources");
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [5]), ctx);
	b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), ctx);
	assert.equal(b.blocker(), "");
});

test("a context that submitted blocks a snapshot until it is destroyed", async () => {
	const { b } = await backend();
	b.command(cmd(GPU_CMD.CTX_CREATE, 2), ctx);
	b.command(cmd(GPU_CMD.SUBMIT_3D, 2, [0, 0]), ctx);
	assert.equal(b.blocker(), "virtio-gpu contexts");
	b.command(cmd(GPU_CMD.CTX_DESTROY, 2), ctx);
	assert.equal(b.blocker(), "");
});

test("a restored device makes a context from before the restore again, once", async () => {
	const { b, sent } = await backend();
	// the guest's kernel still has context 7 (made before the snapshot); a
	// new client's buffer is imported by its file
	b.command(create3d(9), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 7, [9]), ctx);
	b.command(cmd(GPU_CMD.CTX_DETACH_RESOURCE, 7, [9]), ctx);
	assert.deepEqual(sentAs(sent), ["204:0", "200:7", "202:7", "203:7"]);
	const made = sent[1]!.cmd;
	assert.equal(made.length, 24 + 72);
	// a context this side saw made is not made twice
	b.command(cmd(GPU_CMD.CTX_CREATE, 8), ctx);
	b.command(cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 8, [9]), ctx);
	assert.deepEqual(sentAs(sent).slice(4), ["200:8", "202:8"]);
	b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [9]), ctx);
	assert.equal(b.blocker(), "");
});

/** A renderer core whose module records the commands it runs and whose context can be lost. */
function fakeCore(name: string) {
	const canvas = new EventTarget();
	let lost = false;
	const ran: string[] = [];
	const gpu = {
		buffer: (n: number) => new Uint8Array(n),
		command(c: Uint8Array) {
			const dv = new DataView(c.buffer, c.byteOffset);
			const type = dv.getUint32(0, true);
			ran.push(`${type.toString(16)}:${dv.getUint32(16, true)}${type === GPU_CMD.RESOURCE_CREATE_3D || type === GPU_CMD.RESOURCE_UNREF ? `/${dv.getUint32(24, true)}` : ""}`);
			return 0;
		},
		capset: (id: number) => {
			const c = VIRGL_CAPSETS.find((x) => x.id === id)!;
			return { version: c.version, data: new Uint8Array(c.size) };
		},
		format: () => 0x40101,
		fence: () => 1,
		fencesDone: () => 1,
		info: () => null,
		present: () => 0,
		read: () => null,
	};
	const core = { gpu, gl: { canvas, isContextLost: () => lost } } as unknown as GpuRendererCore;
	return {
		core, ran, name,
		lose() {
			lost = true;
			canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
		},
	};
}

/** Send a command as the device side would: fenced ones by call(), the others by post(). */
async function send(r: GpuRenderer, c: Uint8Array, fenced = false): Promise<number> {
	if (fenced) new DataView(c.buffer).setUint32(4, 1, true);
	if (!fenced) {
		r.post({ cmd: c });
		return 0;
	}
	return (await r.call({ cmd: c })).code;
}

test("a lost WebGL2 context: stale ids fail, the next new GL context gets a new renderer, twice", async () => {
	const cores = [fakeCore("first"), fakeCore("second"), fakeCore("third")];
	let next = 1;
	const lines: string[] = [];
	const r = new GpuRenderer(async () => cores[0]!.core, { renew: async () => cores[next++]!.core, log: (s) => lines.push(s) });
	r.start();
	await r.init;
	const [a, b, c] = cores as [ReturnType<typeof fakeCore>, ReturnType<typeof fakeCore>, ReturnType<typeof fakeCore>];
	// a GL program (context 1, resource 5, submitted) and a relay's context 2 (never submitted)
	await send(r, cmd(GPU_CMD.CTX_CREATE, 1));
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	await send(r, create3d(5));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), 0);
	a.lose();
	assert.equal(r.stats.contextLost, true);
	assert.equal(r.stats.losses, 1);
	// while lost: everything fails at once, but destroy, unref, detach
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.TRANSFER_FROM_HOST_3D, 1, [0, 0, 0, 1, 1, 1, 0, 0, 5]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.CTX_DETACH_RESOURCE, 1, [5]), true), 0);
	assert.equal(r.image(5), null);
	assert.equal(r.texture(5), null);
	const ranBefore = a.ran.length;
	// a new program: its context makes a new renderer; the commands after it wait for it
	await send(r, cmd(GPU_CMD.CTX_CREATE, 3));
	await send(r, create3d(6));
	const submit = send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true);
	assert.equal(await submit, 0);
	assert.equal(a.ran.length, ranBefore, "no call into the lost renderer");
	assert.equal(r.stats.contextLost, false);
	assert.equal(r.stats.renewals, 1);
	// the relay's context is made again first, then the new program's commands
	assert.deepEqual(b.ran, ["200:2", "200:3", "204:0/6", "207:3"]);
	// the old program: its context and resource are stale
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(await send(r, cmd(GPU_CMD.TRANSFER_TO_HOST_3D, 3, [0, 0, 0, 1, 1, 1, 0, 0, 5]), true), GPU_RESP.ERR_UNSPEC);
	assert.match(r.stats.lastError, /lost: restart the program/);
	// ... and dropped where nothing is left to do
	assert.equal(await send(r, cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), true), 0);
	assert.equal(await send(r, cmd(GPU_CMD.CTX_DESTROY, 1), true), 0);
	assert.deepEqual(b.ran.slice(4), [], "stale ids never reach the new renderer");
	// the relay's context attaches a new client's buffer in the new renderer
	assert.equal(await send(r, cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 2, [6]), true), 0);
	assert.deepEqual(b.ran.slice(4), ["202:2"]);
	// a second loss and a second new renderer
	b.lose();
	assert.equal(r.stats.losses, 2);
	await send(r, cmd(GPU_CMD.CTX_CREATE, 4));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 4, [0]), true), 0);
	assert.equal(r.stats.renewals, 2);
	// context 2 never submitted: made again; 3 submitted: stale
	assert.deepEqual(c.ran, ["200:2", "200:4", "207:4"]);
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.ok(lines.some((l) => /next GL program gets a new renderer/.test(l)));
});

test("without renew a lost WebGL2 context is final", async () => {
	const a = fakeCore("only");
	const r = new GpuRenderer(async () => a.core);
	r.start();
	await r.init;
	await send(r, cmd(GPU_CMD.CTX_CREATE, 1));
	a.lose();
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 2, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(r.stats.contextLost, true);
	assert.equal(r.stats.renewals, 0);
	assert.deepEqual(a.ran, ["200:1"]);
});

test("a new renderer that cannot be made: the new context fails too, and nothing waits", async () => {
	const a = fakeCore("only");
	let tries = 0;
	const r = new GpuRenderer(async () => a.core, { renew: async () => { tries++; throw new Error("no WebGL2 context"); } });
	r.start();
	await r.init;
	a.lose();
	await send(r, cmd(GPU_CMD.CTX_CREATE, 2));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 2, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(tries, 1);
	assert.match(r.stats.lastError, /no new renderer could be made: no WebGL2 context/);
	// within a second the next context does not try again
	await send(r, cmd(GPU_CMD.CTX_CREATE, 3));
	assert.equal(await send(r, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true), GPU_RESP.ERR_UNSPEC);
	assert.equal(tries, 1);
	assert.equal(r.stats.contextLost, true);
});

// ---------------------------------------------------------------- snapshot sessions

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const typeOf = (req: GpuRequest) => new DataView(req.cmd.buffer, req.cmd.byteOffset).getUint32(0, true);
const fence = (c: Uint8Array) => (new DataView(c.buffer).setUint32(4, 1, true), c);

/**
 * A link that records each call, post, save and restore in order (`seen`),
 * with a format table of 1x1 blocks of 4 bytes; `answer` gives a call's
 * code, `save` and `restore` stand in for the renderer's.
 */
function snapLink(opts: { answer?: (req: GpuRequest) => number; save?: () => Promise<Uint8Array>; restore?: (b: Uint8Array) => Promise<void> } = {}) {
	const seen: string[] = [];
	const sent: GpuRequest[] = [];
	const blob = Uint8Array.of(0x4b, 0x57, 0x47, 0x50, 0x55, 0x31);
	const link: GpuLink = {
		init: Promise.resolve({ capsets: [], formats: new Uint32Array(512).fill(0x40101) }),
		start() {},
		call(req) {
			sent.push(req);
			seen.push(`call ${sentAs([req])[0]}`);
			return { code: opts.answer?.(req) ?? 0 };
		},
		post(req) {
			sent.push(req);
			seen.push(`post ${sentAs([req])[0]}`);
		},
		reset() {},
		async save() {
			seen.push("save");
			return opts.save ? opts.save() : blob;
		},
		async restore(b) {
			seen.push(`restore ${b.length}`);
			await new Promise((r) => setTimeout(r, 1));
			await opts.restore?.(b);
		},
	};
	return { link, seen, sent, blob };
}

/** Guest memory of one page, bytes 4096.. numbered from 1. */
function guestMemory() {
	const mem = new WebAssembly.Memory({ initial: 1 });
	const bytes = new Uint8Array(mem.buffer);
	for (let i = 0; i < 64; i++) bytes[4096 + i] = i + 1;
	const gctx: GpuBackendContext = { memory: () => mem, backing: () => null };
	return { bytes, gctx };
}

/** A CTX_CREATE with the debug name "kmsc". */
const ctxCreate = (id: number) => cmd(GPU_CMD.CTX_CREATE, id, [4, 0, 0x63736d6b]);
/** TRANSFER_TO_HOST_3D of a 2x1 box at (0, 0) of resource `res`, level 0. */
const transfer = (ctxId: number, res: number) => cmd(GPU_CMD.TRANSFER_TO_HOST_3D, ctxId, [0, 0, 0, 2, 1, 1, 0, 0, res]);

test("records: saveState holds the whole create commands", async () => {
	const { link, seen, blob } = snapLink();
	const b = new VirglGpuBackend(link, undefined, { snapshots: true });
	await link.init;
	const { gctx } = guestMemory();
	const create = ctxCreate(1), res = fence(create3d(9)), scanout = cmd(GPU_CMD.SET_SCANOUT, 0, [0, 0, 64, 64, 0, 9]);
	for (const c of [create, res, cmd(GPU_CMD.RESOURCE_ATTACH_BACKING, 0, [9, 2, 4096, 0, 8192, 0, 20480, 0, 8192, 0]),
		cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [9]), cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), scanout]) await b.command(c, gctx);
	const s = await b.saveState!();
	assert.ok(s);
	assert.equal(s.blob, blob);
	assert.equal(seen.at(-1), "save");
	assert.deepEqual(s.state, {
		v: 1,
		contexts: [{ id: 1, create: b64(create), attached: [9], submitted: true }],
		resources: [{ id: 9, create: b64(res), backing: [[4096, 8192], [20480, 8192]] }],
		scanout: b64(scanout),
	});
	// the exact bytes, the fence flag of the guest's create included
	assert.deepEqual(unb64(s.state.contexts[0]!.create), create);
	assert.deepEqual(unb64(s.state.resources[0]!.create), res);
	assert.deepEqual(unb64(s.state.scanout!), scanout);
	assert.deepEqual(JSON.parse(JSON.stringify(s.state)), s.state);
	// an unref detaches the resource from every context and takes the scanout off
	b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [9]), gctx);
	const t = (await b.saveState!())!.state;
	assert.deepEqual(t.contexts[0]!.attached, []);
	assert.deepEqual(t.resources, []);
	assert.equal(t.scanout, null);
});

test("opt-in: the blocker is unchanged without snapshots", async () => {
	for (const snapshots of [false, true]) {
		const { link } = snapLink();
		const b = new VirglGpuBackend(link, undefined, snapshots ? { snapshots } : undefined);
		await link.init;
		b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
		b.command(create3d(5), ctx);
		b.command(cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), ctx);
		assert.equal(b.blocker(), snapshots ? "" : "virtio-gpu resources");
		b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), ctx);
		assert.equal(b.blocker(), snapshots ? "" : "virtio-gpu contexts");
		// without snapshots nothing is saved here (the blocker decides what may be lost)
		if (!snapshots) assert.equal(await b.saveState!(), null);
	}
	// a renderer never started: nothing to save
	const { link } = snapLink();
	const b = new VirglGpuBackend(link, undefined, { snapshots: true });
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	assert.equal(await b.saveState!(), null);
});

test("save refuses while busy", async () => {
	const { link } = snapLink({ save: async () => { throw new Error("an active query"); } });
	const b = new VirglGpuBackend(link, undefined, { snapshots: true });
	await link.init;
	b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
	b.command(cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), ctx);
	await assert.rejects(b.saveState!(), { message: "an active query" });
});

/** A saved device: contexts 1 (submitted, resource 9 attached) and 2, resources 9 (with backing) and 10 (fenced create), 9 on the scanout. */
const savedState = (): VirglDeviceState => ({
	v: 1,
	contexts: [
		{ id: 1, create: b64(ctxCreate(1)), attached: [9], submitted: true },
		{ id: 2, create: b64(cmd(GPU_CMD.CTX_CREATE, 2)), attached: [], submitted: false },
	],
	resources: [
		{ id: 9, create: b64(create3d(9)), backing: [[4096, 16384]] },
		{ id: 10, create: b64(fence(create3d(10))), backing: null },
	],
	scanout: b64(cmd(GPU_CMD.SET_SCANOUT, 0, [0, 0, 64, 64, 0, 9])),
});

test("restoreState replays in order", async () => {
	const { link, seen, sent, blob } = snapLink();
	const b = new VirglGpuBackend(link, undefined, { snapshots: true });
	const { bytes, gctx } = guestMemory();
	const state = savedState();
	const restoring = b.restoreState!(state, blob, gctx);
	// the guest goes on meanwhile: its transfer reaches the renderer after the restore
	const during = b.command(transfer(1, 9), gctx);
	await restoring;
	assert.deepEqual(await during, (() => { const r = new Uint8Array(24); new DataView(r.buffer).setUint32(0, GPU_RESP.OK_NODATA, true); return r; })());
	assert.deepEqual(seen, ["call 200:1", "call 200:2", "call 204:0", "call 204:0", "call 202:1", "call 103:0", `restore ${blob.length}`, "post 205:1"]);
	// the saved bytes, but for the fence flag (an old fence id means nothing to a new renderer)
	assert.deepEqual(sent[0]!.cmd, unb64(state.contexts[0]!.create));
	assert.deepEqual(sent[2]!.cmd, unb64(state.resources[0]!.create));
	const r10 = unb64(state.resources[1]!.create);
	new DataView(r10.buffer).setUint32(4, 0, true);
	assert.deepEqual(sent[3]!.cmd, r10);
	// the transfer gathered from the restored backing, during the restore and after it
	assert.deepEqual(sent.at(-1)!.data, bytes.slice(4096, 4104));
	await b.command(transfer(2, 9), gctx);
	assert.deepEqual(seen.at(-1), "post 205:2");
	assert.deepEqual(sent.at(-1)!.data, bytes.slice(4096, 4104));
	// the device saves what it restored
	assert.deepEqual((await b.saveState!())!.state, state);
	assert.equal(b.blocker(), "");
});

test("restoreState fails cleanly", async () => {
	const { gctx } = guestMemory();
	// a create the renderer refuses: no restore
	{
		const { link, seen, blob } = snapLink({ answer: (req) => (typeOf(req) === GPU_CMD.RESOURCE_CREATE_3D ? GPU_RESP.ERR_UNSPEC : 0) });
		const b = new VirglGpuBackend(link, undefined, { snapshots: true });
		await assert.rejects(b.restoreState!(savedState(), blob, gctx), (e: unknown) => e instanceof GpuRestoreError && /RESOURCE_CREATE_3D of resource 9: 0x1200/.test(e.reason));
		assert.ok(!seen.some((s) => s.startsWith("restore")), seen.join());
	}
	// the renderer's restore refuses: its reason, and nothing more reaches the half-restored renderer
	{
		const { link, seen, blob } = snapLink({ restore: async () => { throw new Error("resource 9 (B8G8R8X8_UNORM) level 0 layer 0 differs (-5 EIO)"); } });
		const b = new VirglGpuBackend(link, undefined, { snapshots: true });
		await assert.rejects(b.restoreState!(savedState(), blob, gctx), (e: unknown) => e instanceof GpuRestoreError && e.reason === "resource 9 (B8G8R8X8_UNORM) level 0 layer 0 differs (-5 EIO)");
		const n = seen.length;
		const r = await b.command(cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), gctx);
		assert.equal(new DataView(r!.buffer).getUint32(0, true), GPU_RESP.ERR_UNSPEC);
		assert.equal(seen.length, n);
	}
	// a state that is not one: refused before any call
	{
		const { link, seen, blob } = snapLink();
		const b = new VirglGpuBackend(link, undefined, { snapshots: true });
		const bad = savedState();
		bad.contexts[0]!.attached = [11];
		await assert.rejects(b.restoreState!(bad, blob, gctx), GpuRestoreError);
		await assert.rejects(b.restoreState!({ ...savedState(), resources: [{ id: 9, create: b64(create3d(8)), backing: null }] }, blob, gctx), GpuRestoreError);
		await assert.rejects(b.restoreState!({ ...savedState(), v: 2 } as unknown as VirglDeviceState, blob, gctx), GpuRestoreError);
		await assert.rejects(b.restoreState!(savedState(), undefined, gctx), GpuRestoreError);
		// a scanout the guest's SET_SCANOUT could not have set (the renderer would size its canvas to it): past resource 9's
		// 64x64 texture (also where 32-bit sums wrap), empty, another scanout than 0, or on a buffer
		const sc = (words: number[]) => ({ ...savedState(), scanout: b64(cmd(GPU_CMD.SET_SCANOUT, 0, words)) });
		const buffer9 = { id: 9, create: b64(cmd(GPU_CMD.RESOURCE_CREATE_3D, 0, [9, 0, 64, 16, 65536, 1, 1, 1, 0, 0, 0])), backing: null };
		for (const bad of [sc([0, 0, 65, 64, 0, 9]), sc([0, 1, 64, 64, 0, 9]), sc([0xffffffff, 0, 2, 64, 0, 9]), sc([0, 0, 0x7fffffff, 0x7fffffff, 0, 9]),
			sc([0, 0, 0, 64, 0, 9]), sc([0, 0, 64, 64, 1, 9]), { ...savedState(), resources: [buffer9, savedState().resources[1]!] }])
			await assert.rejects(b.restoreState!(bad, blob, gctx), (e: unknown) => e instanceof GpuRestoreError && /^the scanout: .* is not inside resource 9's texture$/.test(e.reason));
		assert.deepEqual(seen, []);
		// inside it: restored
		await new VirglGpuBackend(snapLink().link, undefined, { snapshots: true }).restoreState!(sc([16, 8, 48, 56, 0, 9]), blob, gctx);
	}
});

test("a create the renderer refused: saved as refused, and a restore makes everything else", async () => {
	const { gctx } = guestMemory();
	// The renderer refuses resource 6's create (fenced, as the guest's kernel sends one) and context 2's (unfenced:
	// answered OK at once, the renderer's answer heard); the guest's kernel keeps both ids and goes on using them.
	const refuse = (req: GpuRequest) => {
		const dv = new DataView(req.cmd.buffer, req.cmd.byteOffset);
		const type = dv.getUint32(0, true);
		return (type === GPU_CMD.RESOURCE_CREATE_3D && dv.getUint32(24, true) === 6) || (type === GPU_CMD.CTX_CREATE && dv.getUint32(16, true) === 2) ? GPU_RESP.ERR_UNSPEC : 0;
	};
	const answer = (r: Uint8Array | null) => new DataView(r!.buffer).getUint32(0, true);
	const s = snapLink({ answer: refuse });
	const b = new VirglGpuBackend(s.link, undefined, { snapshots: true });
	await s.link.init;
	await b.command(ctxCreate(1), gctx);
	assert.equal(answer(await b.command(fence(create3d(5)), gctx)), GPU_RESP.OK_NODATA);
	assert.equal(answer(await b.command(fence(create3d(6)), gctx)), GPU_RESP.ERR_UNSPEC);
	assert.equal(answer(await b.command(ctxCreate(2), gctx)), GPU_RESP.OK_NODATA);
	for (const c of [cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [5]), cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [6]), cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 2, [5]),
		cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), cmd(GPU_CMD.SUBMIT_3D, 2, [0, 0])]) await b.command(c, gctx);
	assert.equal(b.blocker(), "");
	const saved = (await b.saveState!())!;
	assert.deepEqual(saved.state.resources.map((r) => [r.id, r.refused]), [[5, undefined], [6, true]]);
	assert.deepEqual(saved.state.contexts.map((c) => [c.id, c.refused, c.attached]), [[1, undefined, [5, 6]], [2, true, [5]]]);
	// no key where nothing was refused: such a snapshot's records are as before
	assert.ok(!("refused" in saved.state.resources[0]!) && !("refused" in saved.state.contexts[0]!));
	assert.deepEqual(JSON.parse(JSON.stringify(saved.state)), saved.state);
	// The restore makes context 1, resource 5 and its attachment to 1, and nothing of 6 or 2 (the renderer would refuse them
	// again, and the blob has neither); the device keeps their records and saves them again as they were.
	const t = snapLink({ answer: refuse });
	const r = new VirglGpuBackend(t.link, undefined, { snapshots: true });
	await r.restoreState!(saved.state, saved.blob, gctx);
	assert.deepEqual(t.seen, ["call 200:1", "call 204:0", "call 202:1", `restore ${saved.blob.length}`]);
	assert.deepEqual((await r.saveState!())!.state, saved.state);
	// The guest's later commands on them reach the renderer, which fails them as before the snapshot; 2 is not made again.
	await r.command(transfer(1, 6), gctx);
	await r.command(cmd(GPU_CMD.SUBMIT_3D, 2, [0, 0]), gctx);
	assert.deepEqual(t.seen.slice(4), ["save", "post 205:1", "post 207:2"]);
	// A context destroyed and an id made again: no longer refused.
	await r.command(cmd(GPU_CMD.CTX_DESTROY, 2), gctx);
	await r.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [6]), gctx);
	await r.command(ctxCreate(3), gctx);
	await r.command(fence(create3d(7)), gctx);
	const again = (await r.saveState!())!.state;
	assert.deepEqual([again.contexts.map((c) => [c.id, c.refused]), again.resources.map((x) => [x.id, x.refused])], [[[1, undefined], [3, undefined]], [[5, undefined], [7, undefined]]]);
	// Without its mark the record is made again, as any other, and must be answered OK: refused again here, so the
	// restore rejects (had the renderer made it, the module would refuse a resource the blob does not have).
	const unmarked = { ...saved.state.resources[1]! };
	delete unmarked.refused;
	const u = snapLink({ answer: refuse });
	await assert.rejects(new VirglGpuBackend(u.link, undefined, { snapshots: true }).restoreState!({ ...saved.state, resources: [saved.state.resources[0]!, unmarked] }, saved.blob, gctx),
		(e: unknown) => e instanceof GpuRestoreError && /RESOURCE_CREATE_3D of resource 6: 0x1200/.test(e.reason));
	// A mark that is not `true`: not a state this device saves.
	await assert.rejects(new VirglGpuBackend(snapLink().link, undefined, { snapshots: true }).restoreState!(
		{ ...saved.state, contexts: [{ ...saved.state.contexts[0]!, refused: 1 as unknown as true }, saved.state.contexts[1]!] }, saved.blob, gctx), GpuRestoreError);
});

test("a refused create's answer comes later (worker mode): saveState waits for it", async () => {
	const { gctx } = guestMemory();
	// A link whose calls answer from a later task, as the worker's do.
	const s = snapLink();
	const later: GpuLink = { ...s.link, call: (req) => new Promise((done) => setTimeout(() => done({ code: typeOf(req) === GPU_CMD.CTX_CREATE ? GPU_RESP.ERR_UNSPEC : 0 }), 5)) };
	const b = new VirglGpuBackend(later, undefined, { snapshots: true });
	await later.init;
	b.command(create3d(5), gctx); // starts the renderer
	assert.equal(new DataView((b.command(ctxCreate(4), gctx) as Uint8Array).buffer).getUint32(0, true), GPU_RESP.OK_NODATA, "answered at once");
	const saved = (await b.saveState!())!;
	assert.deepEqual(saved.state.contexts.map((c) => [c.id, c.refused]), [[4, true]]);
});

test("a reset forgets creates still waiting for an answer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { gctx } = guestMemory();
	// A link that never answers a call (its owner went away), then the device reset.
	const s = snapLink();
	const silent: GpuLink = { ...s.link, call: () => new Promise(() => {}) };
	const b = new VirglGpuBackend(silent, undefined, { snapshots: true });
	await silent.init;
	b.command(create3d(5), gctx); // starts the renderer; answered OK at once, the renderer's answer never comes
	b.reset();
	const saved = b.saveState!();
	const first = Promise.race([saved.then(() => "saved"), new Promise((r) => setTimeout(() => r("still waiting"), 100))]);
	await new Promise((r) => setImmediate(r));
	t.mock.timers.tick(100);
	assert.equal(await first, "saved");
	assert.deepEqual((await saved)!.state, { v: 1, contexts: [], resources: [], scanout: null });
});

/**
 * A renderer core with the snapshot functions: `events` has what it was
 * asked in order; its fences retire `lag` polls late; save() answers the
 * codes of `saves` in turn (the last one again), each refusal with a
 * stderr line as the module's; restore() answers `restore`; with `throws`
 * both throw, as an aborted module does.
 */
function snapCore(opts: { lag?: number; saves?: number[]; restore?: number; lost?: boolean; throws?: boolean } = {}) {
	const events: string[] = [];
	const ran: string[] = [];
	const blob = Uint8Array.of(0x4b, 0x57, 0x47, 0x50, 0x55, 0x31, 0x0a, 0);
	const saves = [...(opts.saves ?? [0])];
	const why: Record<number, string> = { [-16]: "kw_virgl: save: context 1 has an active query", [-95]: "kw_virgl: save: resource 9 is in R8G8_R8B8_422_UNORM (119), whose blocks vrend's transfers do not keep: not saved approximately" };
	let seq = 0, behind = 0;
	const gpu = {
		buffer: (n: number) => new Uint8Array(n),
		command(c: Uint8Array) {
			const dv = new DataView(c.buffer, c.byteOffset);
			const type = dv.getUint32(0, true);
			ran.push(`${type.toString(16)}:${dv.getUint32(16, true)}${type === GPU_CMD.RESOURCE_CREATE_3D || type === GPU_CMD.RESOURCE_UNREF ? `/${dv.getUint32(24, true)}` : ""}`);
			return 0;
		},
		capset: (id: number) => {
			events.push(`capset ${id}`);
			const c = VIRGL_CAPSETS.find((x) => x.id === id)!;
			return { version: c.version, data: new Uint8Array(c.size) };
		},
		format: () => 0x40101,
		fence() {
			behind = opts.lag ?? 0;
			events.push(`fence ${seq + 1}`);
			return ++seq;
		},
		fencesDone() {
			if (behind > 0) {
				behind--;
				events.push("behind");
				return seq - 1;
			}
			return seq;
		},
		info: () => null,
		present: () => 0,
		read: () => null,
		setProfile(id: number) {
			events.push(`profile ${id}`);
			return 0;
		},
		save() {
			if (opts.throws) throw new Error("Aborted(OOM)");
			const code = saves.length > 1 ? saves.shift()! : saves[0]!;
			events.push(`save ${code}`);
			if (code) core.stderr?.(why[code]!);
			return code ? { code } : { code, data: blob };
		},
		restore(b: Uint8Array) {
			if (opts.throws) throw new Error("Aborted(OOM)");
			events.push(`restore ${b.length}`);
			if (opts.restore) core.stderr?.("kw_virgl: restore: resource 9 (B8G8R8X8_UNORM) level 0 layer 0 differs");
			return opts.restore ?? 0;
		},
		snapStats: () => ({ saved: 3, cleared: 1, contentBytes: 100, journalBytes: 12 }),
	};
	const core = { gpu, gl: { canvas: new EventTarget(), isContextLost: () => !!opts.lost } } as unknown as GpuRendererCore;
	return { core, events, ran, blob };
}

/** A KWGPU1 blob with what GpuRenderer reads of it: the context table (id, attached resources, replay words). */
function kwgpu(contexts: Array<[id: number, attached: number[], words: number]>): Uint8Array {
	const b = new Uint8Array(96 + contexts.reduce((n, [, res, w]) => n + 12 + 4 * res.length + 4 * w, 0));
	const dv = new DataView(b.buffer);
	b.set(new TextEncoder().encode("KWGPU1\n\0"));
	dv.setUint32(24, 96, true);
	dv.setUint32(64, 96, true);
	dv.setUint32(68, contexts.length, true);
	let at = 96;
	for (const [id, res, w] of contexts) {
		dv.setUint32(at, id, true);
		dv.setUint32(at + 4, res.length, true);
		dv.setUint32(at + 8, w, true);
		at += 12;
		for (const x of res) (dv.setUint32(at, x, true), (at += 4));
		at += 4 * w;
	}
	return b;
}

async function snapRenderer(s: ReturnType<typeof snapCore>, opts: { renew?: () => Promise<GpuRendererCore> } = {}) {
	const r = new GpuRenderer(async () => s.core, { snapshots: true, ...opts });
	r.start();
	await r.init;
	return r;
}

test("GpuRenderer.save waits for fences", async () => {
	// the profile before the capsets; none without snapshots
	const plain = snapCore();
	const p = new GpuRenderer(async () => plain.core);
	p.start();
	await p.init;
	assert.deepEqual(plain.events, ["capset 1", "capset 2"]);
	const s = snapCore({ lag: 2 });
	const r = await snapRenderer(s);
	assert.deepEqual(s.events, ["profile 1", "capset 1", "capset 2"]);
	assert.equal(await r.save(), s.blob);
	assert.deepEqual(s.events.slice(3), ["fence 1", "behind", "behind", "save 0"]);
	assert.equal(typeof r.stats.snapshot?.saveMs, "number");
	assert.deepEqual({ ...r.stats.snapshot, saveMs: 0 }, { saved: 3, cleared: 1, contentBytes: 100, journalBytes: 12, saveMs: 0, restoreMs: 0 });
	// a GPU that never catches up: refused after the wait, the module never asked
	const t = snapCore({ lag: Infinity });
	const rt = await snapRenderer(t);
	await assert.rejects(rt.save(30), /fence/);
	assert.ok(!t.events.some((e) => e.startsWith("save")), t.events.join());
	// busy (-16) is asked again from a later task within the wait
	const u = snapCore({ saves: [-16, -16, 0] });
	assert.equal(await (await snapRenderer(u)).save(), u.blob);
	assert.deepEqual(u.events.filter((e) => e.startsWith("save")), ["save -16", "save -16", "save 0"]);
	// ... and refused with the module's reason when it stays busy
	const v = snapCore({ saves: [-16] });
	await assert.rejects((await snapRenderer(v)).save(30), /context 1 has an active query.*EBUSY/);
	// any other code at once, with its reason
	const w = snapCore({ saves: [-95, 0] });
	await assert.rejects((await snapRenderer(w)).save(), /resource 9 is in R8G8_R8B8_422_UNORM .*ENOTSUP/);
	assert.deepEqual(w.events.filter((e) => e.startsWith("save")), ["save -95"]);
	// a renderer never started has nothing to save
	await assert.rejects(new GpuRenderer(async () => snapCore().core, { snapshots: true }).save(), /no renderer/);
});

test("context lost: save and restore reject", async () => {
	const s = snapCore({ lost: true });
	const r = await snapRenderer(s);
	await assert.rejects(r.save(), /WebGL2 context was lost/);
	await assert.rejects(r.restore(kwgpu([])), (e: unknown) => e instanceof GpuRestoreError && /WebGL2 context was lost/.test(e.reason));
	assert.ok(!s.events.some((e) => /^(save|restore)/.test(e)), s.events.join());
	assert.equal(r.stats.contextLost, true);
	// a restore the module refuses: its reason, in a GpuRestoreError
	const f = snapCore({ restore: -5 });
	await assert.rejects((await snapRenderer(f)).restore(kwgpu([])), (e: unknown) => e instanceof GpuRestoreError && /resource 9 \(B8G8R8X8_UNORM\) level 0 layer 0 differs.*EIO/.test(e.reason));
});

test("renderer.restore fills its sets", async () => {
	// as restoreState makes them: contexts 1 and 2, resources 5 and 6, 5 attached to 1
	const made = [cmd(GPU_CMD.CTX_CREATE, 1), cmd(GPU_CMD.CTX_CREATE, 2), create3d(5), create3d(6), cmd(GPU_CMD.CTX_ATTACH_RESOURCE, 1, [5])];
	const blob = kwgpu([[1, [5], 3], [2, [], 0]]);
	const s = snapCore();
	const r = await snapRenderer(s);
	for (const c of made) assert.equal((await r.call({ cmd: c })).code, 0);
	await r.restore(blob);
	assert.equal(s.events.at(-1), `restore ${blob.length}`);
	assert.deepEqual({ ...r.stats.snapshot, restoreMs: 0 }, { saved: 3, cleared: 1, contentBytes: 100, journalBytes: 12, saveMs: 0, restoreMs: 0 });
	const n = s.ran.length;
	r.reset();
	assert.deepEqual(s.ran.slice(n), ["102:0/5", "102:0/6", "201:1", "201:2"]);
	// context 1 has objects from its replay: stale after a loss; 2 has none: made again
	const t = snapCore(), next = snapCore();
	let gone = false;
	(t.core.gl as unknown as { isContextLost: () => boolean }).isContextLost = () => gone;
	const r2 = await snapRenderer(t, { renew: async () => next.core });
	for (const c of made) await r2.call({ cmd: c });
	await r2.restore(blob);
	gone = true;
	await send(r2, cmd(GPU_CMD.CTX_CREATE, 3));
	assert.equal(await send(r2, cmd(GPU_CMD.SUBMIT_3D, 3, [0]), true), 0);
	// the new renderer gets the profile before its capsets are compared
	assert.deepEqual(next.events.slice(0, 3), ["profile 1", "capset 1", "capset 2"]);
	assert.deepEqual(next.ran, ["200:2", "200:3", "207:3"]);
	assert.equal(await send(r2, cmd(GPU_CMD.SUBMIT_3D, 1, [0]), true), GPU_RESP.ERR_UNSPEC);
});

test("a failed device saves nothing silently", async () => {
	const { gctx } = guestMemory();
	// a restore that failed: the guest holds what the snapshot made again, and nothing can save it
	{
		const { link, blob } = snapLink({ restore: async () => { throw new Error("resource 9 differs (-5 EIO)"); } });
		const b = new VirglGpuBackend(link, undefined, { snapshots: true });
		await assert.rejects(b.restoreState!(savedState(), blob, gctx), GpuRestoreError);
		assert.equal(b.blocker(), "virtio-gpu resources (a GPU snapshot session cannot save them: the restore failed: resource 9 differs (-5 EIO))");
		await assert.rejects(b.saveState!(), { message: `virtio-gpu: ${b.blocker()}` });
	}
	// a renderer that could not load: what the guest made blocks, with the load's error
	for (const snapshots of [true, false]) {
		const s = snapLink();
		const b = new VirglGpuBackend({ ...s.link, init: Promise.reject(new Error("no WebGL2 context")) }, undefined, { snapshots });
		await new Promise((r) => setTimeout(r, 0));
		b.command(cmd(GPU_CMD.CTX_CREATE, 1), ctx);
		b.command(create3d(5), ctx);
		b.command(cmd(GPU_CMD.SUBMIT_3D, 1, [0, 0]), ctx);
		// without snapshots: today's blocker, word for word
		assert.equal(b.blocker(), snapshots ? "virtio-gpu resources (a GPU snapshot session cannot save them: no 3D renderer: no WebGL2 context)" : "virtio-gpu resources");
		b.command(cmd(GPU_CMD.RESOURCE_UNREF, 0, [5]), ctx);
		assert.match(b.blocker(), snapshots ? /^virtio-gpu contexts \(.*no WebGL2 context\)$/ : /^virtio-gpu contexts$/);
		if (snapshots) await assert.rejects(b.saveState!(), /^Error: virtio-gpu: virtio-gpu contexts \(.*no WebGL2 context\)$/);
		b.command(cmd(GPU_CMD.CTX_DESTROY, 1), ctx);
		// nothing held, nothing lost
		assert.equal(b.blocker(), "");
		assert.equal(await b.saveState!(), null);
	}
});

test("a restore names why the renderer did not load", async () => {
	const { gctx } = guestMemory();
	const s = snapLink();
	const why = "the renderer refused the capset profile of snapshot sessions: too late, it gave a capset or made a context already (-16)";
	const b = new VirglGpuBackend({ ...s.link, init: Promise.reject(new Error(why)) }, undefined, { snapshots: true });
	await assert.rejects(b.restoreState!(savedState(), s.blob, gctx), (e: unknown) => e instanceof GpuRestoreError && e.reason === `no 3D renderer: ${why}`);
	assert.deepEqual(s.seen, []);
});

test("a module call that throws still rejects as promised", async () => {
	const s = snapCore({ throws: true });
	const r = await snapRenderer(s);
	await assert.rejects(r.save(), (e: unknown) => e instanceof Error && !(e instanceof GpuRestoreError) && e.message === "gpu save: Aborted(OOM)");
	await assert.rejects(r.restore(kwgpu([])), (e: unknown) => e instanceof GpuRestoreError && e.reason === "Aborted(OOM)");
	assert.equal(s.core.stderr, undefined, "the stderr listener is put back");
	// through the inline link: restoreState rejects with the renderer's reason
	const t = snapCore({ throws: true });
	const b = new VirglGpuBackend(inlineGpuLink(await snapRenderer(t)), undefined, { snapshots: true });
	await assert.rejects(b.restoreState!(savedState(), kwgpu([]), guestMemory().gctx), (e: unknown) => e instanceof GpuRestoreError && e.reason === "Aborted(OOM)");
	assert.deepEqual(t.ran, ["200:1", "200:2", "204:0/9", "204:0/10", "202:1"]);
});

// The kernel's side of a GPU snapshot session (kernel.ts snapshotPoint and boot): the device model's
// drain of commands in flight, its scanout after a restore, the transport's interrupt after a restore,
// and the snapshot point itself on a Kernel without a kernel (an empty module, as block.test.ts's).

/** A transport with the device model on queue 0 (8 entries at 0x1000/0x2000/0x3000), DRIVER_OK; `raised` counts the IRQs. */
function liveGpu(backend: GpuBackend, display = { wantedSize: () => ({ width: 640, height: 480 }), setScanout: (_s: DisplaySource | null) => {} }) {
	const mem = new WebAssembly.Memory({ initial: 1 });
	const host = { raised: 0 };
	const virtio = new VirtioHost({ memory: () => mem, raise: () => host.raised++ });
	const gpu = new VirtioGpu({ memory: () => mem, display, backend });
	virtio.add(gpu);
	return { gpu, virtio, host, ...driveQueue(virtio, () => mem) };
}

/** The guest driver's side of queue 0 of `virtio`'s device: set up, DRIVER_OK; `send` posts a command. */
function driveQueue(virtio: VirtioHost, memory: () => WebAssembly.Memory) {
	const imp = virtio.imports() as Record<string, (...a: unknown[]) => unknown>;
	assert.equal(imp.wasm_driver_virtio_init!(0), 16);
	assert.equal(imp.wasm_driver_virtio_queue_set!(0, 0, 8, 0x1000n, 0x2000n, 0x3000n), 0);
	imp.wasm_driver_virtio_status!(0, 1 | 2 | 8 | 4);
	let n = 0;
	/** Make `c` available as chain n (readable at 0x4000 + n * 0x100, a 24-byte answer at 0x8000 + n * 0x100) and notify. */
	const send = (c: Uint8Array) => {
		const mem = memory();
		const dv = new DataView(mem.buffer), u8 = new Uint8Array(mem.buffer);
		const d = 2 * n, at = 0x4000 + n * 0x100, out = 0x8000 + n * 0x100;
		u8.set(c, at);
		dv.setBigUint64(0x1000 + 16 * d, BigInt(at), true);
		dv.setUint32(0x1000 + 16 * d + 8, c.length, true);
		dv.setUint16(0x1000 + 16 * d + 12, 1, true); // NEXT
		dv.setUint16(0x1000 + 16 * d + 14, d + 1, true);
		dv.setBigUint64(0x1000 + 16 * (d + 1), BigInt(out), true);
		dv.setUint32(0x1000 + 16 * (d + 1) + 8, 24, true);
		dv.setUint16(0x1000 + 16 * (d + 1) + 12, 2, true); // WRITE
		dv.setUint16(0x2000 + 4 + 2 * n, d, true);
		dv.setUint16(0x2000 + 2, ++n, true);
		imp.wasm_driver_virtio_notify!(0, 0);
		return () => new DataView(memory().buffer).getUint32(out, true);
	};
	const used = () => new DataView(memory().buffer).getUint16(0x3000 + 2, true);
	return { imp, send, used };
}

/** A backend in a snapshot session whose commands answer when the test says; its save gives nothing unless told. */
function slowBackend(extra: Partial<GpuBackend> = {}) {
	const later: Array<() => void> = [];
	const calls = { saves: 0 };
	const backend: GpuBackend = {
		features: 0n, capsetCount: 0, snapshots: true, resource: () => null,
		command: () => new Promise<Uint8Array>((resolve) => later.push(() => {
			const r = new Uint8Array(24);
			new DataView(r.buffer).setUint32(0, GPU_RESP.OK_NODATA, true);
			resolve(r);
		})),
		saveState: () => Promise.resolve(null),
		...extra,
	};
	const save = backend.saveState;
	if (save) backend.saveState = () => (calls.saves++, save());
	return { backend, calls, answer: () => later.shift()?.() };
}

/** A Kernel without a kernel (block.test.ts's fakeKernel) whose virtio-gpu has `backend`, its queue set up as liveGpu's. */
function pointKernel(backend: GpuBackend) {
	const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
	const k = new Kernel({ module, gpu: true, gpuBackend: backend, write: () => {}, log: () => {} });
	k.memory = new WebAssembly.Memory({ initial: 1 });
	k.irqAddr = 64;
	(k as unknown as { wasi: object }).wasi = { monotonicMs: () => 0 }; // a snapshot taken needs the guest's clock
	const seen = { error: "", taken: null as KernelSnapshot | null };
	/**
	 * wasm_snapshot_point (every task parked) for a snapshot() waiting, asked for `retries` times before: its
	 * answer (-16: refused or asked again, the guest goes on) and the snapshot's error.
	 */
	const point = async (retries = 0) => {
		seen.error = "";
		seen.taken = null;
		k.snapshotWaiter = { resolve: (s) => { seen.taken = s; }, reject: (e) => { seen.error = e.message; }, stop: false, commitTimeoutMs: 1000, forkDisks: false, bits: 0, retries };
		const t0 = performance.now();
		const code = await k.snapshotPoint(0, 0n);
		return { code, error: seen.error, ms: performance.now() - t0 };
	};
	return { k, point, seen, ...driveQueue(k.virtio, () => k.memory) };
}

test("the snapshot point's drain: commands in flight are answered first, within the wait", async () => {
	const s = slowBackend();
	const { gpu, send, used } = liveGpu(s.backend);
	assert.equal(gpu.snapshots, true);
	assert.equal(await gpu.drainCommands(10), true, "nothing in flight");
	const fenced = cmd(GPU_CMD.SUBMIT_3D, 1);
	new DataView(fenced.buffer).setUint32(4, 1, true);
	const a = send(cmd(GPU_CMD.SUBMIT_3D, 1)), b = send(fenced);
	assert.equal(gpu.blocker(), "virtio-gpu commands");
	assert.equal(used(), 0);
	const drained = gpu.drainCommands(1000);
	setTimeout(() => s.answer(), 20);
	// the second came while the first held the queue: answered once the first is
	setTimeout(() => s.answer(), 40);
	assert.equal(await drained, true);
	assert.equal(used(), 2);
	assert.equal(a(), GPU_RESP.OK_NODATA);
	assert.equal(b(), GPU_RESP.OK_NODATA);
	assert.equal(gpu.blocker(), "");
	// one that is never answered: false after the wait
	send(cmd(GPU_CMD.SUBMIT_3D, 1));
	const t0 = performance.now();
	assert.equal(await gpu.drainCommands(30), false);
	assert.ok(performance.now() - t0 >= 25);
	assert.equal(gpu.blocker(), "virtio-gpu commands");
	// without a session there is nothing to save with
	assert.equal(liveGpu({ ...s.backend, snapshots: undefined }).gpu.snapshots, false);
});

test("a backend with snapshots but no saveState: no session, and every snapshot is refused rather than taken without its 3D state", async () => {
	const { gpu } = liveGpu(slowBackend({ saveState: undefined }).backend);
	assert.equal(gpu.snapshots, false);
	assert.equal(gpu.held(), "virtio-gpu 3D state (its backend has snapshots but no saveState)");
	assert.equal(liveGpu(slowBackend().backend).gpu.held(), "");
	const r = await pointKernel(slowBackend({ saveState: undefined }).backend).point();
	assert.deepEqual([r.code, r.error], [-16, "snapshot: virtio-gpu 3D state (its backend has snapshots but no saveState) in flight"]);
});

const savedGpu = { state: { v: 1, contexts: [], resources: [], scanout: null } as VirglDeviceState, blob: Uint8Array.of(1) };

test("the snapshot point asks the device again after each wait: a 2D resource the guest queued behind a stalled command, or state left after the save, refuses it", async () => {
	const s = slowBackend({ saveState: async () => savedGpu });
	const { k, point, send } = pointKernel(s.backend);
	// A 3D command (unfenced: it holds the queue), then a dumb buffer's RESOURCE_CREATE_2D the guest queued behind it.
	send(cmd(GPU_CMD.SUBMIT_3D, 1));
	send(cmd(GPU_CMD.RESOURCE_CREATE_2D, 0, [7, 1, 64, 64]));
	assert.equal(k.virtio.blocker(), "virtio-gpu commands");
	assert.equal(k.virtio.held(), "");
	setTimeout(() => s.answer(), 20);
	const r = await point();
	assert.equal(k.gpu!.resourceCount, 1, "the drain took the create");
	assert.deepEqual([r.code, r.error], [-16, "snapshot: virtio-gpu resources in flight"]);
	assert.equal(s.calls.saves, 0, "refused before the renderer's save");
	// The backend names state only once its save is done (a renderer that failed meanwhile).
	let failed = "";
	const late = slowBackend({ blocker: () => failed, saveState: async () => {
		failed = "virtio-gpu contexts (a GPU snapshot session cannot save them: the renderer was lost)";
		return savedGpu;
	} });
	const r2 = await pointKernel(late.backend).point();
	assert.deepEqual([r2.code, r2.error], [-16, `snapshot: ${failed} in flight`]);
	assert.equal(late.calls.saves, 1);
	// A command answered in the wait and nothing held after it: taken, with the renderer's state.
	const answered = slowBackend({ saveState: async () => savedGpu });
	const c = pointKernel(answered.backend);
	c.send(cmd(GPU_CMD.SUBMIT_3D, 1));
	setTimeout(() => answered.answer(), 20);
	const r3 = await c.point();
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual([r3.code, r3.error], [0, ""]);
	assert.deepEqual([...c.seen.taken?.gpu ?? []], [1]);
	assert.deepEqual(c.seen.taken?.devices.gpu?.virgl, savedGpu.state);
});

test("the snapshot point asks every device again after its waits: a network frame that came meanwhile has the point asked for again, as a synchronous point does, until SNAPSHOT_BUSY_RETRIES are used up", async () => {
	const frame = () => new Uint8Array(60);
	// During the renderer's save: -EBUSY with the snapshot still waiting for the next point (the guest
	// runs in between and takes the frame), which takes it.
	let k: Kernel | undefined, frames = 1;
	const s = slowBackend({ saveState: async () => (frames-- > 0 && k!.receiveFrame(frame()), savedGpu) });
	const a = pointKernel(s.backend);
	k = a.k;
	const r = await a.point();
	assert.deepEqual([r.code, r.error, a.k.snapshotWaiter?.retries], [-16, "", 1]);
	assert.equal(s.calls.saves, 1);
	a.k.netRx.length = 0;
	assert.equal(await a.k.snapshotPoint(0, 0n), 0);
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual([...a.seen.taken?.gpu ?? []], [1]);
	assert.equal(s.calls.saves, 2);
	// The retries used up: refused.
	frames = 1;
	const r2 = await a.point(SNAPSHOT_BUSY_RETRIES);
	assert.deepEqual([r2.code, r2.error, a.k.snapshotWaiter], [-16, "snapshot: network frames in flight", null]);
	// During the drain: asked again before the renderer's save.
	const d = slowBackend({ saveState: async () => savedGpu });
	const b = pointKernel(d.backend);
	b.send(cmd(GPU_CMD.SUBMIT_3D, 1));
	setTimeout(() => {
		b.k.receiveFrame(frame());
		d.answer();
	}, 20);
	const r3 = await b.point();
	assert.deepEqual([r3.code, r3.error, b.k.snapshotWaiter?.retries], [-16, "", 1]);
	assert.equal(d.calls.saves, 0);
	// the guest took the frame: the next point takes the snapshot
	b.k.netRx.length = 0;
	assert.equal(await b.k.snapshotPoint(0, 0n), 0);
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual([...b.seen.taken?.gpu ?? []], [1]);
});

test("the snapshot point gives up: a command not answered within 2000 ms, no renderer state within 5000 ms in all; a stop meanwhile unwinds the kernel's stack", async () => {
	const s = slowBackend();
	const a = pointKernel(s.backend);
	a.send(cmd(GPU_CMD.SUBMIT_3D, 1));
	const r = await a.point();
	assert.deepEqual([r.code, r.error], [-16, "snapshot: virtio-gpu commands in flight (not answered within 2000 ms)"]);
	assert.ok(r.ms >= 1990 && r.ms < 3000, `${r.ms.toFixed(0)} ms`);
	assert.equal(s.calls.saves, 0);
	// A save that never settles (the renderer's link: its owner never answers).
	const r2 = await pointKernel(slowBackend({ saveState: () => new Promise(() => {}) }).backend).point();
	assert.deepEqual([r2.code, r2.error], [-16, "snapshot: virtio-gpu 3D state not saved within 5000 ms"]);
	assert.ok(r2.ms >= 4990 && r2.ms < 6000, `${r2.ms.toFixed(0)} ms`);
	// Stopped while the renderer saves, which then fails: the kernel is not resumed (no answer); its stack
	// unwinds (the import throws STACK_DROPPED), as every stack of a stopped kernel.
	let fail = (_e: Error) => {};
	const c = pointKernel(slowBackend({ saveState: () => new Promise((_, no) => { fail = no; }) }).backend);
	const answer = c.point();
	await new Promise((r) => setTimeout(r, 10));
	c.k.stop({ reason: "the host stopped it" });
	fail(new Error("gpu save: the renderer went away"));
	assert.equal(await Promise.race([answer.then(() => "answered", (e) => (e === STACK_DROPPED ? "unwound" : e)), new Promise((r) => setTimeout(() => r("pending"), 100))]), "unwound");
	assert.equal(c.seen.error, "snapshot: the kernel ended at its consistent point (the host stopped it)");
});

/**
 * No WebGL in Node: an OffscreenCanvas whose context is a stub (until the test ends), and a module that makes a
 * renderer core on it that GpuRenderer takes up (the profile, both capsets), so that it listens for the loss.
 * Each context's loss comes as the browser's does: the context says lost at once, its canvas hears
 * webglcontextlost from a later task. `lost()` counts the contexts let go.
 */
function stubWebGl(t: { after(fn: () => void): void }) {
	const g = globalThis as { OffscreenCanvas?: unknown };
	const had = g.OffscreenCanvas;
	t.after(() => { g.OffscreenCanvas = had; });
	let lost = 0;
	const makeGl = () => {
		const canvas = new EventTarget();
		let gone = false;
		return {
			VERSION: 0x1f02, RENDERER: 0x1f01, getParameter: () => "stub", isContextLost: () => gone, canvas,
			getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext: () => {
				lost++;
				gone = true;
				setTimeout(() => canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true })), 0);
			} } : null),
		};
	};
	g.OffscreenCanvas = class { getContext() { return makeGl(); } };
	const gpu = "{ setProfile: () => 0, capset: (id) => (id === 1 ? { version: 1, data: new Uint8Array(308) } : { version: 2, data: new Uint8Array(1408) })," +
		" format: () => 0, command: () => 0, fence: () => 0, fencesDone: () => 0, buffer: (n) => new Uint8Array(n) }";
	const module = new URL(`data:text/javascript,${encodeURIComponent(`export default async () => ({ virgl: { init() {}, gpu: ${gpu} } });`)}`);
	const logs: string[] = [];
	return { module, logs, log: (m: string) => void logs.push(m), lost: () => lost, settle: () => new Promise((r) => setTimeout(r, 20)) };
}

test("gl: { snapshots: true } with gpu: a session renderer, loaded before the kernel boots; dropGl() lets its WebGL2 context go", async (t) => {
	const { module, logs, log, lost, settle } = stubWebGl(t);
	const prep = prepareGl({ snapshots: true }, true, false, { module }, log)!;
	assert.equal(prep.session, true);
	assert.equal(prep.opts.eager, true);
	assert.equal(prep.loader!.status.eager, true);
	assert.equal(prep.gpu!.snapshots, true);
	assert.equal(prep.gpu!.started, true, "loading before the boot (its capset profile before any capset)");
	await prep.loader!.loaded;
	await prep.gpu!.init;
	// Without the option, or without gpu: no session, and the renderer loads on the guest's first GL use.
	const plain = prepareGl({}, true, false, { module }, log)!;
	assert.deepEqual([plain.session, plain.opts.eager, plain.gpu!.snapshots, plain.gpu!.started], [false, undefined, false, false]);
	const noGpu = prepareGl({ snapshots: true }, false, true, { module }, log)!;
	assert.deepEqual([!!noGpu.session, noGpu.opts.eager, noGpu.gpu], [false, undefined, undefined]);

	// The renderer is up and listens for its context's loss: dropGl() lets the context go, and no one reports a loss.
	const before = lost();
	dropGl(prep);
	await settle();
	assert.equal(lost(), before + 1, "the session's WebGL2 context is let go");
	assert.ok(!logs.some((l) => /was lost/.test(l)), `not reported as a loss: ${logs.filter((l) => /was lost/.test(l))}`);
	assert.deepEqual([prep.gpu!.stats.losses, prep.gpu!.stats.contextLost, prep.loader!.status.losses], [0, false, 0], "nor counted");
	// The same while the renderer is still loading (a boot that fails early): its core, once up, is not listened to.
	const early = prepareGl({ snapshots: true }, true, false, { module }, log)!;
	dropGl(early);
	await early.loader!.loaded;
	await settle();
	assert.equal(lost(), before + 2);
	assert.ok(!logs.some((l) => /was lost/.test(l)), `not reported as a loss: ${logs.filter((l) => /was lost/.test(l))}`);
	assert.deepEqual([early.gpu!.stats.losses, early.gpu!.stats.contextLost], [0, false]);
	// A loss the browser makes is still heard by a renderer not dropped.
	const kept = prepareGl({ snapshots: true }, true, false, { module }, log)!;
	await kept.gpu!.init;
	(kept.gpu as unknown as { stats: { losses: number } }).stats.losses = 0;
	const core = await kept.loader!.loaded;
	core.gl.getExtension("WEBGL_lose_context")!.loseContext();
	await settle();
	assert.equal(kept.gpu!.stats.losses, 1);
	assert.ok(logs.some((l) => /\[gl\] virtio-gpu: the WebGL2 context was lost/.test(l)));
});

test("createKernel: a session renderer is let go when the boot fails before the kernel exists (a kernel that does not compile)", async (t) => {
	const { module, log, lost, settle } = stubWebGl(t);
	await assert.rejects(createKernelOn({} as Platform, { kernel: Uint8Array.of(0, 1, 2, 3), gpu: true, gl: { snapshots: true, module }, log }),
		{ name: "BootError", message: /Compiling the kernel failed/ });
	await settle();
	await settle();
	assert.equal(lost(), 1, "its WebGL2 context is let go (browsers cap live contexts; a page may try again)");
});

test("after a restore with GPU state: the display shows the restored 3D scanout; a failed restore shows nothing", async () => {
	const shown: Array<DisplaySource | null> = [];
	const display = { wantedSize: () => ({ width: 640, height: 480 }), setScanout: (src: DisplaySource | null) => void shown.push(src) };
	const scanout = cmd(GPU_CMD.SET_SCANOUT, 0, [0, 0, 64, 48, 0, 5]);
	const state: VirglDeviceState = { v: 1, contexts: [], resources: [], scanout: Buffer.from(scanout).toString("base64") };
	const got: Array<[VirglDeviceState, number[]]> = [];
	const ok = liveGpu({ ...slowBackend().backend, resource: (id) => (id === 5 ? { width: 64, height: 64 } : null),
		restoreState: async (st, blob, c) => {
			assert.ok(c.memory() instanceof WebAssembly.Memory);
			got.push([st, [...blob ?? []]]);
		} }, display);
	await ok.gpu.restore3d(state, Uint8Array.of(9, 9));
	assert.deepEqual(got, [[state, [9, 9]]]);
	assert.equal(shown.length, 1);
	assert.deepEqual(shown[0]!.mode, { width: 64, height: 48, stride: 256, format: FOURCC_XRGB8888 });
	assert.equal(shown[0]!.pixels(), null, "the renderer presents it");
	assert.deepEqual(ok.gpu.scanoutMode, { width: 64, height: 48, stride: 256, format: FOURCC_XRGB8888 });
	// no scanout saved: the display stays kwfb's
	shown.length = 0;
	const none = liveGpu({ ...slowBackend().backend, restoreState: async () => {} }, display);
	await none.gpu.restore3d({ ...state, scanout: null }, Uint8Array.of(9, 9));
	assert.equal(shown.length, 0);
	assert.equal(none.gpu.scanoutMode, null);
	// a refused restore: its GpuRestoreError, and nothing shown
	const bad = liveGpu({ ...slowBackend().backend, resource: () => ({ width: 64, height: 64 }),
		restoreState: () => Promise.reject(new GpuRestoreError("a blob of another renderer build")) }, display);
	await assert.rejects(bad.gpu.restore3d(state, Uint8Array.of(9, 9)), (e: unknown) => e instanceof GpuRestoreError && e.reason === "a blob of another renderer build");
	assert.equal(shown.length, 0);
	// a device without a session's restore: refused as a GpuRestoreError
	const plain = liveGpu({ ...slowBackend().backend, snapshots: false }, display);
	await assert.rejects(plain.gpu.restore3d(state, Uint8Array.of(9, 9)), (e: unknown) => e instanceof GpuRestoreError && /no 3D renderer in a GPU snapshot session/.test(e.reason));
});

test("after a restore: each live virtio device's interrupt is raised once", () => {
	const { virtio, imp, host } = liveGpu(slowBackend().backend);
	const before = host.raised;
	virtio.interruptAll();
	assert.equal(host.raised, before + 1);
	assert.equal(imp.wasm_driver_virtio_interrupt!(0), 1, "the used-buffer bit");
	assert.equal(imp.wasm_driver_virtio_interrupt!(0), 0);
	// a device the driver has not set up (not DRIVER_OK): nothing
	const idle = new VirtioHost({ memory: () => new WebAssembly.Memory({ initial: 1 }), raise: () => host.raised++ });
	idle.add(new VirtioGpu({ memory: () => new WebAssembly.Memory({ initial: 1 }), display: { wantedSize: () => ({ width: 64, height: 64 }), setScanout: () => {} } }));
	const n = host.raised;
	idle.interruptAll();
	assert.equal(host.raised, n);
});

test("video(): a frame drawn into a resource's texture with the context's state restored; refusals and GL errors say why", async () => {
	const G = { TEXTURE_2D: 0xde1, TEXTURE_BINDING_2D: 0x8069, PIXEL_UNPACK_BUFFER: 0x88ec, PIXEL_UNPACK_BUFFER_BINDING: 0x88ef, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, NONE: 0,
		UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243, UNPACK_ROW_LENGTH: 0xcf2, UNPACK_SKIP_PIXELS: 0xcf4, UNPACK_SKIP_ROWS: 0xcf3, UNPACK_ALIGNMENT: 0xcf5 };
	// a guest's state left as vrend might leave it
	const state = new Map<number, unknown>([[G.UNPACK_FLIP_Y_WEBGL, false], [G.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true], [G.UNPACK_COLORSPACE_CONVERSION_WEBGL, 0x9244], [G.UNPACK_ROW_LENGTH, 77], [G.UNPACK_SKIP_PIXELS, 3], [G.UNPACK_SKIP_ROWS, 2], [G.UNPACK_ALIGNMENT, 1], [G.TEXTURE_BINDING_2D, "guest-tex"], [G.PIXEL_UNPACK_BUFFER_BINDING, "guest-pbo"]]);
	const before = new Map(state);
	const calls: unknown[][] = [];
	let error = 0, throws: Error | null = null;
	const gl = {
		...G, canvas: new EventTarget(), isContextLost: () => false,
		getParameter: (k: number) => state.get(k),
		pixelStorei: (k: number, v: unknown) => void state.set(k, v),
		bindTexture: (_t: number, x: unknown) => void state.set(G.TEXTURE_BINDING_2D, x),
		bindBuffer: (_t: number, x: unknown) => void state.set(G.PIXEL_UNPACK_BUFFER_BINDING, x),
		texSubImage2D: (...a: unknown[]) => {
			if (throws) throw throws;
			calls.push([...a.slice(0, 8), state.get(G.TEXTURE_BINDING_2D), state.get(G.PIXEL_UNPACK_BUFFER_BINDING), state.get(G.UNPACK_FLIP_Y_WEBGL), state.get(G.UNPACK_PREMULTIPLY_ALPHA_WEBGL), state.get(G.UNPACK_COLORSPACE_CONVERSION_WEBGL), state.get(G.UNPACK_ROW_LENGTH)]);
		},
		getError: () => {
			const e = error;
			error = 0;
			return e;
		},
	};
	const infos: Record<number, { texture: unknown; width: number; height: number; format: number; yTop: boolean }> = {
		5: { texture: "tex5", width: 64, height: 48, format: 2, yTop: false },
		6: { texture: "tex6", width: 64, height: 48, format: 134, yTop: true },
		7: { texture: "tex7", width: 64, height: 48, format: 64, yTop: false },
	};
	const core = { gpu: { ...fakeCore("v").core.gpu, info: (r: number) => infos[r] ?? null }, gl } as unknown as GpuRendererCore;
	const r = new GpuRenderer(async () => core);
	r.start();
	await r.init;
	const frame = { tag: "frame" };
	// B8G8R8X8: top left, cropped to the texture (a 1088-row frame into 1080 rows, here 50 into 48)
	assert.equal(r.video(5, frame, 64, 50), null);
	assert.deepEqual(calls.pop(), [G.TEXTURE_2D, 0, 0, 0, 64, 48, G.RGBA, G.UNSIGNED_BYTE, "tex5", null, false, false, G.NONE, 0]);
	assert.deepEqual(state, before, "the guest's state restored");
	// R8G8B8X8, Y_0_TOP: flipped, at the bottom rows of the texture
	assert.equal(r.video(6, frame, 60, 40), null);
	assert.deepEqual(calls.pop()!.slice(0, 6), [G.TEXTURE_2D, 0, 0, 8, 60, 40]);
	assert.equal(calls.length, 0);
	// a format not held as RGBA8, an unknown resource
	assert.match(r.video(7, frame, 64, 48)!, /format 64/);
	assert.match(r.video(9, frame, 64, 48)!, /no such texture/);
	// a GL error (cleared) and a throw: reported, the state still restored
	error = 0x502;
	assert.match(r.video(5, frame, 64, 48)!, /GL error 0x502/);
	assert.equal(gl.getError(), 0);
	throws = Object.assign(new TypeError("Overload resolution failed."), { name: "TypeError" });
	assert.match(r.video(5, frame, 64, 48)!, /texSubImage2D: TypeError/);
	assert.deepEqual(state, before);
});
