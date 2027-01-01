// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// A minimal reliable TCP client over the packet-level TailscaleClient, so a
// browser can reach a peer's TCP service (the demo uses it for SSH). One
// connection per instance: SYN with MSS, in-order receive with cumulative
// ACKs, a send window with retransmit timers, and FIN/RST teardown.

import { TailscaleClient } from "./client.ts";
import { ip4, ipv4Packet, tcpSegment, TCP, type ParsedTcp } from "./packet.ts";

const MSS = 1220; // fits the 1280-byte tunnel MTU (1220 + 20 TCP + 20 IP + WireGuard/DERP overhead)
// The TCP header's window field is 16 bits; a larger value silently becomes 0.
const WINDOW = 65535;
const CLOSE_TIMEOUT_MS = 5_000;
const RETRANSMIT_MS = [300, 600, 1200, 2400, 4000];
const MAX_RETRANSMITS = 8;

const rand32 = (): number => (Math.random() * 0x100000000) >>> 0;
const mssOption = (mss: number): Uint8Array => new Uint8Array([2, 4, mss >> 8, mss & 0xff]);

export type StreamCloseHandler = (event?: { error?: Error }) => void;

interface Waiter {
	resolve: () => void;
	reject: (error: Error) => void;
}

/**
 * Event hooks shared by the demo: dispose state plus error/end/close
 * callbacks. The Rust SSH engine itself does not require this base class; it
 * keeps the stream's teardown path uniform with the page.
 */
class StreamBase {
	isDisposed = false;
	onError: ((error: Error) => void) | null = null;
	onEnd: (() => void) | null = null;
	onClose: StreamCloseHandler | null = null;

	fireOnClose(event?: { error?: Error }): void {
		this.onClose?.(event);
	}

	dispose(): void {
		this.isDisposed = true;
	}
}

/**
 * One outbound TCP connection carried as IPv4 packets through the tunnel.
 *
 * Construct with the client, the peer's 100.x address and port, then
 * `await open()`. The page's packet handler must pass every matching inbound
 * segment to {@link handle}; received payload is emitted through
 * {@link onTcpData}. SSH runs over this stream as opaque bytes, so the class
 * implements only the TCP features SSH needs: one connection per instance,
 * cumulative ACKs, a send window, retransmits and FIN/RST teardown.
 */
export class TailscaleTcpStream extends StreamBase {
	#client: TailscaleClient;
	#src: number;
	#dst: number;
	#dport: number;
	#sport: number;
	#state: "idle" | "syn-sent" | "established" | "closing" | "closed" = "idle";
	#sndNxt = 0;
	#sndUna = 0;
	#rcvNxt = 0;
	#sendBuf = new Uint8Array(0); // bytes after sndUna not yet acknowledged
	#sndOff = 0; // bytes of sendBuf put on the wire
	#peerWindow = WINDOW;
	#peerMss = MSS;
	#waiter: Waiter | null = null; // resolves when sndUna advances or the state changes
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#closeTimer: ReturnType<typeof setTimeout> | null = null;
	#retryCount = 0;
	#openPromise: Promise<void> | null = null;

	/** Optional packet log used by the demo's TCP traffic panel. */
	trafficLog: ((message: string) => void) | null = null;
	/** In-order payload callback; the SSH bridge pushes these into wasm. */
	onTcpData: ((data: Uint8Array) => void) | null = null;

	/**
	 * @param client connected tailnet client.
	 * @param dstStr peer IPv4 address (`100.x.y.z`).
	 * @param dport destination port (22 for SSH).
	 * @param sport source port; random ephemeral port by default.
	 */
	constructor(client: TailscaleClient, dstStr: string, dport: number, sport?: number) {
		super();
		if (!client.ipv4) throw new Error("tailscale: node has no address yet");
		this.#client = client;
		this.#src = client.ipv4;
		this.#dst = ip4(dstStr);
		this.#dport = dport;
		this.#sport = sport ?? 49152 + ((Math.random() * 16384) | 0);
	}

	get srcPort(): number {
		return this.#sport;
	}

	get dstPort(): number {
		return this.#dport;
	}

	get dstAddr(): number {
		return this.#dst;
	}

	get isClosed(): boolean {
		return this.#state === "closed";
	}

