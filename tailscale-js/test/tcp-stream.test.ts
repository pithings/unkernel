// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The demo's TCP-over-tailnet stream must complete a real handshake.

import assert from "node:assert/strict";
import test from "node:test";
// The demo is plain JS; these shapes are exercised by Node's test runner.
const { TailscaleTcpStream } = await import("../src/tcp-stream.ts");
const { parseIPv4, parseTCP, tcpSegment, TCP, ip4, ipv4Packet } = await import("../src/packet.ts");

const SRC = "100.81.0.19";
const DST = "100.81.0.11";

class FakeClient {
	sent: Uint8Array[] = [];
	ipv4 = ip4(SRC);
	sendPacket(packet: Uint8Array) {
		this.sent.push(packet);
		return true;
	}
}

test("tcp stream handshake accepts the peer's SYN-ACK", async () => {
	const client = new FakeClient();
	const stream = new TailscaleTcpStream(client as any, DST, 22, 49152);
	const opened = stream.open();

	assert.equal(client.sent.length, 1);
	const syn = parseTCP(parseIPv4(client.sent[0]!)!.payload)!;
	assert.equal(syn.flags, TCP.SYN);
	const isn = syn.seq;

	const peerSeq = 0x1000;
	const synAck = ipv4Packet({
		src: ip4(DST), dst: ip4(SRC), proto: 6,
		payload: tcpSegment({
			src: ip4(DST), dst: ip4(SRC), sport: 22, dport: 49152,
			seq: peerSeq, ack: (isn + 1) >>> 0,
			flags: TCP.SYN | TCP.ACK, window: 65535,
		}),
	});
	stream.handle(parseTCP(parseIPv4(synAck)!.payload)!);
	assert.equal((client.sent.at(-1)!.length > 0), true);
	await opened;
	assert.equal(stream.isClosed, false);
});

test("close during SYN-SENT rejects open() instead of waiting for the retry timer", async () => {
	const client = new FakeClient();
	const stream = new TailscaleTcpStream(client as any, DST, 22, 49152);
	const opened = stream.open();
	await stream.close();
	await assert.rejects(opened, /TCP connection closed/);
});

test("dispose during SYN-SENT rejects open()", async () => {
	const client = new FakeClient();
	const stream = new TailscaleTcpStream(client as any, DST, 22, 49152);
	const opened = stream.open();
	stream.dispose();
	await assert.rejects(opened, /TCP stream disposed/);
	assert.equal(stream.isClosed, true);
});

test("dispose after a graceful close does not turn FIN into RST", async () => {
	const client = new FakeClient();
	const stream = new TailscaleTcpStream(client as any, DST, 22, 49152);
	const opened = stream.open();
	const syn = parseTCP(parseIPv4(client.sent[0]!)!.payload)!;
	const peerSeq = 0x2000;
	const synAck = ipv4Packet({
		src: ip4(DST), dst: ip4(SRC), proto: 6,
		payload: tcpSegment({
			src: ip4(DST), dst: ip4(SRC), sport: 22, dport: 49152,
			seq: peerSeq, ack: (syn.seq + 1) >>> 0,
			flags: TCP.SYN | TCP.ACK, window: 65535,
		}),
	});
	stream.handle(parseTCP(parseIPv4(synAck)!.payload)!);
	await opened;
	await stream.close();
	const fin = parseTCP(parseIPv4(client.sent.at(-1)!)!.payload)!;
	assert.equal(fin.flags, (TCP.FIN | TCP.ACK) >>> 0);
	stream.dispose();
	const afterDispose = parseTCP(parseIPv4(client.sent.at(-1)!)!.payload)!;
	assert.equal(afterDispose.flags, (TCP.FIN | TCP.ACK) >>> 0);
});
