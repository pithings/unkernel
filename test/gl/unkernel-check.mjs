#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Guest GL end to end in headless Chromium: unkernel (the built package,
// dist/) boots Debian with the prepared data disk (debian-disk.mjs: Mesa
// from apt, made once) and createKernel({ gl: true }), whose wasm renderer
// runs on the page's WebGL2 (ANGLE on SwiftShader here, software: the virgl
// numbers are a floor) and whose forwarder the SDK starts in the guest. The
// page (unkernel-page.js) runs, in the guest:
//
//   a  eglinfo -B -p surfaceless on virpipe: the renderer must be virgl
//   b  kwgl-state.c (built for the guest by build-guest-state.sh): seven
//      clients with different GL state interleaved on the page's renderer,
//      whose 60 frame checksums must equal those of each client run alone
//      (as vtest-check.sh state); with --state-ref FILE (a state.txt of
//      `test/gl/bridge-check.sh --wasm --keep state` on this host) they
//      must also equal the host's; the same clients on llvmpipe are
//      reported, not judged (another rasterizer rounds differently)
//   c  glmark2-es2 under Xvfb, the same scenes at the same size, on
//      llvmpipe and on virgl: FPS of each (default 640x480; build, texture,
//      shading=phong, jellyfish and desktop, 10 s each; --scenes takes a
//      comma-separated list of glmark2 -b values)
//
//   node test/gl/unkernel-check.mjs [--worker] [--size WxH] [--scenes LIST] [--skip a,b,c]
//        [--state-ref FILE] [--out DIR] [--browser BIN] [--gl-flags FLAGS] [--timeout S] [--no-build]
//   node test/gl/unkernel-check.mjs --drm [--resize WxH] [--eager | --fail [--glfail module]] [--snapshot] [--gpu-snapshot] ...
//   node test/gl/unkernel-check.mjs --drm --gpu-snapshot save|restore [--expect-restore-error] --port N --keep-profile --out DIR
//        [--virgl DIR] ...
//
// --drm checks the virtio-gpu path instead (drm-page.js): a kernel with
// kwvirtio (--kernel, default $KW_BUILD/bundle/unkernel.wasm) and
// createKernel({ gl: true, gpu: true }), and in the guest, with no GL
// environment variables:
//
//   a  eglinfo -B on the gbm and surfaceless platforms: the renderer must
//      be virgl, through /dev/dri (with --gpu-snapshot `virgl (WebGL2)`
//      and OpenGL ES 3.0, the capset profile's); libdrm's drmdevice
//      (drmGetDevices2, as Mesa's loader enumerates) must list the card
//   b  kmscube (GBM buffers page-flipped with KMS): its frames must reach
//      the page's canvas (drawn from the renderer's texture, no readback)
//      and equal the scanout read back in the same task, and not be flat
//   c  glmark2-es2-drm against glmark2-es2 under Xvfb on virpipe (the vtest
//      path), the same scenes (default build, texture, shading=phong, 5 s
//      each) at the display's size (--size), on screen (DRM page flips are
//      paced by virtio-gpu's 60 Hz vblank timer; vtest reads each frame
//      back for Xvfb) and with --off-screen: FPS of each, reported
//   d  kwgl-state on the DRM path: interleaved against each client alone,
//      and against the same clients on the vtest path (the same renderer)
//   e  test/gpu/prime.c as the default user: a resource exported as a dmabuf
//      and imported by a second opener names the same host resource
//      (DRM_IOCTL_VIRTGPU_RESOURCE_INFO), and the host finds its texture
//      (GlHost.gpu.texture()) with the pattern the importer uploaded
//   g  window images: test/gpu/window-image.c (built for the guest as
//      kwgl-state is) draws a picture with translucent quadrants into GBM
//      window surfaces (EGL, Mesa's virgl) of ARGB8888, XRGB8888 and, where
//      Mesa has the configs, ABGR8888 and XBGR8888; the page takes each
//      front buffer's resource as an ImageBitmap (GlHost.gpu.image()) and
//      composites it over black and over white: alpha premultiplied, the
//      top row at the top (flipY: at the bottom), X formats opaque, a
//      cropped rectangle; null for unknown ids; the cost per image at
//      800x600 and 1920x1080 (and against readPixels, reported); then
//      kmscube's frames on the page's canvas, drawn plain and over white,
//      must equal the scanout read back while images are taken between
//      its presents (skip=b2 leaves that part out)
//   h  test/gpu/int-attrib.c (built as kwgl-state is): a GLES 3 draw with
//      integer vertex attributes (instanced, as Firefox's WebRender draws)
//      into an RGBA8 and an RGBA8UI colour buffer, read back: the pixels
//      must be right and the guest's kernel must log no failed virtio-gpu
//      command (WebGL refuses a draw whose shader input types differ from
//      the attributes', which put the renderer's context in error)
//   m  test/gpu/msaa.c (built as kwgl-state is): 4 samples for each colour
//      and depth format OpenGL ES 3.0 requires (what Chromium's ANGLE needs
//      before it offers ES 3.0), and a 4-sample draw with a depth test
//      resolved by glBlitFramebuffer: right colours, partly covered pixels
//      on the triangle's edge, no failed virtio-gpu command
//   t  test/gpu/feedback.c (built as kwgl-state is): draws with textures
//      that the shaders never sample left on used units (as Firefox's
//      WebRender leaves them): one attached to the draw framebuffer (a
//      feedback loop), an integer one on a float sampler and a float one
//      on an integer sampler, then draws that sample the units again (the
//      real textures back once legal), each read back: the colours must
//      be right and no virtio-gpu command may fail (WebGL refuses such a
//      draw)
//   r  a display size change on the running machine (vm.updateDisplaySize()
//      to --resize WxH, default 960x540): test/gpu/kms-hotplug.c (built
//      here) reads the drm uevent with HOTPLUG=1 from netlink and probes
//      the new preferred mode; kmscube started afterwards puts that mode on
//      the scanout, and the display's mode and the page's canvas follow;
//      glmark2-es2-drm's surface has that size; modetest -c is reported
//
// --lose adds step l: glmark2-es2-drm twice (both without a failed
// virtio-gpu command), then the renderer's WebGL2 context lost
// (WEBGL_lose_context) four times: during glmark2-es2-drm and restored;
// during kmscube and a vtest glmark2-es2 and restored; during
// glmark2-es2-drm and not restored; during kmscube with getContext giving
// no WebGL2 for a while. Each time the programs running at the loss must
// end and a kmscube started after it must render (its frames on the
// canvas equal the scanout read back, no failed command in the guest's
// kernel); after the first, a dumb-buffer KMS client (test/gpu/kms-dumb.c)
// must show its picture and a vtest client must get virgl.
//
// --snapshot adds step s (the Debian disk's overlay then lives in the
// page's IndexedDB, so that the machine can be snapshotted): prime.c leaves
// its importer's DRM file with a 3D context that has no resource and never
// submitted (a Wayland relay between clients); the snapshot must be taken
// (with stop) and restored in the same page, where the importer imports
// and uploads a new buffer through that context: its picture must reach
// GlHost.gpu.image() with no renderer error
//
// --gpu-snapshot boots a GPU snapshot session (createKernel({ gl: {
// snapshots: true }, gpu: true }), the disk's overlay in IndexedDB as with
// --snapshot) and adds step S after the others: snapshots taken while GL
// programs run, each restored in the same page with createKernel({
// restore }) (gl.md, Snapshots with live GL state). The renderer then loads
// before the boot by design, so "lazy" is judged as "eager" instead; step s
// (with --snapshot) finds its idle context made again by the session's
// restore, not by the device on first use (no "from before a restore"
// line): it must be in the snapshot's device records and the restored
// renderer must have restored a blob. Step S:
//
//   S1 kwgl-state (-t 60, the seven clients): the reference is the same
//      command run alone in the machine first; a second run with
//      KWGL_PAUSE=30:/tmp/go (each client waits after its 30th turn until
//      the file exists) reaches the pause in all seven; vm.snapshot({ stop:
//      true }) must succeed at the first attempt and the restore resolve;
//      after `touch /tmp/go` in the restored machine the program must exit
//      0 with its 450 checksum lines (60 a client, query's 30 on its odd
//      turns, mip's level-1 60 more) equal to the reference's; the guest's
//      kernel log (cleared before the run) must have no `response 0x12`
//      line (a failed virtio-gpu command); the resources the save CLEARED
//      (read from the KWGPU1 blob) must all be depth, stencil or
//      multisample ones, as many as its stats.cleared
//   S2 kmscube, in the machine S1 restored: at least 30 frames on the
//      canvas before the snapshot; the snapshot taken within 3 attempts
//      (kmscube animates: a refusal names what was in flight); after the
//      restore at least 30 new frames on the canvas within 10 s of
//      createKernel resolving (the restore presents the saved frame as seq
//      1; new ones are seq 2 on); three sampled frames equal the scanout
//      read back in the same task and are not flat; no `response 0x12`
//      line; CLEARED resources as in S1
//
// For each it prints the blob's bytes, the resources saved and cleared, the
// save's ms (the renderer's, and vm.snapshot()'s against the snapshot
// point's 5 s bound) and the restore's (createKernel to the first new
// frame; for S1, to createKernel resolving).
//
// --gpu-snapshot save and --gpu-snapshot restore split step S over two
// runs, so that a snapshot saved on one WebGL2 implementation is restored
// on another (another --gl-flags; gl.md, Snapshot sessions) or by another
// renderer build. Both runs take one --out, --port N and --keep-profile:
// the restore needs the saving run's IndexedDB (the disk's overlay as the
// snapshot sealed it), so the same origin and the same browser profile
// (--out/chromium-profile, kept; Chrome is then closed with SIGTERM before
// SIGKILL, so that it writes the profile out).
//
//   save     the steps not skipped, then S1 up to its snapshot: the
//            snapshot is encoded (encodeSnapshot) and posted to
//            --out/gsnap.kwsnap, and the run ends there. It passes as S1
//            does up to the restore, and when the file has the bytes the
//            page encoded.
//   restore  the page boots no fresh machine (that would write the disk's
//            overlay): it fetches gsnap.kwsnap and restores it
//            (createKernel({ restore })), lets S1's clients go, then
//            starts a kmscube in the restored machine; no other step runs
//            (--skip is not read). It passes when the restore resolves;
//            kwgl-state exits 0; the turns before the pause (in the
//            guest's memory) equal the saving run's reference (its
//            result.json); the turns after it equal the restoring
//            renderer's own run of the same command (run alone after it:
//            exit 0, its 450 checksums); no samples-passed is above 0; at
//            least 30 of kmscube's frames reach the canvas and three
//            sampled ones equal the scanout read back and are not flat;
//            and the guest's kernel logs no `response 0x12` line from
//            S1's start on. The turns after the pause are reported next
//            to the saving run's reference, not judged: another
//            rasterizer rounds differently, as with llvmpipe above. Its
//            files go to --out/restore; a second restore of one snapshot
//            is refused (the first one's machine wrote the disk's
//            overlay).
//   --expect-restore-error (with restore): the restore must reject with
//            a GpuRestoreError whose reason names the blob's build and
//            another one for the module (a renderer of another build:
//            --virgl), and that is this mode's passing result. Nothing
//            boots, so the snapshot can be restored after it; its files go
//            to --out/restore-error.
//
// --virgl DIR: the page's renderer is DIR's virgl.mjs and virgl.wasm (served
// as /alt/), not dist/'s. --port N: the server's port (default any free
// one). --keep-profile: keep --out/chromium-profile.
//
// and reports the renderer's status (vm.gl.status) and when the page
// fetched virgl.mjs and virgl.wasm: by default the renderer loads on the
// guest's first GL use, so neither is fetched by the time gl.ready
// resolves (judged as "lazy"); --eager loads it before the boot
// (createKernel({ gl: { eager: true } })). --fail checks the guest without
// a renderer instead (step f; skips a to e unless --skip says otherwise):
// with --glfail module the module URL does not exist, so the renderer
// fails at the guest's first GL use (the device offered 3D); with
// --gl-flags "--disable-webgl" (or another browser without WebGL2) the
// probe before the boot finds no WebGL2 context and the device is 2D.
// Either way it reports eglinfo on gbm and surfaceless, kmscube and the
// kernel's messages, and judges test/gpu/kms-dumb.c (a dumb-buffer KMS
// client, built here) and that GL programs did not get virgl.
// --gl-delay S serves virgl.mjs S seconds late (a slow network), so the
// first GL program's capset request waits that long for the renderer.
//
// Builds first, each skipped when done: dist (pnpm build, unless
// --no-build), the disk ($KW_BUILD/gl/debian-gl.img), kwgl-state for the
// guest. Exit 0 when every step run passed, 1 on a failure, 2 when it could
// not run. Writes the steps' output, the frames (PPM), the page's log and
// the guest's console to --out (default a new /tmp/kwgl.* directory,
// printed). The images are served read-only with Range support; the
// guest's writes stay in the page's memory.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const build = process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(root, "vendor/build");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : dflt;
};
const has = (name) => args.includes(name);
const usage = (msg) => {
	console.error(msg);
	process.exit(2);
};
// --gpu-snapshot [save|restore]: the next argument is its value only when it is one of the two
const gsNext = args[args.indexOf("--gpu-snapshot") + 1];
const gsMode = !has("--gpu-snapshot") ? null : gsNext === "save" || gsNext === "restore" ? gsNext : "page";
if (gsMode === "page" && gsNext !== undefined && !gsNext.startsWith("--")) usage(`--gpu-snapshot takes save or restore, not "${gsNext}"`);
if (has("--gpu-snapshot") && !has("--drm")) usage("--gpu-snapshot needs --drm (step S runs on the DRM page)");
const port = Number(opt("--port", "0"));
if (!Number.isInteger(port) || port < 0 || port > 65535) usage(`--port ${opt("--port")}: not a port`);
if ((gsMode === "save" || gsMode === "restore") && !(port > 0 && has("--keep-profile") && opt("--out")))
	usage(`--gpu-snapshot ${gsMode} needs --port N, --keep-profile and --out DIR: the restoring run needs the saving run's IndexedDB (the same origin and browser profile) and its snapshot file`);
