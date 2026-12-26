// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, lstatSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip, createZstdDecompress, gzipSync } from "node:zlib";
import { probeDistro } from "../core/distro.ts";
import { defaultCacheDir } from "./distro-fetch.ts";
import { archivePath, readMetadata, readTar, streamRange, tarHeader, tarPadding, wholeFile, type FileRange, type TarEntry } from "./image-tar.ts";

type Inode = Omit<TarEntry, "name" | "data" | "link"> & {
	data?: FileRange;
	link?: string;
	children?: Map<string, Inode>;
};

type Directory = Inode & { type: "5"; children: Map<string, Inode> };

const emptyDirectory = (): Directory => ({ type: "5", mode: 0o755, uid: 0, gid: 0, mtime: 0, major: 0, minor: 0, children: new Map() });
const fileTypes = new Set(["0", "2", "3", "4", "5", "6", "7"]);

function directory(root: Directory, path: string, create = false): Map<string, Inode> | undefined {
	const stack = [root.children];
	const pending = path.split("/").reverse();
	let symlinks = 0;
	while (pending.length) {
		const part = pending.pop()!;
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 1) stack.pop();
			continue;
		}
		const children = stack.at(-1)!;
		let entry = children.get(part);
		if (!entry && create) children.set(part, entry = emptyDirectory());
		if (entry?.type === "2" && entry.link) {
			if (++symlinks > 40) throw new Error(`too many image symlinks: ${path}`);
			if (entry.link.startsWith("/")) stack.length = 1;
			pending.push(...entry.link.split("/").reverse());
			continue;
		}
		if (!entry?.children) {
			if (!create) return;
			throw new Error(`not a directory in image: ${path}`);
		}
		stack.push(entry.children);
	}
	return stack.at(-1);
}

async function unpack(data: FileRange, file: string): Promise<FileRange> {
	const prefix = readMetadata({ ...data, size: Math.min(4, data.size) });
	const unzip = prefix[0] === 0x1f && prefix[1] === 0x8b ? createGunzip()
		: prefix.length === 4 && prefix.readUInt32LE() === 0xfd2fb528 ? createZstdDecompress() : undefined;
	if (!unzip) return data;
	await pipeline(Readable.from(streamRange(data)), unzip, createWriteStream(file));
	return wholeFile(file);
}

function applyLayer(root: Directory, tar: FileRange): void {
	const changes: TarEntry[] = [];
	for (const entry of readTar(tar)) {
		const base = posix.basename(entry.name);
		if (!base.startsWith(".wh.")) {
			changes.push(entry);
			continue;
		}
		// A whiteout only hides entries from earlier layers.
		const parent = directory(root, posix.dirname(entry.name));
		if (base === ".wh..wh..opq") parent?.clear();
		else if (base.length > 4) parent?.delete(base.slice(4));
		else throw new Error("empty image whiteout");
	}
	const links = new Map<string, { target: string; xattrs?: TarEntry["xattrs"] }>();
	for (const entry of changes) {
		const { name, type, link, data, ...attributes } = entry;
		if (type === "1") {
			links.set(name, { target: archivePath(link), xattrs: attributes.xattrs });
			continue;
		}
		if (!fileTypes.has(type) || (!name && type !== "5")) throw new Error(`unsupported tar entry ${JSON.stringify(name)} (type ${JSON.stringify(type)})`);
		const node: Inode = { ...attributes, type: type === "7" ? "0" : type,
			mode: attributes.mode & 0o7777, mtime: Math.min(0xffffffff, Math.max(0, attributes.mtime)) };
		if (!name) {
			Object.assign(root, node);
			continue;
		}
		const parent = directory(root, posix.dirname(name), true)!;
		const base = posix.basename(name);
		if (type === "5") node.children = parent.get(base)?.children ?? new Map();
		if (node.type === "0") node.data = data;
		if (type === "2") {
			if (link.includes("\0")) throw new Error(`invalid symlink: ${name}`);
			node.link = link;
		}
		parent.set(base, node);
	}
	const linking = new Set<string>();
	function link(name: string): Inode | undefined {
		const entry = links.get(name);
		if (!entry) return directory(root, posix.dirname(name))?.get(posix.basename(name));
		if (linking.has(name)) throw new Error(`cyclic image hard link: ${name}`);
		linking.add(name);
		const node = link(entry.target);
		if (!name || !node || node.children) throw new Error(`invalid image hard link ${name} -> ${entry.target}`);
		if (entry.xattrs) node.xattrs = new Map([...(node.xattrs ?? []), ...entry.xattrs]);
		directory(root, posix.dirname(name), true)!.set(posix.basename(name), node);
		linking.delete(name);
		links.delete(name);
		return node;
	}
	for (const name of links.keys()) link(name);
}

