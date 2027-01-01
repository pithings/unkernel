# AGENTS.md

`@unkernel/tailscale` — a Tailscale node in pure JS, extracted from unkernel's
`js/core/tailscale/`. Packet-level, relay-only (DERP over WebSockets), zero
dependencies.

## Layout

| Path | Covers |
| --- | --- |
| `src/client.ts` | `TailscaleClient`: the public entry. Login, netmap, DERP region selection, packet routing, exit nodes, MagicDNS. Start here. |
| `src/wireguard.ts` | WireGuard device + wireguard-go timers (retransmit, keepalive, handshake). |
| `src/crypto.ts` | blake2s, chacha20-poly1305, xchacha20, x25519. |
| `src/control.ts` | control plane: login, netmap long-poll, state. |
| `src/control-noise.ts` | Noise IK handshake to the control server. |
| `src/control-hpack.ts` / `src/h2.ts` | HTTP/2 + HPACK for control. |
| `src/control-netmap.ts` / `src/control-types.ts` | netmap parsing, key types. |
| `src/derp.ts` | DERP relay client (frames, regions, WebSocket transport). |
| `src/disco.ts` | discovery (ping/pong over DERP). |
| `src/peers.ts` | peer/route table, exit node selection. |
| `src/filter.ts` | netmap packet filter (ACLs). |
| `src/guest.ts` | putting the node's address into a guest OS (unkernel-specific; keep behind `GuestExec`). |
| `src/types.ts` | `NetTunnel` / `NetTunnelConfig` / `TailscaleSpec` — the host-facing abstractions (decoupled from unkernel). |
| `src/bytes.ts` | byte helpers. |
| `src/packet.ts` | IPv4 / ICMP / TCP packet helpers exposed as `@unkernel/tailscale/packet`. |
| `src/tcp-stream.ts` | `TailscaleTcpStream`, one TCP connection over the packet interface, exposed as `@unkernel/tailscale/tcp`. |
| `demo/` | Browser page: login, peers, ICMP ping, and SSH. It imports `@unkernel/tailscale`, `@unkernel/tailscale/packet`, `@unkernel/tailscale/tcp` and `ssh-rs`. |

## Invariants

- **No new runtime dependencies.** The point of this package is zero-dep pure
  JS. Dev-only tooling is fine; nothing may land in `dependencies`. This
  applies to `@unkernel/tailscale`; `ssh-rs` (dev dependency, installed from
  <https://github.com/image72/ssh-rs>) owns its Rust/wasm dependencies.
- **Relay-only.** Do not add UDP/direct paths; browsers have no UDP and that
  constraint shapes the whole design (DERP over WebSocket).
- **`src/types.ts` is the public contract** with a host network stack. Keep it
  stable; it mirrors unkernel's `NetTunnel` so the client drops into a
  NetStack unchanged.
- **Crypto is hand-rolled but spec-bound.** `crypto.ts`, `wireguard.ts`,
  `control-noise.ts` follow the WireGuard/Noise/Tailscale specs; change them
  only against the spec and the tests.
- `guest.ts` is the one unkernel-flavored piece (it configures a guest OS over
  a host `exec`). Keep it behind the `GuestExec` interface so the core client
  stays host-agnostic.

## Testing

- `npm test` runs `node --test test/*.test.ts` (Node 24 runs `.ts` directly).
- `npm run demo:ssh` verifies the prebuilt wasm shipped by the `ssh-rs` dev
  dependency (`npm run check` in `node_modules/ssh-rs`); rebuilding the
  engine from source happens in the ssh-rs repository itself.
  `demo:wasm` is kept as an alias. `npm run demo` builds and serves the page
  on port 8788.
- Unit tests cover crypto, noise, h2/hpack, derp, wireguard, control.
- `tailscale-control.test.ts` also has a **headscale integration** section that
  skips unless a `headscale` binary is present (`$UNKERNEL_HEADSCALE` or
  `vendor/toolchain/headscale/headscale`).
- The kernel-integration tests (`tailscale-live`, `tailscale-guest`,
  `tailscale-exit`) live in the unkernel repo, not here (they boot the wasm
  kernel).

## Syncing with upstream

This is a copy of unkernel's `js/core/tailscale/`. To pull upstream changes:
re-copy `js/core/tailscale/*.ts` into `src/`, then re-apply the `client.ts`
import rewrite (`../net.ts`, `../net-tunnel.ts`, `../devices.ts` → `./types.ts`).
The unit tests mirror unkernel's `test/tailscale-*.test.ts` (minus the
kernel-integration ones).