if (has("--expect-restore-error") && gsMode !== "restore") usage("--expect-restore-error goes with --gpu-snapshot restore");
const virglDir = opt("--virgl") ? resolve(opt("--virgl")) : null;
if (virglDir && !["virgl.mjs", "virgl.wasm"].every((f) => existsSync(join(virglDir, f)))) usage(`--virgl ${virglDir}: no virgl.mjs and virgl.wasm there`);
if (virglDir && opt("--gl-delay")) usage("--virgl and --gl-delay both name the renderer's module");
const timeout = Number(opt("--timeout", "3600")) * 1000;
const browser = opt("--browser", process.env.CHROMIUM || "chromium-headless");
const out = resolve(opt("--out", "") || mkdtempSync("/tmp/kwgl."));
mkdirSync(out, { recursive: true });
// the run's own files: --out, or for a restore a folder in it (the saving run's files stay)
const runDir = gsMode === "restore" ? join(out, has("--expect-restore-error") ? "restore-error" : "restore") : out;
if (gsMode === "save" && ["gsnap.kwsnap", "chromium-profile"].some((f) => existsSync(join(out, f))))
	usage(`--gpu-snapshot save: ${out} has a gsnap.kwsnap or a chromium-profile already: save into a new --out`);
if (gsMode === "restore") {
	for (const f of ["gsnap.kwsnap", "chromium-profile"]) if (!existsSync(join(out, f))) usage(`--gpu-snapshot restore: no ${join(out, f)} (run --gpu-snapshot save with this --out first)`);
	if (existsSync(join(out, "restore"))) usage(`--gpu-snapshot restore: ${join(out, "restore")} exists: this snapshot was restored, and that machine wrote the disk's overlay (save again)`);
	if (existsSync(runDir)) usage(`--gpu-snapshot restore: ${runDir} exists`);
	mkdirSync(runDir);
}
const drm = has("--drm");
const kernelFile = resolve(opt("--kernel", join(build, "bundle/unkernel.wasm")));
const disk = join(build, "gl/debian-gl.img");
const distro = join(build, "distro/debian.erofs");
const stateBin = join(build, "gl/kwgl-state-aarch64");
const primeBin = join(out, "prime");
const windowBin = join(out, "window-image");
const kmsDumbBin = join(out, "kms-dumb");
const intAttribBin = join(out, "int-attrib");
const msaaBin = join(out, "msaa");
const feedbackBin = join(out, "feedback");