function* tree(node: Inode, name = "."): Generator<[string, Inode]> {
	yield [name, node];
	if (node.children) for (const [part, child] of node.children) yield* tree(child, name === "." ? part : `${name}/${part}`);
}

async function* rootTar(root: Inode): AsyncGenerator<Buffer> {
	const links = new Map<Inode, string>();
	for (const [name, node] of tree(root)) {
		const first = links.get(node);
		const data = first ? undefined : node.data;
		const size = data?.size ?? 0;
		yield* tarHeader({ ...node, name, size, type: first ? "1" : node.type, link: first ?? node.link ?? "", xattrs: first ? undefined : node.xattrs });
		if (data) {
			yield* streamRange(data);
			yield tarPadding(size);
		}
		if (!node.children && !first) links.set(node, name);
	}
	yield Buffer.alloc(1024);
}

function jsonObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Docker image metadata");
	return value as Record<string, unknown>;
}

function strings(value: unknown): string[] {
	if (value == null) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.includes("\0"))) throw new Error("invalid Docker image metadata");
	return value;
}

function configString(value: unknown, fallback: string): string {
	if (value == null || value === "") return fallback;
	if (typeof value !== "string" || value.includes("\0")) throw new Error("invalid Docker image metadata");
	return value;
}

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
const words = (args: string[]) => args.map(quote).join(" ");

// Runs under the base initramfs. Mounts and DHCP are owned by the base;
// only the image command runs with the imported tree as its root.
const bootScript = (exitToken: string) => `#!/bin/busybox sh
fail() { echo "unkernel image: $*" >&2; halt -f; }
image=/kw/image
ln -s / /run/kw-lower || fail "cannot set up /run/kw-lower"
mkdir "$image" /kw/image-disk /run/kw-image-upper /run/kw-image-work &&
mount -t erofs -o ro /dev/wda /kw/image-disk &&
mount -t overlay overlay -o lowerdir=/kw/image-disk,upperdir=/run/kw-image-upper,workdir=/run/kw-image-work,redirect_dir=off,index=off,xino=off,metacopy=off "$image" || fail "cannot mount image root disk"
/usr/lib/kw/rc
/usr/lib/kw/net
/usr/bin/kwbox tty serve </dev/null &
mount --rbind /dev "$image/dev" &&
mount --bind /proc "$image/proc" &&
mount --rbind /sys "$image/sys" &&
[ ! -L "$image/run/unkernel" ] && mkdir -p "$image/run/unkernel" &&
mount -t tmpfs -o nosuid,nodev,mode=755 tmpfs "$image/run/unkernel" &&
cp /bin/busybox /kw/layer/usr/bin/kwbox /kw/image-launch "$image/run/unkernel/" || fail "cannot set up image mounts"
if [ -s /etc/resolv.conf ]; then
	cp /etc/resolv.conf "$image/run/unkernel/resolv.conf" || fail "cannot copy DNS configuration"
fi
setsid -c /bin/chroot "$image" /run/unkernel/busybox sh /run/unkernel/image-launch </dev/hvc0
status=$?
sync
if [ "$status" -ne 0 ]; then echo "unkernel image: command exited with status $status" >&2; fi
printf '\\036${exitToken}%03d\\n' "$status"
poweroff -f
`;

class EmptyImageCommandOverrideError extends Error {}

