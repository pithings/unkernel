// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

import { closeSync, createReadStream, openSync, readSync, statSync } from "node:fs";

export interface FileRange {
	file: string;
	start: number;
	size: number;
}

export interface TarEntry {
	name: string;
	link: string;
	type: string;
	mode: number;
	uid: number;
	gid: number;
	mtime: number;
	major: number;
	minor: number;
	data: FileRange;
	xattrs?: ReadonlyMap<string, Buffer>;
}

export function wholeFile(file: string): FileRange {
	const info = statSync(file);
	if (!info.isFile()) throw new Error(`not a regular file: ${file}`);
	return { file, start: 0, size: info.size };
}

function readAt(fd: number, start: number, size: number): Buffer {
	const bytes = Buffer.allocUnsafe(size);
	let at = 0;
	while (at < size) {
		const n = readSync(fd, bytes, at, size - at, start + at);
		if (n === 0) throw new Error("truncated archive");
		at += n;
	}
	return bytes;
}

export function readMetadata(range: FileRange): Buffer {
	if (range.size > 16 * 1048576) throw new Error("archive metadata exceeds 16 MiB");
	const fd = openSync(range.file, "r");
	try { return readAt(fd, range.start, range.size); }
	finally { closeSync(fd); }
}

export async function* streamRange(range: FileRange): AsyncGenerator<Buffer> {
	if (!range.size) return;
	let remaining = range.size;
	for await (const chunk of createReadStream(range.file, { start: range.start, end: range.start + range.size - 1 })) {
		remaining -= chunk.length;
		yield chunk;
	}
	if (remaining) throw new Error(`truncated archive: ${range.file}`);
}

function string(bytes: Buffer): string {
	const end = bytes.indexOf(0);
	return bytes.toString("utf8", 0, end < 0 ? bytes.length : end);
}

function number(bytes: Buffer): number {
	if (bytes[0]! & 0x80) {
		if (bytes[0] !== 0x80) throw new Error("unsupported negative tar number");
		let value = 0;
		for (const byte of bytes.subarray(1)) value = value * 256 + byte;
		if (Number.isSafeInteger(value)) return value;
	} else {
		const value = string(bytes).trim();
		if (/^[0-7]*$/.test(value)) return value ? parseInt(value, 8) : 0;
	}
	throw new Error("invalid tar number");
}

function pax(data: Buffer): Map<string, Buffer> {
	const result = new Map<string, Buffer>();
	for (let start = 0; start < data.length;) {
		const space = data.indexOf(32, start);
		const length = Number(data.toString("ascii", start, space));
		const end = start + length;
		const equals = data.indexOf(61, space + 1);
		if (space < 0 || !Number.isSafeInteger(length) || end > data.length || equals <= space + 1 || equals >= end - 1 || data[end - 1] !== 10)
			throw new Error("invalid tar PAX record");
		result.set(data.toString("utf8", space + 1, equals), data.subarray(equals + 1, end - 1));
		start = end;
	}
	return result;
}

export function archivePath(name: string): string {
	if (name.startsWith("/") || name.includes("\0") || name.split("/").includes(".."))
		throw new Error(`invalid archive path ${JSON.stringify(name)}`);
	return name.split("/").filter((part) => part && part !== ".").join("/");
}

/** ustar, PAX and GNU long names, as found in Docker save archives and their layers. */
export function* readTar(tar: FileRange): Generator<TarEntry> {
	const fd = openSync(tar.file, "r");
	try { yield* entries(tar, fd); }
	finally { closeSync(fd); }
}

