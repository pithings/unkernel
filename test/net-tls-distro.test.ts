// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// tlsIntercept() (net-tls.ts) with real guests: the distroless bundle and the
// Alpine and Debian images, on the direct backend. The CA is installed at
// boot (attachGuest), the guest's own clients verify the intercepted
// connections against it, a host TLS server reached through the gateway
// shows its own certificate (passthrough), and a data disk keeps one CA,
// the last one installed. Offline; UNKERNEL_TEST_ONLINE=1 adds the package managers over
// https and a real origin, intercepted and answered by a handler here that fetch()es them.
//
//   node --test test/net-tls-distro.test.ts
//   UNKERNEL_TEST_BASE_KERNEL=path UNKERNEL_TEST_DISTRO_DIR=dir ...   # as test/distro.test.ts
//   UNKERNEL_TEST_ONLINE=1 ...                                        # needs the internet
//
// Skips what is not built (kernel/build.sh base, kernel/build.sh distro).
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { NetStack, createKernel, bundledBoot, createImageFromKwsparse, directBackend, generateTlsCa, tlsIntercept, type NetBackend, type TlsCa } from "../js/node.ts";
import { installScript } from "../js/core/net-tls.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernelFile = path.resolve(process.env.UNKERNEL_TEST_BASE_KERNEL ?? path.join(root, "vendor/build/bundle/unkernel.wasm"));
const kernelBytes = existsSync(kernelFile) ? readFileSync(kernelFile) : undefined;
const module = kernelBytes && await WebAssembly.compile(kernelBytes);
const bundled = module && bundledBoot(module);
const noKernel = !kernelBytes ? `no ${kernelFile} (kernel/build.sh base)` : !bundled?.initrd ? `${kernelFile} has no bundled base initramfs` : false;
const distroDir = path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro"));
const online = process.env.UNKERNEL_TEST_ONLINE === "1";
const tmp = mkdtempSync(path.join(tmpdir(), "unkernel-tls-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const EXEC = { timeout: 600_000 };

function image(name: string): string | undefined {
	const src = path.join(distroDir, `${name}.erofs`);
	if (!existsSync(src)) return undefined;
	const file = path.join(tmp, `${name}.erofs`);
	if (!existsSync(file)) copyFileSync(src, file);
	return file;
}

type Vm = Awaited<ReturnType<typeof createKernel>>;
/** A command in a login shell (/etc/profile.d runs) of the image's user, or root's. */
async function sh(vm: Vm, cmd: string, user?: string): Promise<string> {
	const r = await vm.exec("sh", ["-lc", cmd], { ...EXEC, user });
	assert.equal(r.exitCode, 0, `${cmd}: exit ${r.exitCode}\n${r.stdout}\n${r.stderr}`);
	return r.stdout.trim();
}
async function fails(vm: Vm, cmd: string): Promise<string> {
	const r = await vm.exec("sh", ["-lc", cmd], EXEC);
	assert.notEqual(r.exitCode, 0, `${cmd} should fail: ${r.stdout}`);
	return r.stdout + r.stderr;
}

/** The online tests' handler for a real origin: the host's fetch() of the same URL, redirects passed on as they are. */
async function upstream(req: Request): Promise<Response> {
	const headers = new Headers(req.headers);
	headers.delete("accept-encoding");                   // fetch() asks for the codings it decodes
	const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
	return fetch(req.url, { method: req.method, headers, body, redirect: "manual", signal: req.signal });
}

/** A TLS server on the host's loopback with a certificate of its own CA (the "real" server of a passthrough). */
async function hostServer(t: { after(fn: () => unknown): void }) {
	const own = await generateTlsCa({ extractable: true, id: "host server" });
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", own.key)).toString("base64");
	const srv = tls.createServer({ cert: own.cert, key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` }, (s) => {
		s.once("data", () => s.end("HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nhost server\n"));
		s.on("error", () => {});
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => srv.close());
	return (srv.address() as AddressInfo).port;
}

for (const name of ["alpine", "debian"]) {
	const img = noKernel ? undefined : image(name);
	const skip = noKernel || (!img && `no ${path.join(distroDir, `${name}.erofs`)} (kernel/build.sh distro ${name})`);
	describe(`tlsIntercept in ${name}`, { skip, concurrency: 1 }, () => {
		const boot = async (t: { after(fn: () => unknown): void; diagnostic?(msg: string): void }, intercept: string[], extra: Parameters<typeof createKernel>[0] = {}, more: { ca?: TlsCa; inner?: NetBackend } = {}) => {
			const seen: string[] = [];
			const net = tlsIntercept(more.inner ?? directBackend(), {
				hosts: ["svc.test"],
				intercept,
				ca: more.ca,
				handler: (req) => {
					const u = new URL(req.url);
					if (u.hostname !== "svc.test") return upstream(req);
					seen.push(`${req.method} ${u.pathname} ${req.headers.get("user-agent")}`);
					return new Response(`handler: ${req.method} ${u.pathname}\n`);
				},
				log: () => {},
			});
			// A NetStack of its own for hostLoopback (10.0.2.2 is the host's 127.0.0.1); createKernel finds the backend in it.
			const vm = await createKernel({ kernel: module, distro: img!, memoryMiB: 1024, net: new NetStack({ backend: net, hostLoopback: true }), log: () => {}, ...extra });
			t.after(() => vm.stop({ reason: "test cleanup" }));
			const t0 = performance.now();
			await net.ready;
			t.diagnostic?.(`${name}: armed ${Math.round(performance.now() - t0)} ms after createKernel()`);
			return { vm, net, seen };
		};
		const tool = name === "debian";                      // Debian's image has update-ca-certificates, Alpine's does not
		const stat = "ls -l --full-time /usr/local/share/ca-certificates/unkernel.crt /etc/ssl/certs/ca-certificates.crt 2>/dev/null || ls -le /usr/local/share/ca-certificates/unkernel.crt /etc/ssl/certs/ca-certificates.crt";
		const count = (bundle: string, pem: string) => bundle.split(pem).length - 1;
		const blocks = "grep -c '^# kw-ca: begin' /etc/ssl/certs/ca-certificates.crt || true";
		// OpenSSL finding the CA by the hash links in /etc/ssl/certs alone, as programs with only a CApath do.
		const byHash = (host: string) => `echo | openssl s_client -connect ${host}:443 -servername ${host} -no-CAfile -no-CAstore -CApath /etc/ssl/certs -verify_return_error 2>&1 | grep 'Verify return' || true`;

		test("the CA is installed at boot: one file in /usr/local/share/ca-certificates, one marked block in the system bundle, login shells get the env", async (t) => {
			const { vm, net } = await boot(t, []);
			const pem = (await net.certificate()).trim();
			assert.equal(await sh(vm, "cat /usr/local/share/ca-certificates/unkernel.crt"), pem);
			const bundle = await sh(vm, "cat /etc/ssl/certs/ca-certificates.crt");
			assert.equal(count(bundle, pem), 1, "the bundle has the CA once");
			assert.ok(bundle.split("BEGIN CERTIFICATE").length > 50, "and the image's own CAs");
			assert.equal(await sh(vm, blocks), "1");
			assert.equal(await sh(vm, "echo $NODE_EXTRA_CA_CERTS $REQUESTS_CA_BUNDLE"), "/usr/local/share/ca-certificates/unkernel.crt /etc/ssl/certs/ca-certificates.crt");
			assert.equal(await sh(vm, "command -v update-ca-certificates >/dev/null && echo tool || echo none"), tool ? "tool" : "none");
			// The install never runs the tool: no links of it in /etc/ssl/certs.
			assert.equal(await sh(vm, "ls /etc/ssl/certs/unkernel.pem 2>/dev/null || echo none"), "none");
			// A second install of the same CA (a repeated attach, a restored snapshot) changes nothing.
			const before = await sh(vm, stat, "root");
			assert.match(await sh(vm, installScript(pem), "root"), /kw-ca: ok/);
			assert.equal(await sh(vm, stat, "root"), before);
		});

		test("the image's clients verify the intercepted name against the CA (curl or wget, openssl), also after update-ca-certificates", async (t) => {
			const { vm, net, seen } = await boot(t, []);
			const pem = (await net.certificate()).trim();
			const client = name === "debian" ? "curl -fsS" : "wget -qO-";
			assert.equal(await sh(vm, `${client} https://svc.test/one`), "handler: GET /one");
			if (name === "debian") {
				assert.equal(await sh(vm, "wget -qO- https://svc.test/two"), "handler: GET /two");
				assert.match(await sh(vm, "echo | openssl s_client -connect svc.test:443 -servername svc.test -verify_return_error 2>&1 | grep -E '^issuer=|Verify return'"),
					/issuer=O ?= ?unkernel, CN ?= ?unkernel local CA [^\n]*\nVerify return code: 0 \(ok\)/);
			}
			assert.equal(net.status.intercepted >= 1, true);
			assert.ok(seen.some((s) => s.startsWith("GET /one ")), seen.join("\n"));
			if (tool) {
				// update-ca-certificates run in the guest rebuilds the bundle from the .crt: the CA once, unmarked, and linked.
				await sh(vm, "update-ca-certificates >/dev/null", "root");
				assert.equal(await sh(vm, blocks), "0");
				assert.equal(count(await sh(vm, "cat /etc/ssl/certs/ca-certificates.crt"), pem), 1);
				assert.equal(await sh(vm, `${client} https://svc.test/four`), "handler: GET /four");
				assert.match(await sh(vm, byHash("svc.test")), /Verify return code: 0 \(ok\)/);
				// And the next install of the same CA takes that state as it is.
				const before = await sh(vm, stat, "root");
				assert.match(await sh(vm, installScript(pem), "root"), /kw-ca: ok/);
				assert.equal(await sh(vm, stat, "root"), before);
			}
		});

		test("passthrough: a name not chosen reaches the host's own TLS server with its own certificate", async (t) => {
			const port = await hostServer(t);
			const { vm, net } = await boot(t, ["chosen.example"], {});
			// 10.0.2.2 is the host's loopback (hostLoopback): an address, no SNI match, so it passes through untouched.
			const opts = name === "debian" ? "-k -fsS" : "--no-check-certificate -qO-";
			const cmd = name === "debian" ? `curl ${opts} https://10.0.2.2:${port}/` : `wget ${opts} https://10.0.2.2:${port}/`;
			assert.equal(await sh(vm, cmd), "host server");
			assert.equal(net.status.intercepted, 0);
			if (name === "debian") {
				assert.match(await sh(vm, `echo | openssl s_client -connect 10.0.2.2:${port} -servername unchosen.example 2>/dev/null | grep '^issuer='`), /CN ?= ?unkernel local CA host server/);
			}
		});

		test("a data disk keeps one CA: after two boots with the feature (update-ca-certificates run in between, where the image has it), only the second boot's CA is there and trusted, the first one's is not, and the guest's own writes under /etc/ssl/certs stay", async (t) => {
			const tpl = bundled?.datadisk;
			if (!tpl) return t.skip("the bundle has no data disk template");
			const file = path.join(tmp, `${name}-data.img`);
			rmSync(file, { force: true });
			await createImageFromKwsparse(file, tpl);
			const first = await generateTlsCa({ id: "first boot" });
			{
				const { vm } = await boot(t, [], { disks: [{ kind: "file", path: file }] }, { ca: first });
				await sh(vm, "touch /etc/ssl/certs/kw-probe", "root");
				// The guest (or a package) runs the tool: the first CA in the bundle unmarked, as unkernel.pem and a hash link.
				if (tool) {
					await sh(vm, "update-ca-certificates >/dev/null", "root");
					assert.equal(await sh(vm, "readlink /etc/ssl/certs/unkernel.pem"), "/usr/local/share/ca-certificates/unkernel.crt");
				}
				vm.write("\npoweroff\n");
				assert.equal((await vm.exited).code, 0);
			}
			// The second boot has a new CA; old.test is answered by an interceptor that still signs with the first one
			// (its second host, so that its address is not svc.test's).
			const old = tlsIntercept(directBackend(), { ca: first, install: false, hosts: ["unused.test", "old.test"], handler: () => new Response("old CA\n"), log: () => {} });
			const { vm, net } = await boot(t, [], { disks: [{ kind: "file", path: file }] }, { inner: old });
			const pem = (await net.certificate()).trim();
			assert.equal(await sh(vm, "ls /usr/local/share/ca-certificates"), "unkernel.crt");
			assert.equal(await sh(vm, "cat /usr/local/share/ca-certificates/unkernel.crt"), pem);
			const bundle = await sh(vm, "cat /etc/ssl/certs/ca-certificates.crt");
			assert.equal(count(bundle, pem), 1);
			assert.equal(count(bundle, first.cert.trim()), 0, "the first boot's CA is gone from the bundle");
			assert.equal(await sh(vm, blocks), "1");
			assert.equal(await sh(vm, "ls /etc/ssl/certs/unkernel.pem 2>/dev/null || echo none"), "none");
			const client = tool ? "curl -fsS" : "wget -qO-";
			assert.equal(await sh(vm, `${client} https://svc.test/now`), "handler: GET /now");
			const refused = await fails(vm, `${client} https://old.test/`);
			assert.match(refused, /certificate|verif/i, "refused by the client's verification");
			if (tool) {
				// By hash links alone: the first CA's link leads nowhere, so old.test is refused there too.
				assert.doesNotMatch(await sh(vm, byHash("old.test")), /return code: 0 /);
				// The tool run again: the new CA once and linked, the old one nowhere.
				await sh(vm, "update-ca-certificates >/dev/null", "root");
				const rebuilt = await sh(vm, "cat /etc/ssl/certs/ca-certificates.crt");
				assert.equal(count(rebuilt, pem), 1);
				assert.equal(count(rebuilt, first.cert.trim()), 0);
				assert.match(await sh(vm, byHash("svc.test")), /Verify return code: 0 \(ok\)/);
				assert.doesNotMatch(await sh(vm, byHash("old.test")), /return code: 0 /);
				assert.match(await fails(vm, `${client} https://old.test/`), /certificate|verif/i);
			}
			assert.equal(await sh(vm, "ls /etc/ssl/certs/kw-probe"), "/etc/ssl/certs/kw-probe");
			vm.write("\npoweroff\n");
			assert.equal((await vm.exited).code, 0);
		});

		if (name === "alpine") test("without vsock, net.ready rejects at once and nothing is intercepted", async (t) => {
			const net = tlsIntercept(directBackend(), { hosts: ["svc.test"], handler: () => new Response("unused"), log: () => {} });
			const vm = await createKernel({ kernel: module, distro: img!, memoryMiB: 512, vsock: false, net, log: () => {} });
			t.after(() => vm.stop({ reason: "test cleanup" }));
			await assert.rejects(net.ready, /no vsock/);
			assert.equal(net.status.armed, false);
		});

		test("online: the package manager over https and a real origin, intercepted and fetched by the test's handler", { skip: !online && "UNKERNEL_TEST_ONLINE=1 (needs the internet)" }, async (t) => {
			const mirror = name === "debian" ? "deb.debian.org" : "dl-cdn.alpinelinux.org";
			const { vm, net } = await boot(t, [mirror, "example.com"]);
			if (name === "debian") {
				await sh(vm, "sed -i 's|http://deb.debian.org|https://deb.debian.org|' /etc/apt/sources.list.d/debian.sources", "root");
				await sh(vm, "apt-get update -q >/dev/null && apt-get install -y -q --no-install-recommends hello >/dev/null && hello", "root");
				assert.equal(await sh(vm, "curl -fsS -o /dev/null -w '%{http_code}' https://example.com/"), "200");
				// Node (the kw layer's shim installs it from nodejs.org) trusts the CA through NODE_EXTRA_CA_CERTS only.
				const js = "fetch('https://svc.test/node').then((r) => r.text()).then((t) => console.log(t.trim()), (e) => console.log('ERR', e.cause?.code))";
				assert.equal((await sh(vm, `node -e "${js}" 2>/dev/null | tail -1`)), "handler: GET /node");
				assert.match(await sh(vm, `env -u NODE_EXTRA_CA_CERTS node -e "${js}" | tail -1`), /^ERR (UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
			} else {
				await sh(vm, "apk update -q && apk add -q curl", "root");
				assert.equal(await sh(vm, "curl -fsS -o /dev/null -w '%{http_code}' https://example.com/"), "200");
			}
			assert.ok(net.status.intercepted >= 2);
		});
	});
}
