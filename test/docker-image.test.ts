// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { prepareDockerImage } from "../js/node/docker-image.ts";
import { readMetadata, readTar, wholeFile } from "../js/node/image-tar.ts";

const temp = mkdtempSync(join(tmpdir(), "unkernel-image-test-"));
const mkfs = join(temp, "mkfs.erofs");
const oldCache = process.env.UNKERNEL_IMAGE_CACHE_DIR, oldMkfs = process.env.UNKERNEL_MKFS_EROFS;
process.env.UNKERNEL_IMAGE_CACHE_DIR = join(temp, "cache");
process.env.UNKERNEL_MKFS_EROFS = mkfs;
after(() => {
	if (oldCache === undefined) delete process.env.UNKERNEL_IMAGE_CACHE_DIR;
	else process.env.UNKERNEL_IMAGE_CACHE_DIR = oldCache;
	if (oldMkfs === undefined) delete process.env.UNKERNEL_MKFS_EROFS;
	else process.env.UNKERNEL_MKFS_EROFS = oldMkfs;
	rmSync(temp, { recursive: true, force: true });
});
// Capture what the formatter would receive behind a recognizable superblock.
writeFileSync(mkfs, `#!/usr/bin/env node
const fs = require("node:fs");
if (!process.argv.includes("-b4096") || process.argv.some((arg) => arg.startsWith("-z")) || process.env.UNKERNEL_TEST_MKFS_FAIL === "1") {
  console.error("test formatter rejected the input");
  process.exit(22);
}
const head = Buffer.alloc(4096);
head.writeUInt32LE(0xe0f5e1e2, 1024);
head[1024 + 12] = 12;
const out = fs.createWriteStream(process.argv.at(-1));
out.write(head);
process.stdin.pipe(out);
`, { mode: 0o755 });

