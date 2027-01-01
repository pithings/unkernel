// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Minimal IPv4, ICMP and TCP packet helpers built on the packet-level
// TailscaleClient API. No dependencies.

export interface Ipv4PacketOptions {
	src: number;
	dst: number;
	proto: number;
	payload: Uint8Array;
	id?: number;
	ttl?: number;
}

export interface ParsedIpv4 {
	proto: number;
	src: number;
	dst: number;
	payload: Uint8Array;
}

export interface ParsedIcmp {
	type: number;
	code: number;
	id: number;
	seq: number;
	data: Uint8Array;
}

export interface TcpSegmentOptions {
	src: number;
	dst: number;
	sport: number;
	dport: number;
	seq: number;
	ack?: number;
	flags: number;
	payload?: Uint8Array;
	window?: number;
	options?: Uint8Array;
}

export interface ParsedTcp {
	sport: number;
	dport: number;
	seq: number;
	ack: number;
	flags: number;
	window: number;
	payload: Uint8Array;
}

export const TCP = { FIN: 1, SYN: 2, RST: 4, PSH: 8, ACK: 16 } as const;

export const ip4 = (s: string): number => {
	const p = s.split(".").map(Number);
	return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
};

export const ip4str = (n: number): string =>
	[(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

export function checksum(buf: Uint8Array, off = 0, len = buf.length - off): number {
	let sum = 0;
	for (let i = 0; i < len; i += 2) {
		sum += (buf[off + i] << 8) | (buf[off + i + 1] ?? 0);
		if (sum > 0xffff) sum = (sum & 0xffff) + (sum >> 16);
	}
	return ~sum & 0xffff;
}

/** Build an IPv4 packet: 20-byte header + payload. */
export function ipv4Packet({
	src,
	dst,
	proto,
	payload,
	id = (Math.random() * 0xffff) | 0,
	ttl = 64,
}: Ipv4PacketOptions): Uint8Array {
	const total = 20 + payload.length;
	const b = new Uint8Array(total);
	const v = new DataView(b.buffer);
	v.setUint8(0, 0x45); // v4, ihl 5
	v.setUint8(1, 0);
	v.setUint16(2, total);
	v.setUint16(4, id);
	v.setUint16(6, 0);
	v.setUint8(8, ttl);
	v.setUint8(9, proto);
	v.setUint16(10, 0); // checksum, filled below
	v.setUint32(12, src);
	v.setUint32(16, dst);
	v.setUint16(10, checksum(b, 0, 20));
	b.set(payload, 20);
	return b;
}

/** Parse an IPv4 packet header. */
export function parseIPv4(b: Uint8Array): ParsedIpv4 | null {
	if (b.length < 20 || (b[0] >> 4) !== 4) return null;
	const ihl = (b[0] & 0xf) * 4;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	return {
		proto: b[9],
		src: v.getUint32(12),
		dst: v.getUint32(16),
		payload: b.subarray(ihl, v.getUint16(2)),
	};
}

/** ICMP echo request (type 8). */
export function icmpEcho(id: number, seq: number, data = new Uint8Array(0)): Uint8Array {
	const b = new Uint8Array(8 + data.length);
	const v = new DataView(b.buffer);
	v.setUint8(0, 8);
	v.setUint8(1, 0);
	v.setUint16(4, id);
	v.setUint16(6, seq);
	b.set(data, 8);
	v.setUint16(2, checksum(b));
	return b;
}

export function parseICMP(b: Uint8Array): ParsedIcmp | null {
	if (b.length < 8) return null;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	return {
		type: b[0],
		code: b[1],
		id: v.getUint16(4),
		seq: v.getUint16(6),
		data: b.subarray(8),
	};
}

/** TCP segment; options (e.g. MSS on a SYN) is zero-padded to a 32-bit boundary. */
export function tcpSegment({
	src,
	dst,
	sport,
	dport,
	seq,
	ack = 0,
	flags,
	payload = new Uint8Array(0),
	window = 65535,
	options = new Uint8Array(0),
}: TcpSegmentOptions): Uint8Array {
	const off = 5 + Math.ceil(options.length / 4); // data offset in 32-bit words
	const b = new Uint8Array(off * 4 + payload.length);
	const v = new DataView(b.buffer);
	v.setUint16(0, sport);
	v.setUint16(2, dport);
	v.setUint32(4, seq >>> 0);
	v.setUint32(8, ack >>> 0);
	v.setUint8(12, off << 4);
	v.setUint8(13, flags);
	v.setUint16(14, window);
	v.setUint16(16, 0);
	v.setUint16(18, 0);
	b.set(options, 20);
	b.set(payload, off * 4);
	// pseudo-header checksum
	const total = b.length;
	const pseudo = new Uint8Array(12 + total);
	const pv = new DataView(pseudo.buffer);
	pv.setUint32(0, src);
	pv.setUint32(4, dst);
	pv.setUint8(9, 6);
	pv.setUint16(10, total);
	pseudo.set(b, 12);
	v.setUint16(16, checksum(pseudo));
	return b;
}

export function parseTCP(b: Uint8Array): ParsedTcp | null {
	if (b.length < 20) return null;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const off = (b[12] >> 4) * 4;
	return {
		sport: v.getUint16(0),
		dport: v.getUint16(2),
		seq: v.getUint32(4),
		ack: v.getUint32(8),
		flags: b[13],
		window: v.getUint16(14),
		payload: b.subarray(off),
	};
}