function launcher(config: Record<string, unknown>, command: string[]): string {
	const env = new Map<string, string>([
		["PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], ["TERM", "xterm"],
	]);
	for (const part of strings(config.Env)) {
		const i = part.indexOf("=");
		if (i <= 0 || part.startsWith("-")) throw new Error("invalid environment entry in Docker image metadata");
		env.set(part.slice(0, i), part.slice(i + 1));
	}
	const cwd = configString(config.WorkingDir, "/");
	if (!cwd.startsWith("/")) throw new Error("Docker image working directory must be absolute");
	const user = configString(config.User, "");
	if (!user && !env.has("HOME")) env.set("HOME", "/root");
	const entrypoint = strings(config.Entrypoint);
	if (!entrypoint.length && command[0] === "") throw new EmptyImageCommandOverrideError("empty Docker image command");
	const argv = [...entrypoint, ...(command.length ? command : strings(config.Cmd))];
	if (!argv.length) argv.push("/bin/sh");
	if (!argv[0]) throw new Error("empty Docker image command");
	const bb = "/run/unkernel/busybox";
	// setpriv without options execs directly, preserving the image's environment.
	const run = user ? ["/run/unkernel/kwbox", "image-user", user, ...argv] : [bb, "setpriv", "--", ...argv];
	return `set -e
b=${bb}
if [ -s /run/unkernel/resolv.conf ]; then
	"$b" mkdir -p /etc
	"$b" rm -f /etc/resolv.conf
	"$b" cp /run/unkernel/resolv.conf /etc/resolv.conf
fi
"$b" mkdir -p ${quote(cwd)}
cd ${quote(cwd)}
exec "$b" env -i ${words([...env].map(([key, value]) => `${key}=${value}`))} ${words(run)}
`;
}

function makeInitrd(base: Uint8Array, launch: string, exitToken: string): Buffer {
	const entries = [["kw/image-init", bootScript(exitToken)], ["kw/image-launch", launch], ["TRAILER!!!", ""]] as const;
	const chunks = entries.flatMap(([name, text], i) => {
		const path = Buffer.from(`${name}\0`), data = Buffer.from(text);
		const fields = [i + 1, text ? 0o100755 : 0, 0, 0, 1, 0, data.length, 0, 0, 0, 0, path.length, 0];
		const header = Buffer.from("070701" + fields.map((n) => n.toString(16).padStart(8, "0")).join(""));
		return [header, path, Buffer.alloc(-(header.length + path.length) & 3), data, Buffer.alloc(-data.length & 3)];
	});
	return Buffer.concat([base, Buffer.alloc(-base.length & 3), gzipSync(Buffer.concat(chunks))]);
}

/** Strip the boot's exit record from hvc0 and pass the other bytes through. */
function commandOutput(exitToken: string) {
	const prefix = Buffer.from(`\x1e${exitToken}`);
	const digitsEnd = prefix.length + 3;
	let pending: Buffer | undefined;
	let status: number | undefined;
	return {
		write(bytes: Uint8Array, output: (bytes: Uint8Array) => void) {
			const data = pending ? Buffer.concat([pending, bytes]) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			pending = undefined;
			let at = 0;
			for (let start = data.indexOf(0x1e); start >= 0; start = data.indexOf(0x1e, start + 1)) {
				const record = data.subarray(start);
				if (!record.subarray(0, prefix.length).equals(prefix.subarray(0, record.length))) continue;
				const eol = digitsEnd + (record[digitsEnd] === 13 ? 1 : 0);
				if (record.length <= eol) {
					pending = Buffer.from(record);
					if (at < start) output(data.subarray(at, start));
					return;
				}
				if (record[eol] !== 10) continue;
				const digits = record.toString("latin1", prefix.length, digitsEnd);
				if (!/^\d{3}$/.test(digits) || Number(digits) > 255) continue;
				if (at < start) output(data.subarray(at, start));
				status ??= Number(digits);
				at = start + eol + 1;
			}
			if (at < data.length) output(data.subarray(at));
		},
		finish(output: (bytes: Uint8Array) => void): number | undefined {
			if (pending) output(pending);
			pending = undefined;
			return status;
		},
	};
}

export type ImageCommandOutput = ReturnType<typeof commandOutput>;

const dockerPlatform = "linux/arm64";
const execDocker = promisify(execFile);

async function inspectDockerImage(image: string, platform: string[]): Promise<{ platform: string; id: string } | undefined> {
	try {
		const { stdout } = await execDocker("docker", ["image", "inspect", ...platform, "--format", "{{.Os}}/{{.Architecture}} {{.Id}}", "--", image]);
		const [osArch, id] = stdout.trim().split(/\s+/);
		// Podman's Docker CLI prints the ID without the sha256: prefix.
		const hex = /^(?:sha256:)?([0-9a-f]{64})$/.exec(id ?? "")?.[1];
		if (!osArch || !hex) throw new Error(`Docker returned an invalid image ID for ${image}`);
		return { platform: osArch, id: hex };
	} catch (e) {
		const err = e as NodeJS.ErrnoException & { stderr?: string };
		if (err.code === "ENOENT") throw new Error("Docker CLI not found; install Docker or use --image-tar with a saved archive", { cause: e });
		if (/no such image:|does not (provide|match) the specified platform|does not provide any platform/i.test(err.stderr ?? "")) return undefined;
		throw e;
	}
}

function commandExit(child: ChildProcess, command: string): Promise<void> {
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`${command} failed (${signal ?? `exit ${code}`})`));
		});
	});
}