function tar(entries: [name: string, data: Buffer | string, type?: string, target?: string, mode?: number][]): Buffer {
	const chunks: Buffer[] = [];
	for (const [name, content, type = "0", target = "", mode = 0o755] of entries) {
		const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
		const header = Buffer.alloc(512);
		header.write(name);
		header.write(mode.toString(8).padStart(7, "0"), 100);
		header.write(data.length.toString(8).padStart(11, "0"), 124);
		header.fill(32, 148, 156);
		header.write(type, 156);
		header.write(target, 157);
		const sum = header.reduce((n, byte) => n + byte, 0);
		header.write(sum.toString(8).padStart(6, "0") + "\0", 148);
		chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
	}
	return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

function archive(...images: { layers: Buffer[]; tag?: string | null; architecture?: string; entrypoint?: string[]; env?: string[] }[]): Buffer {
	const entries: [string, Buffer | string][] = [];
	const manifest = images.map(({ layers, tag = "sample:latest", architecture = "arm64", entrypoint = ["/bin/app"], env }, index) => {
		const Config = `config${index}.json`;
		const config = { os: "linux", architecture, config: { Entrypoint: entrypoint, Cmd: [tag ?? "untagged"], WorkingDir: "/work", Env: env } };
		const files: [string, Buffer][] = layers.map((layer, i) => [`image${index}/layer${i}.tar`, layer]);
		entries.push([Config, JSON.stringify(config)], ...files);
		return { Config, RepoTags: tag ? [tag] : null, Layers: files.map(([name]) => name) };
	});
	return tar([...entries, ["manifest.json", JSON.stringify(manifest)]]);
}

function files(initrd: Uint8Array): Map<string, { ino: number; links: number; data: string }> {
	const cpio = gunzipSync(initrd);
	const entries = new Map<string, { ino: number; links: number; data: string }>();
	for (let at = 0; at < cpio.length;) {
		assert.equal(cpio.toString("ascii", at, at + 6), "070701");
		const field = (n: number) => parseInt(cpio.toString("ascii", at + 6 + n * 8, at + 14 + n * 8), 16);
		const [ino, links, size, nameSize] = [field(0), field(4), field(6), field(11)];
		const name = cpio.toString("utf8", at + 110, at + 110 + nameSize - 1);
		const dataAt = (at + 110 + nameSize + 3) & ~3;
		entries.set(name, { ino: ino!, links: links!, data: cpio.toString("utf8", dataAt, dataAt + size!) });
		at = (dataAt + size! + 3) & ~3;
	}
	return entries;
}

let archiveNumber = 0;
const load = async (data: Buffer, command: string[] = []) => {
	const archive = join(temp, `input-${archiveNumber++}.tar`);
	writeFileSync(archive, data);
	const result = await prepareDockerImage({ archive }, new Uint8Array(), command);
	const disk = wholeFile(result.path);
	const entries = new Map([...readTar({ ...disk, start: 4096, size: disk.size - 4096 })].map((entry) => [entry.name, entry]));
	return { ...result, entries, launch: files(result.initrd) };
};

test("Docker image exit records survive split console output", async () => {
	const { launch, output } = await load(archive({ layers: [] }));
	const token = launch.get("kw/image-init")?.data.match(/unkernel-image-exit:[0-9a-f]{32}:/)?.[0];
	assert.ok(token);
	const before = Buffer.from([0xff, 0x1e, 0x41]);
	const after = Buffer.from(`\x1e${token.slice(0, -2)}`);
	const consoleBytes = Buffer.concat([before, Buffer.from(`\x1e${token}042\r\n`), after]);
	const forwarded: Uint8Array[] = [];
	const collect = (bytes: Uint8Array) => forwarded.push(bytes);
	for (const byte of consoleBytes) output.write(Uint8Array.of(byte), collect);
	assert.equal(output.finish(collect), 42);
	assert.deepEqual(Buffer.concat(forwarded), Buffer.concat([before, after]));
});

const kernel = process.env.UNKERNEL_TEST_BASE_KERNEL ?? fileURLToPath(new URL("../js/unkernel.wasm", import.meta.url));
const formatter = oldMkfs || "mkfs.erofs";
const noImageBoot = !existsSync(kernel) ? "build the base bundle with kernel/build.sh base"
	: spawnSync(formatter, ["-V"]).status !== 0 ? "mkfs.erofs is unavailable" : false;
const cli = fileURLToPath(new URL("../js/cli.ts", import.meta.url));
const busybox = "/run/unkernel/busybox";
const imageFlags = [cli, "--kernel", kernel, "--no-vsock", "--timeout", "15"];

test("Docker image CLI rejects disk-backed swap before import", () => {
	for (const [option, swap] of [["--image", "--zswap"], ["--image-tar", "--zswap=64"]] as const) {
		const result = spawnSync(process.execPath, [cli, "--kernel", join(temp, "missing.wasm"), option, "missing", swap], { encoding: "utf8" });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /cannot be combined with --zswap/);
		assert.doesNotMatch(result.stderr, /importing Docker image/);
	}
});

test("Docker image CLI rejects an older base before importing the archive", () => {
	const legacy = join(temp, "legacy.wasm");
	const name = Buffer.from("unkernel.initrd");
	const section = Buffer.concat([Buffer.of(name.length), name, gzipSync("old base")]);
	writeFileSync(legacy, Buffer.concat([Buffer.of(0, 97, 115, 109, 1, 0, 0, 0, 0, section.length), section]));
	const result = spawnSync(process.execPath, [cli, "--kernel", legacy, "--image-tar", "missing"], { encoding: "utf8" });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /kw\.root=image.*kernel\/build\.sh base/);
	assert.doesNotMatch(result.stderr, /importing Docker image/);
});