function* entries(tar: FileRange, fd: number): Generator<TarEntry> {
	const global = new Map<string, Buffer>();
	let local = new Map<string, Buffer>();
	for (let pos = 0; pos + 512 <= tar.size;) {
		const header = readAt(fd, tar.start + pos, 512);
		pos += 512;
		if (header.every((byte) => byte === 0)) return;
		let sum = 0;
		for (const [i, byte] of header.entries()) sum += i >= 148 && i < 156 ? 32 : byte;
		if (sum !== number(header.subarray(148, 156))) throw new Error("invalid tar header checksum");
		const type = String.fromCharCode(header[156] || 48);
		const extension = type === "x" || type === "g" || type === "L" || type === "K";
		const attrs = extension ? new Map<string, Buffer>() : new Map([...global, ...local]);
		const text = (key: string) => attrs.get(key)?.toString("utf8");
		const field = (key: string, start: number, end: number) => {
			const value = text(key);
			if (value === undefined || value === "") return number(header.subarray(start, end));
			const n = key === "mtime" ? Math.floor(Number(value)) : Number(value);
			if (!Number.isSafeInteger(n)) throw new Error(`invalid tar ${key}`);
			return n;
		};
		const size = field("size", 124, 136);
		if (size < 0 || size > tar.size - pos) throw new Error("truncated tar entry");
		const data = { file: tar.file, start: tar.start + pos, size };
		pos += Math.ceil(size / 512) * 512;
		if (extension) {
			const bytes = readMetadata(data);
			if (type === "L" || type === "K") local.set(type === "L" ? "path" : "linkpath", Buffer.from(string(bytes)));
			else for (const [key, value] of pax(bytes)) (type === "g" ? global : local).set(key, value);
			continue;
		}
		local = new Map();
		let xattrs: Map<string, Buffer> | undefined;
		for (const [key, value] of attrs) {
			if (key.startsWith("GNU.sparse.")) throw new Error("unsupported sparse tar entry");
			if (key.startsWith("SCHILY.xattr.") || key.startsWith("LIBARCHIVE.xattr.")) (xattrs ??= new Map()).set(key, value);
		}
		const prefix = header.toString("ascii", 257, 263) === "ustar\0" ? string(header.subarray(345, 500)) : "";
		const name = text("path") || [prefix, string(header.subarray(0, 100))].filter(Boolean).join("/");
		yield { name: archivePath(name), link: text("linkpath") ?? string(header.subarray(157, 257)), type, data, xattrs,
			mode: field("mode", 100, 108), uid: field("uid", 108, 116), gid: field("gid", 116, 124),
			mtime: field("mtime", 136, 148), major: field("devmajor", 329, 337), minor: field("devminor", 337, 345) };
	}
	throw new Error("truncated tar archive");
}

type Header = Omit<TarEntry, "data"> & { size: number };

function ustar(entry: Header): Buffer {
	const header = Buffer.alloc(512);
	const field = (value: number, at: number, width: number) => {
		const octal = value.toString(8);
		if (octal.length < width) header.write(octal.padStart(width - 1, "0"), at);
		else {
			for (let i = at + width - 1; i > at; i--, value = Math.floor(value / 256)) header[i] = value % 256;
			if (value) throw new Error(`tar numeric field out of range: ${entry.name}`);
			header[at] = 0x80;
		}
	};
	header.write(entry.name, 0, 100);
	field(entry.mode, 100, 8);
	field(entry.uid, 108, 8);
	field(entry.gid, 116, 8);
	field(entry.size, 124, 12);
	field(entry.mtime, 136, 12);
	header.fill(32, 148, 156);
	header.write(entry.type, 156, 1);
	header.write(entry.link, 157, 100);
	header.write("ustar\0" + "00", 257);
	field(entry.major, 329, 8);
	field(entry.minor, 337, 8);
	field(header.reduce((sum, byte) => sum + byte, 0), 148, 8);
	return header;
}

export const tarPadding = (size: number) => Buffer.alloc(-size & 511);

/** Emit PAX extensions for long names and extended attributes. */
export function* tarHeader(entry: Header): Generator<Buffer> {
	const records: Buffer[] = [];
	const add = (key: string, value: Buffer) => {
		const field = Buffer.from(` ${key}=`);
		const length = field.length + value.length + 1;
		let size = length + 1;
		while (size !== length + String(size).length) size = length + String(size).length;
		records.push(Buffer.from(String(size)), field, value, Buffer.from("\n"));
	};
	if (Buffer.byteLength(entry.name) > 100) add("path", Buffer.from(entry.name));
	if (Buffer.byteLength(entry.link) > 100) add("linkpath", Buffer.from(entry.link));
	if (entry.xattrs) for (const [key, value] of entry.xattrs) add(key, value);
	if (records.length) {
		const data = Buffer.concat(records);
		yield ustar({ ...entry, name: "PaxHeader", link: "", type: "x", size: data.length });
		yield data;
		yield tarPadding(data.length);
	}
	yield ustar(entry);
}