async function transfer(child: ChildProcess, command: string, ...streams: Promise<void>[]): Promise<void> {
	const tasks = [commandExit(child, command), ...streams] as const;
	try { await Promise.all(tasks); }
	catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		const closedInput = code === "EPIPE" || code === "ERR_STREAM_PREMATURE_CLOSE";
		// A tool that exits early can close stdin before its exit event arrives.
		if (!closedInput) child.kill();
		const [result] = await Promise.allSettled(tasks);
		if (closedInput && result.status === "rejected") throw result.reason;
		throw e;
	}
}

async function saveDockerImage(image: string, platform: string[], file: string): Promise<FileRange> {
	const save = spawn("docker", ["image", "save", ...platform, "--", image], { stdio: ["ignore", "pipe", "inherit"] });
	await transfer(save, "docker image save", pipeline(save.stdout, createWriteStream(file)));
	return wholeFile(file);
}

interface ImageInput {
	kind: "docker" | "archive";
	id: string;
	readArchive: () => FileRange | Promise<FileRange>;
	verify?: () => void;
}

async function archiveInput(archive: FileRange, verify?: () => void): Promise<ImageInput> {
	const hash = createHash("sha256");
	for await (const bytes of streamRange(archive)) hash.update(bytes);
	verify?.();
	return { kind: "archive", id: hash.digest("hex"), readArchive: () => archive, verify };
}

async function localArchive(file: string): Promise<ImageInput> {
	const stamp = fileStamp(file);
	return archiveInput(wholeFile(file), () => {
		if (fileStamp(file) !== stamp) throw new Error(`Docker archive changed during import: ${file}`);
	});
}

async function dockerInput(ref: string, exportPath: () => string): Promise<ImageInput> {
	// Saving an untagged repository name exports all its local tags.
	const image = ref.includes("@") || ref.lastIndexOf(":") > ref.lastIndexOf("/") ? ref : `${ref}:latest`;
	let platform = ["--platform", dockerPlatform];
	let local: Awaited<ReturnType<typeof inspectDockerImage>>;
	const save = () => saveDockerImage(image, platform, exportPath());
	try {
		local = await inspectDockerImage(image, platform);
	} catch (e) {
		const { stderr } = e as { stderr?: string };
		if (!/unknown flag: --platform|"--platform" requires API version/.test(stderr ?? "")) throw e;
		// Older Docker APIs can inspect the image's default platform only.
		platform = [];
		local = await inspectDockerImage(image, platform);
		if (local && local.platform !== dockerPlatform) {
			// Docker may still have the arm64 variant in its store.
			const archive = await save();
			if (savedImages(archive).images.some(isArm64)) return archiveInput(archive);
		}
	}
	if (local?.platform !== dockerPlatform) {
		const pull = spawn("docker", ["pull", "--platform", dockerPlatform, "--", image], { stdio: ["ignore", 2, "inherit"] });
		await commandExit(pull, "docker pull");
		local = await inspectDockerImage(image, platform);
	}
	if (local?.platform !== dockerPlatform) return archiveInput(await save());
	const { id } = local;
	return { kind: "docker", id, readArchive: async () => {
		const archive = await save();
		if ((await inspectDockerImage(image, platform))?.id !== id) throw new Error(`Docker tag changed while exporting ${image}; retry the import`);
		return archive;
	} };
}