const step = (what, cmd, cmdArgs) => {
	console.log(`== ${what}`);
	const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: "inherit" });
	if (r.status !== 0) {
		console.error(`${what} failed`);
		process.exit(2);
	}
};
if (!existsSync(distro)) {
	console.error(`no ${distro} (kernel/build.sh distro debian)`);
	process.exit(2);
}
if (!has("--no-build")) step("pnpm build", "pnpm", ["build"]);
if (!existsSync(join(root, "dist/web.mjs")) || !existsSync(join(root, "dist/virgl.wasm"))) {
	console.error("no dist/web.mjs or dist/virgl.wasm (pnpm build)");
	process.exit(2);
}
step("the prepared disk", process.execPath, [join(here, "debian-disk.mjs"), "--out", disk]);
if (!existsSync(stateBin)) step("kwgl-state for the guest", join(here, "build-guest-state.sh"), [stateBin]);
if (drm && !existsSync(kernelFile)) {
	console.error(`no ${kernelFile} (a bundle with kwvirtio; --kernel)`);
	process.exit(2);
}
if (drm) step("test/gpu/prime.c for the guest", process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s", "-o", primeBin, join(root, "test/gpu/prime.c")]);
if (drm) step("test/gpu/window-image.c for the guest", join(here, "build-guest-state.sh"), [windowBin, join(root, "test/gpu/window-image.c")]);
if (drm) step("test/gpu/int-attrib.c for the guest", join(here, "build-guest-state.sh"), [intAttribBin, join(root, "test/gpu/int-attrib.c")]);
if (drm) step("test/gpu/msaa.c for the guest", join(here, "build-guest-state.sh"), [msaaBin, join(root, "test/gpu/msaa.c")]);
if (drm) step("test/gpu/feedback.c for the guest", join(here, "build-guest-state.sh"), [feedbackBin, join(root, "test/gpu/feedback.c")]);
if (drm) step("test/gpu/kms-hotplug.c for the guest", process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s", "-o", join(out, "kms-hotplug"), join(root, "test/gpu/kms-hotplug.c")]);
if (drm && (has("--fail") || has("--lose"))) step("test/gpu/kms-dumb.c for the guest", process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s", "-o", kmsDumbBin, join(root, "test/gpu/kms-dumb.c")]);

const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm" };
let resolveResult;
const result = new Promise((r) => (resolveResult = r));
const pageLog = join(runDir, "page.log"), consoleLog = join(runDir, "console.log");
writeFileSync(pageLog, "");
writeFileSync(consoleLog, "");

// A file with Range support (one range; HttpBase asks for nothing else).
function sendFile(req, res, file, type) {
	const st = statSync(file);
	const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
	const h = { "content-type": type, "accept-ranges": "bytes", etag, "cache-control": "no-cache" };
	const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
	let start = 0, end = st.size - 1, status = 200;
	if (m && (m[1] || m[2])) {
		if (m[1]) {
			start = Number(m[1]);
			if (m[2]) end = Math.min(Number(m[2]), st.size - 1);
		} else start = Math.max(0, st.size - Number(m[2]));
		if (start >= st.size || start > end) {
			res.writeHead(416, { "content-range": `bytes */${st.size}`, etag });
			res.end();
			return;
		}
		status = 206;
		h["content-range"] = `bytes ${start}-${end}/${st.size}`;
	}
	h["content-length"] = String(end - start + 1);
	res.writeHead(status, h);
	if (req.method === "HEAD") res.end();
	else createReadStream(file, { start, end }).pipe(res);
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url, "http://x");
	const p = decodeURIComponent(url.pathname);
	if (req.method === "POST") {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = Buffer.concat(chunks);
		res.end("ok");
		if (p === "/log") {
			appendFileSync(pageLog, body + "\n");
			console.log(`page: ${body}`);
		} else if (p === "/console") appendFileSync(consoleLog, body);
		else if (p.startsWith("/file/") && /^[\w.-]+$/.test(p.slice(6))) writeFileSync(join(runDir, p.slice(6)), body);
		else if (p === "/result") resolveResult(body.toString());
		return;
	}
	if (p === "/img/debian.erofs") return sendFile(req, res, distro, "application/octet-stream");
	if (p === "/img/debian-gl.img") return sendFile(req, res, disk, "application/octet-stream");
	if (p === "/img/unkernel.wasm" && drm) return sendFile(req, res, kernelFile, "application/wasm");
	if (p === "/files/kwgl-state") return sendFile(req, res, stateBin, "application/octet-stream");
	if (p === "/files/prime" && drm) return sendFile(req, res, primeBin, "application/octet-stream");
	if (p === "/files/window-image" && drm) return sendFile(req, res, windowBin, "application/octet-stream");
	if (p === "/files/int-attrib" && drm) return sendFile(req, res, intAttribBin, "application/octet-stream");
	if (p === "/files/msaa" && drm) return sendFile(req, res, msaaBin, "application/octet-stream");
	if (p === "/files/feedback" && drm) return sendFile(req, res, feedbackBin, "application/octet-stream");
	if (p === "/files/kms-dumb" && drm && existsSync(kmsDumbBin)) return sendFile(req, res, kmsDumbBin, "application/octet-stream");
	if (p === "/files/kms-hotplug" && drm) return sendFile(req, res, join(out, "kms-hotplug"), "application/octet-stream");
	// --gpu-snapshot restore: the saving run's snapshot
	if (p === "/file/gsnap.kwsnap" && gsMode === "restore") return sendFile(req, res, join(out, "gsnap.kwsnap"), "application/octet-stream");
	// --virgl: another renderer module (another build's)
	if ((p === "/alt/virgl.mjs" || p === "/alt/virgl.wasm") && virglDir) return sendFile(req, res, join(virglDir, p.slice(5)), types[p.slice(p.lastIndexOf("."))]);
	// --gl-delay: the renderer's module, late (/slow/virgl.mjs; virgl.wasm next to it on time)
	if (p === "/slow/virgl.mjs" || p === "/slow/virgl.wasm") {
		if (p.endsWith(".mjs")) await new Promise((r) => setTimeout(r, Number(opt("--gl-delay", "0")) * 1000));
		return sendFile(req, res, join(root, "dist", p.slice(6)), types[p.slice(p.lastIndexOf("."))]);
	}
	for (const [prefix, dir] of [["/dist/", join(root, "dist")], ["/test/", here]]) {
		if (!p.startsWith(prefix)) continue;
		const rel = normalize(p.slice(prefix.length));
		if (rel.startsWith("..") || !existsSync(join(dir, rel))) break;
		return sendFile(req, res, join(dir, rel), types[rel.slice(rel.lastIndexOf("."))] || "application/octet-stream");
	}
	res.writeHead(404);
	res.end();
});
await new Promise((r) => {
	server.once("error", (e) => usage(`cannot listen on 127.0.0.1:${port}: ${e.message}`));
	server.listen(port, "127.0.0.1", r);
});
const query = new URLSearchParams();
if (has("--worker")) query.set("worker", "1");
for (const k of ["size", "resize", "scenes", "skip", "cmd", "glfail"]) if (opt(`--${k}`)) query.set(k, opt(`--${k}`));
if (has("--eager")) query.set("eager", "1");
if (has("--snapshot")) query.set("snap", "1");
if (has("--gpu-snapshot")) query.set("gsnap", gsMode === "page" ? "1" : gsMode);
if (virglDir) query.set("glmodule", "/alt/virgl.mjs");
if (has("--lose")) query.set("lose", "1");
if (opt("--gl-delay")) query.set("glmodule", "/slow/virgl.mjs");
if (has("--fail")) {
	query.set("fail", "1");
	if (!opt("--skip")) query.set("skip", "a,b,c,d,e,g,h,t");
}
const url = `http://127.0.0.1:${server.address().port}/test/${drm ? "drm" : "unkernel"}.html?${query}`;
console.log(`== ${url}\n   output in ${runDir}`);
if (virglDir) console.log(`   the renderer from ${virglDir}: virgl.wasm sha256 ${createHash("sha256").update(readFileSync(join(virglDir, "virgl.wasm"))).digest("hex").slice(0, 12)}`);

const t0 = Date.now();
// The WebGL2 here: ANGLE on SwiftShader; --gl-flags replaces these (e.g. "--use-angle=vulkan" or "" on a host with a GPU).
const glFlags = opt("--gl-flags", "--use-angle=swiftshader --enable-unsafe-swiftshader").split(" ").filter(Boolean);
const chrome = spawn(browser, [
	"--no-sandbox", "--headless", ...glFlags,
	"--no-first-run", "--disable-gpu-sandbox", `--user-data-dir=${join(out, "chromium-profile")}`,
	url,
], { stdio: ["ignore", "ignore", "pipe"] });
let chromeErr = "";
chrome.stderr.on("data", (d) => (chromeErr += d));
chrome.on("error", (e) => {
	console.error(`cannot run ${browser}: ${e.message}`);
	process.exit(2);
});
const exited = new Promise((r) => chrome.on("exit", () => r(null)));
const body = await Promise.race([result, exited, new Promise((r) => setTimeout(() => r(null), timeout))]);
if (has("--keep-profile")) {
	// a clean exit writes the profile (IndexedDB: the disk's overlay) out for the next run
	const t = Date.now();
	chrome.kill("SIGTERM");
	const closed = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 10_000))]);
	console.log(`   Chrome ${closed ? `exited ${Date.now() - t} ms after SIGTERM` : "did not exit within 10 s of SIGTERM (SIGKILL)"}; profile kept in ${join(out, "chromium-profile")}`);
}
chrome.kill("SIGKILL");
server.close();
writeFileSync(join(runDir, "chromium.log"), chromeErr);
await exited;
if (!has("--keep-profile")) rmSync(join(out, "chromium-profile"), { recursive: true, force: true });
if (body === null) {
	console.error(`no result from the page within ${timeout / 1000} s (or the browser exited); see ${runDir}`);
	process.exit(2);
}
writeFileSync(join(runDir, "result.json"), body);
const res = JSON.parse(body);
if (res.error) {
	console.log(`FAIL the page: ${res.error}`);
	process.exit(1);
}
for (const [name, s] of Object.entries(res.steps)) writeFileSync(join(runDir, `${name}.txt`), s.stdout + (s.stderr ? `\n--- stderr\n${s.stderr}` : ""));