test("kw.root=image halts instead of starting a shell without the launcher", { skip: !existsSync(kernel) }, () => {
	const result = spawnSync(process.execPath, [...imageFlags, "--distro", "none", "--append", "console=hvc0 rdinit=/init kw.root=image"], {
		encoding: "utf8", timeout: 20000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stdout, /cannot execute \/kw\/image-init/);
});

test("Docker image boot applies the base init's ASLR and zram settings", { skip: noImageBoot }, () => {
	const path = join(temp, "boot.tar");
	writeFileSync(path, archive({ layers: [], entrypoint: [] }));
	for (const flags of [[], ["--aslr", "--zram=64"]]) {
		const script = `${busybox} cat /proc/cmdline; printf 'aslr='; ${busybox} cat /proc/sys/kernel/randomize_va_space /sys/block/zram0/disksize /proc/swaps; exit 42`;
		const result = spawnSync(process.execPath, [...imageFlags, ...flags, "--input", "{0}", "--image-tar", path, "--", busybox, "sh", "-c", script], {
			env: { ...process.env, UNKERNEL_MKFS_EROFS: formatter }, encoding: "utf8", timeout: 20000,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 42, result.stderr);
		assert.match(result.stdout, /rdinit=\/init kw\.root=image/);
		assert.match(result.stdout, flags.includes("--aslr") ? /^aslr=2\r?$/m : /^aslr=0\r?$/m);
		if (flags.includes("--zram=64")) {
			assert.match(result.stdout, /^67108864\r?$/m);
			assert.match(result.stdout, /^\/dev\/zram0\s/m);
		} else assert.doesNotMatch(result.stdout, /^\/dev\/zram0\s/m);
	}
});

test("Docker image boot preserves /run contents and permissions through /var/run", { skip: noImageBoot }, () => {
	const path = join(temp, "run.tar");
	const layer = tar([["run/mysqld", "", "5", "", 0o777], ["run/mysqld/marker", "from image\n"], ["var/run", "", "2", "/run"]]);
	writeFileSync(path, archive({ layers: [layer], entrypoint: [] }));
	const script = `${busybox} stat -c %a /run/mysqld && ${busybox} cat /var/run/mysqld/marker`;
	const result = spawnSync(process.execPath, [...imageFlags, "--input", "{0}", "--image-tar", path, "--", busybox, "sh", "-c", script], {
		env: { ...process.env, UNKERNEL_MKFS_EROFS: formatter }, encoding: "utf8", timeout: 20000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /^777\r?\nfrom image\r?$/m);
});

test("Docker image CLI preserves explicit environment values on cold and cached boots", { skip: noImageBoot }, () => {
	const path = join(temp, "env.tar");
	const env = ["PWD=/image/pwd", "SHLVL=9", "HOME=/image/home", "PATH=/opt/bin:/bin", "EMPTY=", "VALUE=a=b 'quoted' $literal\nnext"];
	writeFileSync(path, archive({ layers: [], entrypoint: [], env }));
	for (const cache of ["built", "using cached"]) {
		// Use the guest console so this test also runs without the CLI's stdio pipes.
		const result = spawnSync(process.execPath, [...imageFlags, "--input", "{0}", "--image-tar", path, "--", busybox, "env", "-0"], {
			env: { ...process.env, UNKERNEL_MKFS_EROFS: formatter, UNKERNEL_TEST_HOST_ONLY: "host" }, timeout: 20000,
		});
		assert.ifError(result.error);
		const stderr = result.stderr.toString("utf8");
		assert.equal(result.status, 0, stderr);
		assert.ok(stderr.includes(`${cache} image root disk`), stderr);
		const output = `\n${result.stdout.toString("utf8").replaceAll("\r\n", "\n")}`;
		for (const value of env) {
			assert.ok(output.includes(`\0${value}\0`) || output.includes(`\n${value}\0`), JSON.stringify(output.slice(-800)));
		}
		assert.ok(!output.includes("UNKERNEL_TEST_HOST_ONLY=host\0"));
	}
});

test("Docker save layers keep hard links and apply whiteouts only to lower layers", async () => {
	const lower = tar([["removed", "lower"], ["opaque/old", "lower"], ["keep", "lower"], ["alias", "", "1", "keep"]]);
	const upper = tar([["opaque/new", "upper"], ["opaque/.wh..wh..opq", ""], [".wh.removed", ""], ["keep", "upper"]]);
	const out = await load(archive({ layers: [lower, gzipSync(upper)] }), ["new 'arg'"]);
	assert.equal(out.entries.has("removed"), false);
	assert.equal(out.entries.has("opaque/old"), false);
	assert.equal(out.entries.has("opaque/.wh..wh..opq"), false);
	assert.equal(readMetadata(out.entries.get("opaque/new")!.data).toString(), "upper");
	assert.equal(readMetadata(out.entries.get("keep")!.data).toString(), "upper");
	assert.equal(readMetadata(out.entries.get("alias")!.data).toString(), "lower");
	assert.equal(out.entries.get("alias")?.type, "0");
	assert.match(out.launch.get("kw/image-launch")!.data, /'\/bin\/app' 'new '"'"'arg'"'"''/);
	assert.equal(out.launch.has("kw/image"), false);

	const linked = await load(archive({ layers: [lower] }));
	assert.equal(linked.entries.get("alias")?.type, "1");
	assert.equal(linked.entries.get("alias")?.link, "keep");
});

test("Docker save resolves relative layer links and rejects cycles", async () => {
	const metadata: [string, string][] = [
		["manifest.json", JSON.stringify([{ Config: "config.json", Layers: ["reused/layer.tar"] }])],
		["config.json", JSON.stringify({ os: "linux", architecture: "arm64" })],
	];
	const out = await load(tar([
		...metadata,
		["original/layer.tar", tar([["payload", "linked layer"]])],
		["reused/layer.tar", "", "2", "../original/layer.tar"],
	]));
	assert.equal(readMetadata(out.entries.get("payload")!.data).toString(), "linked layer");

	await assert.rejects(load(tar([
		...metadata,
		["original/layer.tar", "", "2", "../reused/layer.tar"],
		["reused/layer.tar", "", "2", "../original/layer.tar"],
	])), /cyclic link in Docker archive/);
});

test("Docker layers resolve symlink parents inside the image for files, whiteouts and hard links", async () => {
	const lower = tar([["bin", "", "2", "usr/bin"], ["usr/bin/old", "lower"], ["usr/local", "", "2", "../bin"], ["tools", "", "2", "/usr/local"]]);
	const upper = tar([["bin/hello", "upper"], ["tools/.wh.old", ""], ["usr/local/alias", "", "1", "tools/hello"]]);
	const { entries } = await load(archive({ layers: [lower, upper] }));
	assert.equal(entries.get("bin")?.link, "usr/bin");
	assert.equal(entries.has("usr/bin/old"), false);
	assert.equal(readMetadata(entries.get("usr/bin/hello")!.data).toString(), "upper");
	assert.equal(entries.get("usr/bin/alias")?.link, "usr/bin/hello");
	const cycle = tar([["bin", "", "2", "bin"]]);
	await assert.rejects(load(archive({ layers: [cycle, tar([["bin/hello", ""]])] })), /too many.*symlinks/);
});

test("Docker layers preserve binary PAX xattrs on the file's inode", async () => {
	const attrs = new Map([
		["SCHILY.xattr.user.binary", Buffer.from([0, 0xff, 10, 61])],
		["LIBARCHIVE.xattr.user.encoded", Buffer.from("AP8K")],
	]);
	const record = ([key, value]: [string, Buffer]) => {
		const body = Buffer.concat([Buffer.from(` ${key}=`), value, Buffer.from("\n")]);
		return Buffer.concat([Buffer.from(String(body.length + 2)), body]);
	};
	const aliasAttr: [string, Buffer] = ["SCHILY.xattr.user.fromlink", Buffer.from("alias")];
	const layer = tar([
		["PaxHeader", Buffer.concat([...attrs].map(record)), "x"], ["payload", "with xattrs"],
		["PaxHeader", record(aliasAttr), "x"],
		["alias", "", "1", "payload"], ["other", "without xattrs"],
	]);
	const { entries } = await load(archive({ layers: [layer] }));
	assert.deepEqual(entries.get("payload")?.xattrs, new Map([...attrs, aliasAttr]));
	assert.equal(entries.get("alias")?.link, "payload");
	assert.equal(entries.get("other")?.xattrs, undefined);
});

test("Docker save rejects unsupported architectures and paths outside the root", async () => {
	await assert.rejects(load(archive({ layers: [], architecture: "amd64" })), /no linux\/arm64 image/);
	await assert.rejects(load(archive({ layers: [tar([["safe/../escape", "data"]])] })), /invalid archive path/);
});

test("formatter failures report its exit status when it closes the input pipe", async () => {
	process.env.UNKERNEL_TEST_MKFS_FAIL = "1";
	try {
		await assert.rejects(load(archive({ layers: [tar([["payload", Buffer.alloc(2 * 1048576)]])] })), /mkfs\.erofs failed \(exit 22\)/);
	} finally {
		delete process.env.UNKERNEL_TEST_MKFS_FAIL;
	}
});

test("Docker save selects the only arm64 image or one repository's unique latest tag", async () => {
	const arm = { layers: [], tag: "sample:1" };
	const latest = { layers: [], tag: "sample:latest" };
	const selected = async (data: Buffer) => (await load(data)).launch.get("kw/image-launch")!.data;
	assert.match(await selected(archive(arm, { ...latest, architecture: "amd64" })), /'sample:1'/);
	assert.match(await selected(archive(arm, latest)), /'sample:latest'/);
	await assert.rejects(load(archive(arm, { ...latest, tag: "elsewhere:latest" })), /multiple linux\/arm64 images \(sample:1, elsewhere:latest\)/);
	await assert.rejects(load(archive(arm, { ...latest, tag: "sample:2" })), /multiple linux\/arm64 images \(sample:1, sample:2\)/);
	await assert.rejects(load(archive(latest, { layers: [], tag: null })), /multiple linux\/arm64 images \(sample:latest, <untagged>\)/);
});

test("Docker image cache defaults to the shared cache's images directory", async () => {
	const previous = process.env.UNKERNEL_CACHE_DIR;
	process.env.UNKERNEL_CACHE_DIR = join(temp, "shared");
	delete process.env.UNKERNEL_IMAGE_CACHE_DIR;
	try {
		const { path } = await load(archive({ layers: [tar([["payload", "shared cache"]])] }));
		assert.ok(path.startsWith(join(temp, "shared", "images/")), path);
	} finally {
		process.env.UNKERNEL_IMAGE_CACHE_DIR = join(temp, "cache");
		if (previous === undefined) delete process.env.UNKERNEL_CACHE_DIR;
		else process.env.UNKERNEL_CACHE_DIR = previous;
	}
});

test("concurrent imports publish one cached disk and regenerate the command per boot", async () => {
	const data = archive({ layers: [tar([["payload", "cache me"]])] });
	const [a, b] = await Promise.all([load(data, ["one"]), load(data, ["two"])]);
	assert.equal(a.path, b.path);
	assert.equal(basename(a.path), `unkernel-${createHash("sha256").update(data).digest("hex")}.erofs`);
	assert.notEqual(a.cached, b.cached);
	assert.match(a.launch.get("kw/image-launch")!.data, /'one'/);
	assert.match(b.launch.get("kw/image-launch")!.data, /'two'/);
	assert.equal((await load(data)).cached, true);
	assert.notEqual((await load(archive({ layers: [tar([["payload", "changed"]])] }))).path, a.path);
});

test("concurrent imports replace an incomplete Docker image cache entry", async () => {
	const data = archive({ layers: [tar([["payload", "rebuild me"]])] });
	const { path } = await load(data);
	const config = join(dirname(path), "config.json");
	for (const damage of [
		() => rmSync(path),
		() => truncateSync(path, 4096),
		() => rmSync(config),
		() => writeFileSync(config, "{"),
	]) {
		damage();
		const [a, b] = await Promise.all([load(data), load(data)]);
		assert.equal(a.path, path);
		assert.equal(b.path, path);
		assert.notEqual(a.cached, b.cached);
		assert.equal(readMetadata(a.entries.get("payload")!.data).toString(), "rebuild me");
		assert.equal((await load(data)).cached, true);
	}
});

test("Docker CLI saves through stdout and only pulls when the local arm64 image is missing (also Podman's Docker CLI)", (t) => {
	const dir = mkdtempSync(join(temp, "docker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const data = archive({ layers: [], entrypoint: [] });
	const archivePath = join(dir, "image.tar");
	const log = join(dir, "calls");
	const state = join(dir, "pulled");
	const id = `sha256:${"a".repeat(64)}`;
	writeFileSync(archivePath, data);
	writeFileSync(join(dir, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_TEST_LOG"
case "$1 $2" in
  'image inspect')
    if [ -e "$DOCKER_TEST_STATE" ]; then printf 'linux/arm64 ${id}\\n'; exit 0; fi
    case "$DOCKER_TEST_LOCAL" in
      arm64) printf 'linux/arm64 ${id}\\n' ;;
      missing) printf 'Error response from daemon: No such image: sample:latest\\n' >&2; exit 1 ;;
      amd64) printf 'Error response from daemon: image was found but does not provide the specified platform (linux/arm64)\\n' >&2; exit 1 ;;
      legacy)
        if [ "$3" = --platform ]; then printf '"--platform" requires API version 1.49\\n' >&2; exit 1; fi
        printf 'linux/amd64 ${id}\\n'
        ;;
      podman)
        if [ "$3" = --platform ]; then printf 'Error: unknown flag: --platform\\n' >&2; exit 125; fi
        printf 'linux/arm64 ${"a".repeat(64)}\\n'
        ;;
    esac
    exit 0
    ;;
  'pull --platform') touch "$DOCKER_TEST_STATE"; exit 0 ;;
  'image save') exec cat "$DOCKER_TEST_ARCHIVE" ;;
esac
exit 2
`, { mode: 0o755 });
	const module = new URL("../js/node/docker-image.ts", import.meta.url).href;
	for (const local of ["arm64", "missing", "amd64", "legacy", "podman"]) {
		writeFileSync(log, "");
		rmSync(state, { force: true });
		const result = execFileSync(process.execPath, ["--input-type=module", "--eval", `
			import assert from "node:assert/strict";
			const { prepareDockerImage } = await import(${JSON.stringify(module)});
			const first = await prepareDockerImage({ ref: "sample" }, new Uint8Array(), []);
			const alias = process.env.DOCKER_TEST_LOCAL === "arm64" && await prepareDockerImage({ ref: "sample:alias" }, new Uint8Array(), []);
			if (alias) await assert.rejects(prepareDockerImage({ ref: "sample:alias" }, new Uint8Array(), [""]), /empty Docker image command/);
			console.log(JSON.stringify([first.cached, alias && alias.cached && alias.path === first.path, first.path]));
		`], { env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, DOCKER_TEST_LOCAL: local,
			DOCKER_TEST_LOG: log, DOCKER_TEST_STATE: state, DOCKER_TEST_ARCHIVE: archivePath, UNKERNEL_IMAGE_CACHE_DIR: join(dir, local) } });
		const [cached, aliasReusesDisk, disk] = JSON.parse(result.toString());
		assert.equal(cached, false);
		assert.equal(aliasReusesDisk, local === "arm64");
		const hash = local === "legacy" ? createHash("sha256").update(data).digest("hex") : id.slice("sha256:".length);
		assert.equal(basename(disk), `unkernel-${hash}.erofs`);
		const inspect = "image inspect --platform linux/arm64 --format {{.Os}}/{{.Architecture}} {{.Id}} -- sample:latest";
		const inspectAlias = inspect.replace("sample:latest", "sample:alias");
		const inspectPlain = "image inspect --format {{.Os}}/{{.Architecture}} {{.Id}} -- sample:latest";
		const noPlatform = local === "legacy" || local === "podman";
		assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"), [
			inspect,
			...(noPlatform ? [inspectPlain] : []),
			...(local === "missing" || local === "amd64" ? ["pull --platform linux/arm64 -- sample:latest", inspect] : []),
			noPlatform ? "image save -- sample:latest" : "image save --platform linux/arm64 -- sample:latest",
			...(local === "legacy" ? [] : [noPlatform ? inspectPlain : inspect]),
			...(local === "arm64" ? [inspectAlias, inspectAlias] : []),
		]);
	}
});
