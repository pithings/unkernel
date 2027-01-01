# Tailscale browser demo

A single-page demo of `@unkernel/tailscale`: log in, list the tailnet,
ping peers with ICMP through the tunnel, and open an SSH shell in the
browser. Also ships a headless Node SSH demo (`test-node.mjs`).

## Build

From the package root (`tailscale-js/`):

```sh
npm install
npm run demo:ssh    # verify the prebuilt ssh-rs wasm shipped by the dependency
npm run demo:build  # esbuild + copy wasm + index.html into demo/dist/
npm run demo        # all of the above, then serve demo/dist/ on :8788
```

`ssh-rs` is a dev dependency installed from
`github:image72/ssh-rs` into `node_modules/ssh-rs`; `demo:ssh` runs the
engine's `check` script there (the package ships `dist/ssh_bg.wasm` and its
compressed variants, so no Rust toolchain is needed to run the demo).
Rebuilding the engine from source lives in the ssh-rs repository.
Standalone users import the same `ssh-rs` module — no path or package-name
change is needed.

## Run the browser demo

Open <http://localhost:8788/> and:

1. Paste a Tailscale auth key (`tskey-…`) into the auth field, or leave it
   empty and open the printed login URL. The key is remembered in
   `localStorage` (`tailscale-js:auth-key`).
2. Optionally set a `controlURL` for a headscale deployment.
3. Click **ping** on a peer to send an ICMP echo and read the RTT.
4. Click **ssh** to open the terminal dialog. The first connection shows
   the host key's SHA-256 fingerprint; only a confirmed key is remembered
   (`tailscale-js:host-key:<host>:<port>`).

Use `localhost`, not `127.0.0.1` — some local proxies intercept the latter.
To serve on another port: `PORT=8790 node demo/serve.mjs`.

## Run the Node SSH demo

`test-node.mjs` connects to an SSH server over plain TCP, no terminal UI:
`onData` (remote PTY stdout) goes to `process.stdout`, keystrokes come from
`process.stdin` raw mode.

```sh
SSH_HOST=100.81.0.11 SSH_USER=me SSH_PASSWORD=… node demo/test-node.mjs
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `SSH_HOST` | `127.0.0.1` | SSH server address |
| `SSH_PORT` | `22` | SSH server port |
| `SSH_USER` | `$USER` | remote account |
| `SSH_PASSWORD` | — (required) | password auth |
| `SSH_HOST_KEY` | — | pinned fingerprint; accepted with or without the `ed25519` suffix |
| `SSH_TRUST_HOST_KEY` | — | `1` accepts any host key (non-interactive) |
| `SSH_COMMAND` | `uname -srm` | command the test script runs |

Without `SSH_HOST_KEY`, the first connection prompts once
(`Trust host key …? [y/N]`) using readline — no shell, works on
Windows/macOS/Linux — then reconnects with the trusted key.

## Tests

From the package root:

```sh
npm test          # 82 node --test cases (crypto, noise, derp, wireguard, tcp-stream)
npm run typecheck # tsc -p .
npm run demo:build
```

One wireguard-go interop test skips when the Go module cache is
unavailable; everything else must pass. The full page is not covered by
automated browser tests — verify login, ping and SSH manually.