	#send(flags: number, payload = new Uint8Array(0), options?: Uint8Array): void {
		const seg = tcpSegment({
			src: this.#src,
			dst: this.#dst,
			sport: this.#sport,
			dport: this.#dport,
			seq: this.#sndNxt,
			ack: this.#rcvNxt,
			flags,
			payload,
			window: WINDOW,
			options,
		});
		const sent = this.#client.sendPacket(ipv4Packet({ src: this.#src, dst: this.#dst, proto: 6, payload: seg }));
		const hex = payload.length
			? ` hex=${[...payload.slice(0, 64)].map((b) => b.toString(16).padStart(2, "0")).join("")}`
			: "";
		this.trafficLog?.(`tx seq=${this.#sndNxt} ack=${this.#rcvNxt} flags=${flags} len=${payload.length} sent=${sent}${hex}`);
	}

	/**
	 * Open the connection: SYN, SYN-ACK, ACK, with a few retries.
	 *
	 * @returns resolves on `established`, rejects on timeout/reset.
	 */
	open(): Promise<void> {
		if (this.#openPromise) return this.#openPromise;
		const isn = rand32();
		this.#sndNxt = this.#sndUna = isn;
		this.#state = "syn-sent";
		this.#send(TCP.SYN, new Uint8Array(0), mssOption(MSS));
		this.#sndNxt = this.#sndUna = (isn + 1) >>> 0;
		const retries = [1000, 3000, 8000];
		this.#openPromise = new Promise<void>((resolve, reject) => {
			this.#waiter = { resolve: () => resolve(), reject };
			const retry = (n: number): void => {
				if (this.#state !== "syn-sent") return;
				if (n >= retries.length) {
					this.#abort(new Error("TCP connect timed out"));
					return;
				}
				setTimeout(() => {
					if (this.#state !== "syn-sent") return;
					this.#send(TCP.SYN, new Uint8Array(0), mssOption(MSS));
					retry(n + 1);
				}, retries[n]);
			};
			retry(0);
		});
		return this.#openPromise;
	}

	/**
	 * Feed one inbound TCP segment that matches this connection.
	 *
	 * @param seg parsed segment from `parseTCP()`.
	 */
	handle(seg: ParsedTcp): void {
		if (this.#state === "closed") return;
		this.trafficLog?.(`rx seq=${seg.seq} ack=${seg.ack} flags=${seg.flags} len=${seg.payload.length}`);
		if (seg.flags & TCP.RST) {
			this.#abort(new Error("TCP reset by peer"));
			return;
		}

		if (this.#state === "syn-sent") {
			if ((seg.flags & (TCP.SYN | TCP.ACK)) !== (TCP.SYN | TCP.ACK)) return;
			if ((seg.ack >>> 0) !== this.#sndNxt) return;
			this.#rcvNxt = (seg.seq + 1) >>> 0;
			this.#state = "established";
			this.#send(TCP.ACK);
			const w = this.#waiter;
			this.#waiter = null;
			w?.resolve();
			return;
		}
		if (this.#state === "closing") {
			if (seg.flags & TCP.ACK && (seg.ack >>> 0) === this.#sndNxt) {
				this.#state = "closed";
				const w = this.#waiter;
				this.#waiter = null;
				w?.resolve();
				this.#finish();
			}
			return;
		}

		// established
		if (seg.flags & TCP.ACK) {
			const acked = (seg.ack - this.#sndUna) >>> 0;
			if (acked > 0 && acked <= this.#sndOff) {
				this.#sndUna = seg.ack >>> 0;
				this.#sndOff -= acked;
				this.#sendBuf = this.#sendBuf.subarray(acked);
				this.#retryCount = 0;
				const w = this.#waiter;
				this.#waiter = null;
				w?.resolve();
			}
			if (seg.ack === this.#sndUna) this.#peerWindow = seg.window || this.#peerWindow;
		}
		if (seg.payload.length > 0) {
			const ahead = (seg.seq - this.#rcvNxt) >>> 0;
			if (ahead === 0) {
				this.#rcvNxt = (this.#rcvNxt + seg.payload.length) >>> 0;
				this.onTcpData?.(new Uint8Array(seg.payload));
			} // out-of-order: drop; the peer retransmits after our duplicate ACKs
			this.#send(TCP.ACK);
		}
		if (seg.flags & TCP.FIN) {
			this.#rcvNxt = (this.#rcvNxt + 1) >>> 0;
			this.#send(TCP.ACK);
			this.#finish();
		}
		this.#pump();
	}

	#pump(): void {
		if (this.#state !== "established") return;
		while (this.#sndOff < this.#sendBuf.length) {
			const room = Math.max(0, Math.min(this.#peerWindow, WINDOW) - this.#sndOff);
			if (room === 0) break;
			const n = Math.min(room, this.#peerMss, this.#sendBuf.length - this.#sndOff);
			const payload = this.#sendBuf.subarray(this.#sndOff, this.#sndOff + n);
			this.#send(TCP.ACK | TCP.PSH, payload);
			this.#sndNxt = (this.#sndNxt + n) >>> 0;
			this.#sndOff += n;
		}
		this.#scheduleRetry();
	}

	#scheduleRetry(): void {
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		this.#retryTimer = null;
		if (this.#state !== "established" || this.#sndOff === 0) return;
		const ms = RETRANSMIT_MS[Math.min(this.#retryCount, RETRANSMIT_MS.length - 1)];
		this.#retryTimer = setTimeout(() => {
			if (this.#state !== "established" || this.#sndOff === 0) return;
			if (this.#retryCount >= MAX_RETRANSMITS) {
				this.#abort(new Error("TCP retransmit limit"));
				return;
			}
			this.#retryCount++;
			this.#sndNxt = this.#sndUna; // go-back-n
			this.#sndOff = 0;
			this.#pump();
		}, ms);
	}

	/**
	 * Append bytes to the send buffer and wait for them to be acknowledged.
	 *
	 * @param data bytes to send (for example an SSH packet).
	 */
	async write(data: Uint8Array): Promise<void> {
		if (this.#state !== "established") throw new Error("TCP connection is not open");
		const buf = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		const merged = new Uint8Array(this.#sendBuf.length + buf.length);
		merged.set(this.#sendBuf);
		merged.set(buf, this.#sendBuf.length);
		this.#sendBuf = merged;
		this.#pump();
		// Backpressure: wait until this write is acknowledged.
		const base = this.#sndUna;
		const total = this.#sendBuf.length;
		while (this.#state === "established" && ((this.#sndUna - base) >>> 0) < total) {
			await new Promise<void>((resolve, reject) => {
				this.#waiter = { resolve: () => resolve(), reject };
			});
		}
		if (this.#state !== "established" && ((this.#sndUna - base) >>> 0) < total) {
			throw new Error("TCP connection closed");
		}
	}

	/**
	 * Close the connection. A clean close sends FIN and waits (bounded) for the
	 * peer's ACK; passing an error sends RST instead.
	 *
	 * @param error abort reason.
	 */
	async close(error?: Error): Promise<void> {
		if (this.#state === "closed" || this.#state === "closing") return;
		if (error) {
			this.#abort(error);
			return;
		}
		if (this.#state === "established" || this.#state === "syn-sent") {
			if (this.#state === "syn-sent") {
				const waiting = this.#waiter;
				this.#waiter = null;
				waiting?.reject(new Error("TCP connection closed"));
			}
			this.#state = "closing";
			this.#sndNxt = this.#sndUna; // drop anything unacknowledged; SSH is already done
			this.#send(TCP.FIN | TCP.ACK);
			this.#sndNxt = (this.#sndNxt + 1) >>> 0;
			this.#waiter = { resolve: () => {}, reject: () => {} };
			this.#closeTimer = setTimeout(() => {
				this.#closeTimer = null;
				if (this.#state === "closing") {
					this.#state = "closed";
					this.#finish();
				}
			}, CLOSE_TIMEOUT_MS);
		} else {
			this.#state = "closed";
			this.#finish();
		}
	}

	#abort(err: Error): void {
		if (this.#state === "established") this.#send(TCP.RST | TCP.ACK);
		this.#state = "closed";
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		const w = this.#waiter;
		this.#waiter = null;
		w?.reject(err);
		this.onError?.(err);
		this.#finish(err);
	}

	#finish(err?: Error): void {
		if (this.#retryTimer) clearTimeout(this.#retryTimer);
		this.#retryTimer = null;
		if (this.#closeTimer) clearTimeout(this.#closeTimer);
		this.#closeTimer = null;
		this.onEnd?.();
		this.fireOnClose(err ? { error: err } : {});
	}

	/**
	 * Drop the connection without waiting. Safe to call more than once; the
	 * page calls it when discarding a failed SSH attempt.
	 */
	dispose(): void {
		if (!this.isDisposed) {
			try {
				// Do not turn a graceful FIN (closing) into a reset.
				if (this.#state === "established" || this.#state === "syn-sent") this.#send(TCP.RST | TCP.ACK);
			} catch {
				/* tunnel already gone */
			}
			const waiting = this.#waiter;
			this.#waiter = null;
			waiting?.reject(new Error("TCP stream disposed"));
			this.#state = "closed";
			if (this.#retryTimer) clearTimeout(this.#retryTimer);
			if (this.#closeTimer) clearTimeout(this.#closeTimer);
			this.#retryTimer = null;
			this.#closeTimer = null;
		}
		super.dispose();
	}
}