let fails = 0;
const report = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}  ${detail}`);
	if (!ok) fails++;
};
if (drm) {
	judgeDrm(res);
	console.log(`stats: ${JSON.stringify(res.gl)}; display ${JSON.stringify(res.display)}; ${((Date.now() - t0) / 1000).toFixed(0)} s in the browser; output in ${runDir}`);
	process.exit(fails ? 1 : 0);
}
console.log(`renderer: ${res.renderer} (gl ready ${res.readyS} s after the page started; ${res.worker ? "worker" : "inline"} mode)`);

const e = res.steps.eglinfo;
if (e) {
	const es = /OpenGL ES profile renderer: (.*)/.exec(e.stdout)?.[1] ?? "?";
	const ver = /OpenGL ES profile version: (.*)/.exec(e.stdout)?.[1] ?? "?";
	report("eglinfo", e.exitCode === 0 && /^virgl \(/.test(es), `GLES renderer "${es}", version "${ver}" (${(e.ms / 1000).toFixed(1)} s)`);
}

function lines(s) {
	return s.stdout.split("\n").filter((l) => /^[a-z.0-9]+ \d+ [0-9a-f]{16}$/.test(l) || /samples-passed/.test(l)).sort();
}
if (res.steps.state) {
	const alone = lines(res.steps["state-alone"]), mixed = lines(res.steps.state);
	const sums = alone.filter((l) => / [0-9a-f]{16}$/.test(l));
	const per = new Map();
	for (const l of sums) {
		const [v, , sum] = l.split(" ");
		if (!per.has(v)) per.set(v, new Set());
		per.get(v).add(sum);
	}
	const flat = [...per].filter(([, s]) => s.size < 2).map(([v]) => v);
	const bad = mixed.filter((l, i) => l !== alone[i]).length + Math.max(0, alone.length - mixed.length);
	const samples = mixed.some((l) => /samples-passed=[^0]/.test(l));
	let detail = `${bad} of ${sums.length} frames differ from the clients alone`;
	let ok = sums.length === 60 && !flat.length && bad === 0 && alone.length === mixed.length && !samples && res.steps.state.exitCode === 0;
	if (flat.length) detail += `; frames that do not change: ${flat.join(" ")}`;
	const refFile = opt("--state-ref");
	if (refFile) {
		const ref = readFileSync(refFile, "utf8").split("\n").filter((l) => / [0-9a-f]{16}$/.test(l)).sort();
		const diff = ref.filter((l, i) => l !== sums[i]).length;
		detail += `; ${diff} of ${ref.length} differ from the host's (${refFile})`;
		ok &&= diff === 0 && ref.length === sums.length;
	}
	const llvm = lines(res.steps["state-llvmpipe"]).filter((l) => / [0-9a-f]{16}$/.test(l));
	const llvmDiff = llvm.filter((l, i) => l !== sums[i]).length;
	detail += `; llvmpipe in the guest: ${llvmDiff} of ${llvm.length} differ (rounding; not judged); ${(res.steps.state.ms / 1000).toFixed(1)} s virgl, ${(res.steps["state-llvmpipe"].ms / 1000).toFixed(1)} s llvmpipe`;
	report("state", ok, detail);
}