function savedImages(tar: FileRange) {
	const files = new Map<string, TarEntry>();
	for (const entry of readTar(tar)) if (entry.type === "0" || entry.type === "2") files.set(entry.name, entry);
	const member = (path: string) => {
		let name = archivePath(path);
		const seen = new Set<string>();
		for (;;) {
			const entry = files.get(name);
			if (!entry) throw new Error(`Docker archive is missing ${name}`);
			if (entry.type === "0") return entry.data;
			// Older Docker exports use relative symlinks for repeated layers.
			if (seen.has(name)) throw new Error(`cyclic link in Docker archive: ${name}`);
			seen.add(name);
			if (!entry.link || posix.isAbsolute(entry.link) || entry.link.includes("\0")) throw new Error(`invalid link target in Docker archive: ${name}`);
			name = archivePath(posix.join(posix.dirname(name), entry.link));
		}
	};
	const manifest: unknown = JSON.parse(readMetadata(member("manifest.json")).toString("utf8"));
	if (!Array.isArray(manifest) || !manifest.length) throw new Error("invalid Docker archive manifest");
	const images = manifest.map((entry) => {
		const { Config, Layers, RepoTags } = jsonObject(entry);
		if (typeof Config !== "string" || !Array.isArray(Layers)) throw new Error("invalid Docker archive manifest entry");
		return { tags: strings(RepoTags), layers: strings(Layers), config: jsonObject(JSON.parse(readMetadata(member(Config)).toString("utf8"))) };
	});
	return { images, member };
}

function isArm64({ config }: { config: Record<string, unknown> }): boolean {
	return config.os === "linux" && config.architecture === "arm64";
}

async function imageRoot(archive: FileRange, work: string) {
	const { images, member } = savedImages(await unpack(archive, join(work, "archive.tar")));
	const arm = images.filter(isArm64);
	if (!arm.length) throw new Error("no linux/arm64 image; pull and save the linux/arm64 variant");
	const latest = arm.filter(({ tags }) => tags.some((tag) => tag.endsWith(":latest")));
	const repos = new Set(arm.flatMap(({ tags }) => tags.map((tag) => tag.slice(0, tag.lastIndexOf(":")))));
	const sameRepo = repos.size === 1 && arm.every(({ tags }) => tags.length > 0);
	const selected = arm.length === 1 ? arm[0] : latest.length === 1 && sameRepo ? latest[0] : undefined;
	if (!selected) {
		const tags = arm.map(({ tags }) => tags.length ? tags.join(", ") : "<untagged>");
		throw new Error(`archive contains multiple linux/arm64 images (${tags.join(", ")}); save one tag or boot it with --image REPO:TAG`);
	}
	const root = emptyDirectory();
	for (const [i, layer] of selected.layers.entries()) applyLayer(root, await unpack(member(layer), join(work, `layer-${i}.tar`)));
	for (const path of ["dev", "proc", "sys", "run"]) {
		const entry = root.children.get(path);
		if (!entry) root.children.set(path, emptyDirectory());
		else if (!entry.children) throw new Error(`not a directory in image: ${path}`);
	}
	return { root, config: jsonObject(selected.config.config ?? {}) };
}

const mkfsArgs = ["--quiet", "--tar=f", "-b4096"];
const erofsBuilder = `
DEBIAN_FRONTEND=noninteractive apt-get update </dev/null >&2
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends erofs-utils </dev/null >&2
mkfs.erofs ${mkfsArgs.join(" ")} /tmp/root.erofs >&2
exec cat /tmp/root.erofs
`;

async function buildDisk(root: Inode, output: string): Promise<void> {
	const mkfs = process.env.UNKERNEL_MKFS_EROFS || "mkfs.erofs";
	const native = spawn(mkfs, [...mkfsArgs, output], { stdio: ["pipe", "inherit", "inherit"] });
	try {
		await once(native, "spawn");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT" || mkfs !== "mkfs.erofs") throw e;
		// Use stdout for the EROFS file so Docker Desktop does not need access to host /tmp.
		const docker = spawn("docker", ["run", "--rm", "-i", "--entrypoint", "/bin/sh", "debian:trixie-slim", "-ec", erofsBuilder], { stdio: ["pipe", "pipe", "inherit"] });
		try {
			await once(docker, "spawn");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("building a Docker root disk needs mkfs.erofs (erofs-utils) or Docker", { cause: err });
			throw err;
		}
		await transfer(docker, "Docker EROFS builder",
			pipeline(Readable.from(rootTar(root)), docker.stdin), pipeline(docker.stdout, createWriteStream(output)));
		return;
	}
	await transfer(native, mkfs, pipeline(Readable.from(rootTar(root)), native.stdin));
}

