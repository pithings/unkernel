// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Eduardo Tenholder

import type { GuestConnect } from "./http.ts";
import {
	websocketOver,
	sendableCloseCode,
	type GuestWebSocket,
	type WebSocketClose,
	type WebSocketOverOptions,
} from "./ws.ts";

/** Event-based subset of WebSocket. Binary message data is Uint8Array. */
export interface GuestWebSocketEvents
	extends Pick<WebSocket, "addEventListener" | "removeEventListener"> {
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
}

/**
 * Returns immediately; opens asynchronously over the guest transport.
 * Emits open, message, error and close. Errors, including invalid connection
 * arguments, emit error then close. Unlike websocketOver(), drains incoming
 * messages continuously: event listeners do not provide backpressure.
 */
export function websocketEvents(
	connect: GuestConnect,
	url: string | URL,
	options: WebSocketOverOptions = {},
): GuestWebSocketEvents {
	const events = new EventTarget();
	const abort = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, abort.signal])
		: abort.signal;

	let socket: GuestWebSocket | undefined;
	let state: "connecting" | "open" | "closing" | "closed" = "connecting";
	const abnormal: WebSocketClose = {
		code: 1006,
		reason: "",
		wasClean: false,
	};

	const finish = (result: WebSocketClose) => {
		if (state === "closed") return;
		state = "closed";

		if (!result.wasClean) events.dispatchEvent(new Event("error"));

		const event = typeof CloseEvent === "function"
			? new CloseEvent("close", result)
			: Object.assign(new Event("close"), result);
		events.dispatchEvent(event);
	};

	const run = async () => {
		try {
			if (state !== "connecting") return;

			socket = await websocketOver(connect, url, { ...options, signal });
			if (state !== "connecting") {
				socket.close();
				return;
			}

			state = "open";
			events.dispatchEvent(new Event("open"));

			const reader = socket.messages.getReader();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;

					if (state === "open") {
						events.dispatchEvent(new MessageEvent("message", { data: value }));
					}
				}
			} finally {
				reader.releaseLock();
			}

			finish(await socket.closed);
		} catch {
			socket?.close();
			finish(abnormal);
		}
	};

	const channel = Object.assign(events, {
		send(data: string | Uint8Array): void {
			if (state === "connecting") {
				throw new DOMException("WebSocket is not open", "InvalidStateError");
			}
			if (state === "open") {
				void socket!.send(data).catch(() => {
					socket?.close();
					finish(abnormal);
				});
			}
		},

		close(code?: number, reason = ""): void {
			if (code !== undefined && !sendableCloseCode(code)) {
				throw new RangeError("Invalid WebSocket close code");
			}
			if (new TextEncoder().encode(reason).length > 123) {
				throw new SyntaxError("WebSocket close reason exceeds 123 bytes");
			}
			if (state === "closing" || state === "closed") return;

			if (state === "connecting") {
				state = "closing";
				abort.abort();
				queueMicrotask(() => finish(abnormal));
			} else {
				state = "closing";
				socket!.close(code, reason);
			}
		},
	});

	queueMicrotask(() => { void run(); });
	return channel as GuestWebSocketEvents;
}