/** The --drm steps (drm-page.js). */
function judgeDrm(res) {
	// a restore that rejected: no machine, only the restore to judge
	if (gsMode === "restore" && !res.gpuSnapshot?.restored) return judgeGpuSnapshot(res.gpuSnapshot);
	console.log(`renderer: ${res.renderer ?? `none (gl.ready rejected: ${res.readyError})`} (booted ${res.bootS} s, gl ready ${res.readyS} s after the page started; option ${JSON.stringify(res.glOption)})`);
	const st = res.status, first = res.fetches?.[0];
	console.log(`renderer status: at boot ${res.statusAtBoot?.state}, at gl.ready ${res.statusAtReady?.state}, at the end ${st?.state}` +
		`${st?.startedAt != null ? `; load started ${(st.startedAt / 1000).toFixed(2)} s after the page started, took ${(st.loadMs / 1000).toFixed(2)} s` : ""}` +
		`${st?.error ? `; error: ${st.error}` : ""}; virgl fetches: at boot ${res.fetchesAtBoot?.length ?? "?"}, at gl.ready ${res.fetchesAtReady?.length ?? "?"}, in all ${JSON.stringify(res.fetches)}`);
	const load = res.statusAtLoad ?? st;
	if (res.glOption === true && !has("--fail"))
		report("lazy", res.statusAtBoot?.state === "idle" && res.statusAtReady?.state === "idle" && !res.fetchesAtReady?.length && (!first || first.startMs >= load.startedAt),
			`no renderer fetch before the guest's first GL use (first fetch ${first ? `${first.startS} s, the load started ${(load.startedAt / 1000).toFixed(2)} s` : "never"})`);
	// a GPU snapshot session loads the renderer before the boot, as eager does
	if (res.glOption?.eager || res.glOption?.snapshots) report(res.glOption.eager ? "eager" : "eager (a GPU snapshot session, by design)", res.statusAtReady?.state === "ready" && !!res.fetchesAtBoot?.length, `renderer ready at gl.ready, ${(st.loadMs / 1000).toFixed(2)} s to load, fetched at ${res.fetches?.map((f) => `${f.file} ${f.startS} s`).join(", ")}`);
	if (res.steps["fail-kms-dumb"]) {
		const kd = res.steps["fail-kms-dumb"];
		report("fail: kms-dumb (2D KMS)", kd.exitCode === 0 && /kms-dumb: ready \d+x\d+/.test(kd.stdout), kd.stdout.trim().split("\n").slice(-3).join("; "));
		for (const n of ["fail-eglinfo-gbm", "fail-eglinfo-surfaceless"]) {
			const e = res.steps[n];
			const r = /OpenGL ES profile renderer: (.*)/.exec(e.stdout)?.[1] ?? "?";
			report(n.replace("fail-", "fail: "), !/^virgl/.test(r), `exit ${e.exitCode}, GLES renderer "${r}"`);
			console.log(`--- ${n}:\n${e.stdout.trim()}`);
		}
		console.log(`--- fail-kmscube (exit ${res.steps["fail-kmscube"].exitCode}):\n${res.steps["fail-kmscube"].stdout.trim()}`);
		console.log(`--- fail-dmesg:\n${res.steps["fail-dmesg"].stdout.trim()}`);
		console.log(`3D on the device: ${res.hasGpu3d}`);
	}
	if (res.steps.cmd) console.log(`--cmd (exit ${res.steps.cmd.exitCode}):\n${res.steps.cmd.stdout}${res.steps.cmd.stderr}`);
	const dd = res.steps.drmdevice;
	if (dd) report("drmdevice", dd.exitCode === 0 && /renderD128/.test(dd.stdout) && /platform/i.test(dd.stdout),
		dd.stdout.split("\n").filter((l) => /bustype|platform|fullname|compatible|available_nodes|nodes\[|\/dev\/dri/i.test(l)).map((l) => l.trim()).slice(0, 12).join("; ") || dd.stdout.slice(0, 300));
	for (const p of ["gbm", "surfaceless"]) {
		const e = res.steps[`eglinfo-${p}`];
		if (!e) continue;
		const r = /OpenGL ES profile renderer: (.*)/.exec(e.stdout)?.[1] ?? "?";
		const v = /OpenGL ES profile version: (.*)/.exec(e.stdout)?.[1] ?? "?";
		// a GPU snapshot session's capset profile names the renderer WebGL2 and must give the guest OpenGL ES 3.0
		const want = has("--gpu-snapshot") ? r === "virgl (WebGL2)" && /^OpenGL ES 3\.0/.test(v) : /^virgl \(/.test(r);
		report(`eglinfo -p ${p}`, e.exitCode === 0 && want, `GLES renderer "${r}", version "${v}" (${(e.ms / 1000).toFixed(1)} s)`);
	}
	const k = res.steps.kmscube;
	if (k) {
		const frames = res.frames ?? [];
		const fpsLine = /Rendered.*|[\d.]+ fps.*/i.exec(k.stdout)?.[0] ?? "";
		const good = frames.filter((f) => f.drew && f.differFromReadback === 0 && f.colours > 16);
		const moving = new Set(frames.map((f) => f.checksum)).size === frames.length;
		report("kmscube", k.exitCode === 0 && frames.length >= 2 && good.length === frames.length && moving,
			`${frames.map((f) => `frame ${f.seq} ${f.size}: canvas checksum ${f.checksum} (${f.colours} colours, centre ${f.center}, corner ${f.corner}), ${f.differFromReadback} pixels differ from the readback`).join("; ") || "no frames on the canvas"}; ` +
			`${fpsLine || k.stdout.trim().split("\n").slice(-2).join(" | ")}; host: ${JSON.stringify(res.kmsStats)} (${(k.ms / 1000).toFixed(1)} s)`);
	}
	for (const suffix of ["", "-offscreen"]) {
		const gd = res.steps[`glmark2-drm${suffix}`], gv = res.steps[`glmark2-vtest${suffix}`];
		if (!gd && !gv) continue;
		const d = fps(gd), v = fps(gv);
		const f = (x) => (x ? `${(1000 / x.ms).toFixed(1)} FPS (${x.ms} ms)` : "?");
		const rows = d.map((x, i) => `${x.scene} ${x.opts}: DRM ${f(x)}, vtest ${f(v[i])}`);
		const renderers = [gd, gv].map((s) => /GL_RENDERER:\s*(.*)/.exec(s?.stdout ?? "")?.[1]?.trim() ?? "?");
		report(`glmark2${suffix ? " off screen" : " on screen"}`, d.length > 0 && d.length === v.length && d.every((x) => x.fps > 0) && renderers.every((r) => /^virgl/.test(r)),
			`${rows.join("; ") || "no FPS lines"} (renderers: ${renderers.join(" | ")})`);
	}
	const pr = res.steps.prime;
	if (pr) {
		const p = res.prime;
		// 40 * 4 red, 8 * 4 green, 0xc0 blue (prime.c's pattern)
		const ok = pr.exitCode === 0 && p?.texture && p.width === 64 && p.height === 64 && p.pixel?.join() === "160,32,192";
		report("prime", ok, `${pr.stdout.trim().split("\n").join("; ")}; host: ${JSON.stringify(p)}`);
	}
	const sn = res.snapshot;
	if (sn) {
		// The idle context made again: by the device on its first use, or in a
		// GPU snapshot session by the restore (in the device records, idle: no
		// resource, never submitted; the restored renderer restored a blob)
		const remade = res.glOption?.snapshots
			? !sn.adopted && !!sn.session?.restored && !!sn.session.contexts?.some((c) => !c.submitted && !c.attached)
			: !!sn.adopted;
		// prime.c's pattern at (40, 8): 160 red, 32 green, 0xc0 blue, opaque
		const ok = !sn.error && sn.attempts.at(-1) === "taken" && sn.pixel?.join() === "160,32,192,255" && sn.gpu?.errors === 0 && remade;
		report("snapshot with an idle 3D context", ok, `${sn.error ?? ""} attempts ${JSON.stringify(sn.attempts)}; restored in ${sn.restoreMs} ms; ` +
			`${res.glOption?.snapshots ? `session: ${JSON.stringify(sn.session)}` : JSON.stringify(sn.adopted)}; image ${sn.size} pixel (40, 8) ${JSON.stringify(sn.pixel)}; renderer after the restore ${JSON.stringify(sn.gpu)}; ` +
			`prime: ${(sn.before ?? "").trim().split("\n").join(" | ")} || ${(sn.after ?? "").trim().split("\n").join(" | ")}`);
	}
	if (has("--gpu-snapshot")) judgeGpuSnapshot(res.gpuSnapshot);
	if (res.resize) {
		const r = res.resize, hp = r.hotplug?.stdout ?? "";
		const m = /hotplug 1: preferred (\d+)x(\d+)/.exec(hp);
		report("resize: hotplug", !!m && `${m[1]}x${m[2]}` === r.size && r.hotplug?.end?.code === 0, hp.trim().split("\n").join("; "));
		const k = r.kmscube ?? {};
		report("resize: kmscube", k.scanout === r.size && k.mode === r.size && k.canvas === r.size, `${JSON.stringify(k)}, want ${r.size}`);
		const g = res.steps["resize-glmark2"];
		report("resize: glmark2-es2-drm", g?.exitCode === 0 && new RegExp(`Surface Size:\\s+${r.size}`).test(g.stdout), (g?.stdout ?? "").trim().split("\n").join("; "));
		console.log(`--- resize-modetest:\n${res.steps["resize-modetest"]?.stdout.trim()}`);
	}
	if (res.lose) {
		const runs = [1, 2].map((i) => res.steps[`lose-run${i}`]);
		for (const [i, r] of runs.entries()) console.log(`--- lose-run${i + 1} (exit ${r?.exitCode}, ${((r?.ms ?? 0) / 1000).toFixed(1)} s):\n${r?.stdout.trim()}`);
		const errs = (s) => Number(/kernel errors (\d+)/.exec(s ?? "")?.[1] ?? -1);
		report("second run", errs(runs[0]?.stdout) === 0 && errs(runs[1]?.stdout) === 0 && /Score/.test(runs[1]?.stdout ?? ""), `kernel errors after run 1: ${errs(runs[0]?.stdout)}, after run 2: ${errs(runs[1]?.stdout)}`);
		// a program running at a loss ends (whatever its exit) instead of hanging
		const ended = (r) => !!r && r.ms < 120_000;
		const secs = (r) => (r ? `${(r.ms / 1000).toFixed(1)} s, exit ${r.exitCode ?? r.signal}: ${r.tail}` : "?");
		// a program started after it renders: its frame on the page's canvas, as read back, not flat, no failed command
		const kmsOk = (k) => !!k?.frame && k.frame.colours > 16 && k.frame.differFromReadback === 0 && errs(k.tail) === 0 && k.after?.contextLost === false;
		const kmsSay = (k) => `new kmscube: ${k?.frame ? `seq ${k.frame.seq} ${k.frame.size} ${k.frame.colours} colours, ${k.frame.differFromReadback} pixels differ from the readback` : "no frame"}, ` +
			`${k?.presents} presents, ${k?.rendererErrors} renderer errors, ${k?.tail}`;
		const [p1, p2, p3, p4] = res.lose.phases ?? [];
		report("loss 1 (restored), running glmark2-es2-drm", p1?.lost && p1.whileLost?.contextLost && p1.whileLost.state === "lost" && ended(p1.running) && kmsOk(p1.kms),
			`while lost ${JSON.stringify(p1?.whileLost)}; after the restore ${JSON.stringify(p1?.restored)}; the run at the loss: ${secs(p1?.running)}; ${kmsSay(p1?.kms)}`);
		report("loss 1: dumb-buffer KMS and a vtest client after it", !!p1?.dumb?.pic && p1.dumb.exitCode === 0 && /virgl/.test(p1?.vtest?.tail ?? ""),
			`kms-dumb: ${JSON.stringify(p1?.dumb?.pic)} (${p1?.dumb?.tail}); vtest: ${p1?.vtest?.tail}`);
		report("loss 2 (restored), running kmscube and a vtest glmark2-es2", p2?.lost && p2.vtestClients > 0 && ended(p2.vtestRunning) && ended(p2.kmsRunning) && kmsOk(p2.kms),
			`${p2?.vtestClients} vtest clients at the loss; vtest glmark2: ${secs(p2?.vtestRunning)}; kmscube: ${secs(p2?.kmsRunning)}; ${kmsSay(p2?.kms)}`);
		report("loss 3 (not restored)", p3?.lost && ended(p3.running) && kmsOk(p3.kms), `the run at the loss: ${secs(p3?.running)}; ${kmsSay(p3?.kms)}`);
		report("loss 4 (no new WebGL2 context for a while)", p4?.lost && ended(p4.kmsRunning) && ended(p4.refused) && p4.whileRefused?.contextLost === true && /no new renderer|no WebGL2/.test(p4.whileRefused?.lastError ?? "") && kmsOk(p4.kms),
			`kmscube at the loss: ${secs(p4?.kmsRunning)}; glmark2 without WebGL2: ${secs(p4?.refused)}, ${JSON.stringify(p4?.whileRefused)}; then ${kmsSay(p4?.kms)}`);
		console.log(`   renderer before ${JSON.stringify(res.lose.before)}; after ${JSON.stringify(res.lose.after)}`);
	}
	const ia = res.steps["int-attrib"];
	if (ia) report("integer attributes", ia.exitCode === 0 && /^ok int$/m.test(ia.stdout) && /^ok uint$/m.test(ia.stdout) && /^kernel errors 0$/m.test(ia.stdout),
		ia.stdout.trim().split("\n").join("; ") + (ia.stderr.trim() ? ` (stderr: ${ia.stderr.trim()})` : ""));
	const ms = res.steps.msaa;
	if (ms) report("multisampling", ms.exitCode === 0 && /^ok samples/m.test(ms.stdout) && /^ok draw/m.test(ms.stdout) && /^kernel errors 0$/m.test(ms.stdout),
		ms.stdout.trim().split("\n").join("; ") + (ms.stderr.trim() ? ` (stderr: ${ms.stderr.trim()})` : ""));
	const fb = res.steps.feedback;
	if (fb) report("texture units", fb.exitCode === 0 && ["into-b-a-bound", "into-a-a-bound", "sampled-a", "into-b-unbound", "types", "sampled-types"].every((n) => new RegExp(`^ok ${n}:`, "m").test(fb.stdout)) && /^kernel errors 0$/m.test(fb.stdout),
		fb.stdout.trim().split("\n").join("; ") + (fb.stderr.trim() ? ` (stderr: ${fb.stderr.trim()})` : ""));
	// A WebGL error drops one call and the guest's context goes on (gl.md, Patches, 19): none is expected.
	// A lost context may raise one (CONTEXT_LOST_WEBGL), so not after --lose.
	const glErrors = res.gl?.gpu?.glErrors;
	if (glErrors !== undefined && !res.lose) report("WebGL errors", glErrors === 0, `${glErrors} calls dropped by WebGL (the [gl] virgl: GL error lines of the log)`);
	const wi = res.windowImages;
	if (wi) {
		const named = Object.entries(wi.bufs).map(([n, b]) => `${n} res ${b.res}${b.texture ? ` (virgl format ${b.texture.format}, yTop ${b.texture.yTop}, alpha ${b.texture.alpha})` : ""}`);
		const checks = wi.checks ?? [];
		const bad = checks.filter((c) => c.bad !== 0);
		const sc = wi.scanout ?? [];
		const scBad = sc.filter((f) => f.differFromReadback !== 0 || f.overWhiteDifferFromReadback !== 0 || f.translucent !== 0 || f.colours <= 16);
		const ok = !wi.error && wi.bufs.argb && wi.bufs.xrgb && checks.length >= 8 && !bad.length && wi.nulls?.unknown && wi.nulls?.empty &&
			(skipped("b2") || (sc.length >= 2 && !scBad.length && !wi.scanoutImages?.bad));
		report("window images", ok, `${wi.error ?? ""}${named.join(", ")}; ${checks.length} images, ${bad.length} wrong` +
			`${bad.length ? ` (${bad.map((c) => `${c.name}: ${c.size}, ${c.bad} pixels off, over black ${JSON.stringify(c.overBlack)}, over white ${JSON.stringify(c.overWhite)}`).join("; ")})` : ""}; ` +
			`nulls ${JSON.stringify(wi.nulls)}; scanout frames while taking images: ${sc.map((f) => `seq ${f.seq} ${f.size} ${f.colours} colours, ${f.differFromReadback} / ${f.overWhiteDifferFromReadback} pixels differ from the readback (plain / over white), ${f.translucent} translucent`).join("; ") || "none"}; ` +
			`images then ${JSON.stringify(wi.scanoutImages)}`);
		for (const c of checks) console.log(`   ${c.name}: ${c.size}, ${c.bad} off; over black ${JSON.stringify(c.overBlack)}, over white ${JSON.stringify(c.overWhite)}`);
		console.log(`   per image (image() + drawImage() + close(); total waits for the GPU): ${JSON.stringify(wi.timing)}`);
	}
	if (res.steps.state) {
		const alone = lines(res.steps["state-alone"]), mixed = lines(res.steps.state), vt = lines(res.steps["state-vtest"]);
		const sums = alone.filter((l) => / [0-9a-f]{16}$/.test(l));
		const bad = mixed.filter((l, i) => l !== alone[i]).length + Math.max(0, alone.length - mixed.length);
		const vbad = vt.filter((l, i) => l !== mixed[i]).length + Math.max(0, mixed.length - vt.length);
		const samples = mixed.some((l) => /samples-passed=[^0]/.test(l));
		report("state", sums.length === 60 && bad === 0 && alone.length === mixed.length && !samples && res.steps.state.exitCode === 0,
			`${bad} of ${sums.length} frames differ from the clients alone; ${vbad} differ from the same clients on the vtest path; ` +
			`${(res.steps.state.ms / 1000).toFixed(1)} s DRM, ${(res.steps["state-vtest"].ms / 1000).toFixed(1)} s vtest`);
	}
}

/** Step S (--gpu-snapshot): kwgl-state and kmscube across a snapshot and its restore. */
function judgeGpuSnapshot(gs) {
	if (!gs) return report("gpu snapshot", false, "no result.gpuSnapshot: the page did not run step S");
	// virgl_hw.h's depth and stencil formats: with multisample resources, all that a save may clear
	const DEPTH_STENCIL = new Set([16, 17, 18, 19, 20, 21, 22, 23, 126, 136, 137, 138, 328, 329]);
	const record = (x, s) => {
		const r = x.resources;
		return `blob ${x.blobBytes ?? "?"} bytes, ${s?.save?.saved ?? "?"} resources saved and ${s?.save?.cleared ?? "?"} cleared ` +
			`(${(r?.cleared ?? []).map((c) => `${c.handle}: format ${c.format}, ${c.samples} samples, ${c.width}x${c.height}`).join("; ") || "none"}), ` +
			`${s?.save?.contentBytes ?? "?"} content bytes, ${s?.save?.journalBytes ?? "?"} journal bytes; save ${fix(s?.save?.saveMs)} ms in the renderer, ` +
			`vm.snapshot() ${fix(x.snapshotMs)} ms (the snapshot point's bound: 5000 ms)${gsMode === "save" ? "" : `; restore ${fix(s?.restore?.restoreMs)} ms in the renderer`}`;
	};
	const fix = (n) => (typeof n === "number" ? n.toFixed(0) : "?");
	const clearedOk = (x, s) => !!s?.save && !!x.resources && x.resources.cleared.length === s.save.cleared &&
		x.resources.cleared.every((c) => c.samples > 1 || DEPTH_STENCIL.has(c.format));

	const st = gs.state ?? {}, ss = gs.stats?.state;
	if (gsMode === "save") return judgeGpuSaved(st, ss, record, clearedOk, fix);
	if (gsMode === "restore") return judgeGpuRestored(gs, fix);
	{
		const ref = st.ref ? lines(st.ref) : [], after = st.after ? lines(st.after) : [];
		const sums = ref.filter((l) => / [0-9a-f]{16}$/.test(l));
		const diff = after.filter((l, i) => l !== ref[i]).length + Math.max(0, ref.length - after.length);
		const samples = [...ref, ...after].some((l) => /samples-passed=[^0]/.test(l));
		const ok = !st.error && st.ref?.exitCode === 0 && sums.length === 450 && !samples && st.paused === 7 &&
			st.attempts?.length === 1 && st.attempts[0] === "taken" && !!st.restored && st.after?.exitCode === 0 &&
			after.length === ref.length && diff === 0 && st.responses === 0 && clearedOk(st, ss);
		report("S1 kwgl-state across a snapshot", ok, `${st.error ? `${st.error}; ` : ""}reference exit ${st.ref?.exitCode} with ${sums.length} checksums (${fix(st.ref?.ms)} ms); ` +
			`${st.paused} of 7 clients paused after turn 30; attempts ${JSON.stringify(st.attempts)}; restored ${!!st.restored} (createKernel ${fix(st.createMs)} ms); ` +
			`after the restore exit ${st.after?.exitCode}, ${diff} of ${after.length} lines differ from the reference; ${st.responses} 'response 0x12' lines; ` +
			`${record(st, ss)}${st.after?.stderr?.trim() ? `; stderr: ${st.after.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`);
	}
	const k = gs.kmscube ?? {}, ks = gs.stats?.kmscube;
	{
		const fr = k.frames ?? [];
		const ok = !k.error && k.before >= 30 && !!k.attempts?.length && k.attempts.length <= 3 && k.attempts.at(-1) === "taken" && !!k.restored &&
			k.newFrames >= 30 && k.newFramesMs <= 10_000 && fr.length === 3 && fr.every((f) => f.drew && f.seq >= 2 && f.differFromReadback === 0 && f.colours > 16) &&
			k.responses === 0 && clearedOk(k, ks);
		report("S2 kmscube across a snapshot", ok, `${k.error ? `${k.error}; ` : ""}${k.before} frames on the canvas before; attempts ${JSON.stringify(k.attempts)}; ` +
			`restored ${!!k.restored} (createKernel ${fix(k.createMs)} ms, first new frame ${fix(k.restoreMs)} ms after the createKernel call); ` +
			`${k.newFrames} new frames on the canvas, the 30th ${fix(k.newFramesMs)} ms after createKernel resolved; ` +
			`${fr.map((f) => `frame ${f.seq} ${f.size}: checksum ${f.checksum} (${f.colours} colours), ${f.differFromReadback} pixels differ from the readback`).join("; ") || "no frames sampled"}; ` +
			`${k.responses} 'response 0x12' lines; ${record(k, ks)}; kmscube: ${(k.log ?? "").trim().split("\n").slice(-2).join(" | ")}`);
	}
}

/** --gpu-snapshot save: S1 up to its snapshot, the snapshot in --out for the restoring run. */
function judgeGpuSaved(st, ss, record, clearedOk, fix) {
	const ref = st.ref ? lines(st.ref) : [], sums = ref.filter((l) => / [0-9a-f]{16}$/.test(l));
	const file = join(out, "gsnap.kwsnap"), size = existsSync(file) ? statSync(file).size : 0;
	const ok = !st.error && st.ref?.exitCode === 0 && sums.length === 450 && !ref.some((l) => /samples-passed=[^0]/.test(l)) && st.paused === 7 &&
		st.attempts?.length === 1 && st.attempts[0] === "taken" && clearedOk(st, ss) && !!st.blob && !!st.posted && st.encodedBytes > 0 && size === st.encodedBytes;
	report("S1 kwgl-state saved at the pause", ok, `${st.error ? `${st.error}; ` : ""}reference exit ${st.ref?.exitCode} with ${sums.length} checksums (${fix(st.ref?.ms)} ms); ` +
		`${st.paused} of 7 clients paused after turn 30; attempts ${JSON.stringify(st.attempts)}; the snapshot ${st.encodedBytes ?? "?"} bytes (encoded in ${fix(st.encodeMs)} ms), ` +
		`${size} bytes in ${file}; the GPU blob of build ${st.blob?.build ?? "?"} on "${st.blob?.renderer ?? "?"}"; ${record(st, ss)}`);
}

/**
 * --gpu-snapshot restore: the saving run's machine restored here, S1's
 * clients let go, a new kmscube; or, with --expect-restore-error, the
 * restore refused for the blob's build.
 */
function judgeGpuRestored(gs, fix) {
	const savedFile = join(out, "result.json");
	const saved = existsSync(savedFile) ? JSON.parse(readFileSync(savedFile, "utf8")).gpuSnapshot : null;
	const sv = saved?.state ?? {}, svs = saved?.stats?.state;
	const rec = `saved on "${gs.blob?.renderer ?? "?"}" by build ${gs.blob?.build ?? "?"} (` +
		`${saved ? `vm.snapshot() ${fix(sv.snapshotMs)} ms of the snapshot point's 5000 ms bound, save ${fix(svs?.save?.saveMs)} ms in the renderer, ` +
			`${svs?.save?.saved ?? "?"} resources saved and ${svs?.save?.cleared ?? "?"} cleared` : `no saving run's result in ${savedFile}`}); ` +
		`the snapshot file ${gs.file?.bytes ?? "?"} bytes, fetched and decoded in ${fix(gs.file?.ms)} ms; blob ${gs.blobBytes ?? "?"} bytes, ` +
		`${gs.resources?.content ?? "?"} resources with content and ${gs.resources?.cleared.length ?? "?"} cleared; createKernel ${fix(gs.createMs)} ms` +
		`${gs.restored ? `, restore ${fix(gs.stats?.restore?.restoreMs)} ms in the renderer` : ""}; the page's renderer module ${(gs.modules ?? []).join(", ") || "?"}`;
	if (has("--expect-restore-error")) {
		// the reason names the blob's build (KWGPU1 header) and the module's, which differ
		const e = gs.restoreError;
		const m = /the blob is of build ([0-9a-f]{16}), this module is ([0-9a-f]{16})/.exec(e?.reason ?? "");
		const ok = !gs.restored && e?.name === "GpuRestoreError" && !!m && m[1] === gs.blob?.build && m[2] !== m[1];
		return report("restore refused, as --expect-restore-error expects", ok, `${e ? `${e.name}: ${e.message}` : "the restore resolved: a GpuRestoreError was expected"}; ${rec}`);
	}
	if (!gs.restored) return report("restore of the saved snapshot", false, `${gs.restoreError ? `${gs.restoreError.name}: ${gs.restoreError.message}` : "no restore"}; ${rec}`);
	const st = gs.state ?? {};
	// Turns 0-29 were drawn before the pause (KWGL_PAUSE=30) by the saving renderer and come back in the guest's
	// memory: they must equal the saving run's reference. Turns 30-59, drawn after the restore, must equal this
	// renderer's own run of the same command (run alone after them: the same rasterizer, as page mode's S1 judges).
	// Against the saving run's reference they are reported, not judged: another rasterizer rounds differently.
	const turns = (ls, late) => ls.filter((l) => (Number(l.split(" ")[1]) >= 30) === late);
	const differ = (a, b) => {
		const per = {};
		for (const [i, l] of a.entries()) if (l !== b[i]) per[l.split(" ")[0]] = (per[l.split(" ")[0]] ?? 0) + 1;
		const n = Object.values(per).reduce((x, y) => x + y, 0) + Math.max(0, b.length - a.length);
		return { n, text: `${n} of ${b.length} differ${n ? ` (${Object.entries(per).map(([v, k]) => `${v} ${k}`).join(", ")})` : ""}` };
	};
	const ref = sv.ref ? lines(sv.ref) : [], own = st.ref ? lines(st.ref) : [], after = st.after ? lines(st.after) : [];
	const early = differ(turns(after, false), turns(ref, false)), late = differ(turns(after, true), turns(own, true)), across = differ(turns(after, true), turns(ref, true));
	const ownSums = own.filter((l) => / [0-9a-f]{16}$/.test(l)).length;
	const samples = [...after, ...own].some((l) => /samples-passed=[^0]/.test(l));
	const ok = st.after?.exitCode === 0 && st.ref?.exitCode === 0 && ownSums === 450 && after.length === own.length &&
		early.n === 0 && late.n === 0 && !samples && st.responses === 0;
	report("S1 kwgl-state after the restore", ok,
		`restored (createKernel ${fix(gs.createMs)} ms); after /tmp/go exit ${st.after?.exitCode} with ${after.length} lines; ` +
		`turns 0-29 (before the pause, from the guest's memory): ${early.text} from the saving run's reference; ` +
		`turns 30-59 (after the restore): ${late.text} from this renderer's own run (exit ${st.ref?.exitCode}, ${ownSums} checksums in ${own.length} lines), ` +
		`${across.text} from the saving run's reference (reported, not judged); ${samples ? "a samples-passed line not 0; " : ""}` +
		`${st.responses} 'response 0x12' lines from S1's start to the end of that run; ${rec}${st.after?.stderr?.trim() ? `; stderr: ${st.after.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`);
	const k = gs.kmscube ?? {}, fr = k.frames ?? [];
	const kmsOk = k.newFrames >= 30 && fr.length === 3 && fr.every((f) => f.drew && f.seq > k.seqAtStart && f.differFromReadback === 0 && f.colours > 16) && k.responses === 0;
	report("S2 a new kmscube in the restored machine", kmsOk, `${k.newFrames} frames on the canvas (the first ${fix(k.firstMs)} ms, the 30th ${fix(k.newFramesMs)} ms after its start; seq at its start ${k.seqAtStart}); ` +
		`${fr.map((f) => `frame ${f.seq} ${f.size}: checksum ${f.checksum} (${f.colours} colours), ${f.differFromReadback} pixels differ from the readback`).join("; ") || "no frames sampled"}; ` +
		`${k.responses} 'response 0x12' lines; kmscube: ${(k.log ?? "").trim().split("\n").slice(-2).join(" | ")}`);
}

function skipped(step) {
	return (opt("--skip") ?? "").split(",").includes(step);
}

function fps(s) {
	return [...(s?.stdout ?? "").matchAll(/^\[(\S+)\] (.*?): FPS: (\d+) FrameTime: ([\d.]+) ms/gm)].map((m) => ({ scene: m[1], opts: m[2], fps: Number(m[3]), ms: Number(m[4]) }));
}
const gv = res.steps["glmark2-virgl"], gl = res.steps["glmark2-llvmpipe"];
if (gv || gl) {
	const v = fps(gv), l = fps(gl);
	const ok = v.length > 0 && v.length === l.length && v.every((x) => x.fps > 0) && l.every((x) => x.fps > 0) && /virgl/.test(gv.stdout) && /llvmpipe/.test(gl.stdout);
	// glmark2 rounds FPS to an integer; its mean frame time is exact
	const f = (x) => (x ? `${(1000 / x.ms).toFixed(x.ms > 100 ? 2 : 1)} FPS (${x.ms} ms)` : "?");
	const rows = v.map((x, i) => `${x.scene} ${x.opts}: virgl ${f(x)}, llvmpipe ${f(l[i])}`);
	const renderers = [gv, gl].map((s) => /GL_RENDERER:\s*(.*)/.exec(s?.stdout ?? "")?.[1]?.trim() ?? "?");
	report("glmark2", ok, `${res.size}, ${rows.join("; ") || "no FPS lines"} (renderers: ${renderers.join(" | ")})`);
}
console.log(`stats: ${JSON.stringify(res.gl)}; ${((Date.now() - t0) / 1000).toFixed(0)} s in the browser; output in ${out}`);
process.exit(fails ? 1 : 0);