function imageCache(): string {
	const uid = process.getuid?.();
	const cache = process.env.UNKERNEL_IMAGE_CACHE_DIR || join(defaultCacheDir(), "images");
	mkdirSync(cache, { recursive: true, mode: 0o700 });
	const st = lstatSync(cache);
	if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077) !== 0)))
		throw new Error(`Docker image cache must be a private directory owned by the current user: ${cache}`);
	return cache;
}

function fileStamp(file: string): string {
	const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
	return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

function diskSize(path: string): number {
	const file = lstatSync(path);
	if (!file.isFile() || file.size < 4096) throw new Error(`invalid EROFS root disk: ${path}`);
	const header = readMetadata({ file: path, start: 0, size: 4096 });
	if (probeDistro(header)?.fs !== "erofs")
		throw new Error(`invalid EROFS root disk: ${path}`);
	// The EROFS superblock starts at 1024; blkszbits is at offset 12.
	if (header[1024 + 12] !== 12) throw new Error(`EROFS root disk needs 4 KiB blocks: ${path}`);
	return file.size;
}

function cacheGeneration(current: string): string | undefined {
	try {
		const name = readlinkSync(current);
		if (/^\.disk-[a-zA-Z0-9]+$/.test(name)) return join(dirname(current), name);
	} catch (e) {
		if (!["ENOENT", "EINVAL"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
	}
}

function cachedLaunch(generation: string | undefined, name: string, command: string[]): string | undefined {
	if (!generation) return;
	try {
		if (!lstatSync(generation).isDirectory()) return;
		const disk = lstatSync(join(generation, name));
		if (!disk.isFile() || disk.size < 4096) return;
		const file = join(generation, "config.json");
		const info = lstatSync(file);
		if (!info.isFile()) return;
		const metadata = jsonObject(JSON.parse(readMetadata({ file, start: 0, size: info.size }).toString("utf8")));
		if (disk.size !== metadata.size) return;
		return launcher(jsonObject(metadata.config), command);
	} catch (e) {
		if (e instanceof EmptyImageCommandOverrideError) throw e;
		const code = (e as NodeJS.ErrnoException).code;
		if (code && code !== "ENOENT" && code !== "ENOTDIR") throw e;
	}
}

async function cacheImage(cache: string, input: ImageInput, workDir: () => string, command: string[]) {
	const directory = join(cache, `${input.kind}-${input.id}`);
	const current = join(directory, "current");
	const name = `unkernel-${input.id}.erofs`;
	const path = join(current, name);
	const hit = cachedLaunch(cacheGeneration(current), name, command);
	if (hit !== undefined) return { path, launch: hit, cached: true };

	const work = workDir();
	const { root, config } = await imageRoot(await input.readArchive(), work);
	const launch = launcher(config, command);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const result = mkdtempSync(join(directory, ".disk-"));
	let published = false;
	try {
		const disk = join(result, name);
		await buildDisk(root, disk);
		input.verify?.();
		writeFileSync(join(result, "config.json"), JSON.stringify({ config, size: diskSize(disk) }));
		const previous = cacheGeneration(current);
		const winner = cachedLaunch(previous, name, command);
		if (winner !== undefined) return { path, launch: winner, cached: true };
		// Publish the disk and config together, including when replacing a damaged entry.
		const link = join(work, "current");
		symlinkSync(basename(result), link);
		renameSync(link, current);
		published = true;
		if (previous) rmSync(previous, { recursive: true, force: true });
		return { path, launch, cached: false };
	} finally {
		if (!published) rmSync(result, { recursive: true, force: true });
	}
}

/** Cache a Docker root filesystem as a file and build a small initrd with its launcher. */
export async function prepareDockerImage(source: { ref: string } | { archive: string }, base: Uint8Array, command: string[]) {
	const cache = join(imageCache(), "erofs-uncompressed-v1");
	mkdirSync(cache, { recursive: true, mode: 0o700 });
	let work: string | undefined;
	const workDir = () => work ??= mkdtempSync(join(cache, ".building-"));
	try {
		const input = "archive" in source
			? await localArchive(source.archive)
			: await dockerInput(source.ref, () => join(workDir(), "docker.tar"));
		const { path, launch, cached } = await cacheImage(cache, input, workDir, command);
		const exitToken = `unkernel-image-exit:${randomBytes(16).toString("hex")}:`;
		return { path, initrd: makeInitrd(base, launch, exitToken), cached, output: commandOutput(exitToken) };
	} finally {
		if (work) rmSync(work, { recursive: true, force: true });
	}
}
