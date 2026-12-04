#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Run gl/wasm/test/index.html in headless Chromium against the wasm
// virglrenderer build and exit 0 when the module loaded, the renderer started
// on WebGL2, answered the capability queries, answered a waiting busy wait
// ahead of its fence and parked and answered a second, and served two clients of the inline dialect (index.html says
// what each stage does), and virtio-gpu's capsets have the ids, versions and
// sizes the SDK's device offers before the module is loaded (VIRGL_CAPSETS,
// js/core/gl-gpu.ts, passed to the page), and the capset profile of snapshot
// sessions gives capsets the real ones cover, and a snapshot session's renderer
// state saved into a KWGPU1 blob comes back in another instance (kw_vgpu_save,
// kw_vgpu_restore); 1 otherwise; 2 when it could not run (no build, no
// browser, timeout). Prints the page's JSON result.
//
//   node gl/wasm/test/check.mjs [--out DIR] [--browser BIN] [--gl-flags FLAGS] [--timeout S] [--keep-log] [--glcheck]
//                               [--dump-capsets FILE] [--saved-capsets FILE]
//
//   --out DIR      the build to test (virgl.mjs, virgl.wasm); default
//                  $KW_BUILD/gl-wasm or vendor/build/gl-wasm
//   --browser BIN  default $CHROMIUM or chromium-headless on PATH
//   --gl-flags FLAGS  the browser's WebGL flags, in place of ANGLE on
//                  SwiftShader ("--use-angle=swiftshader --enable-unsafe-swiftshader"),
//                  e.g. "--enable-gpu" for the host's GPU
//   --glcheck      log every GL call that raises an error (index.html?glcheck=1)
//   --keep-log     print the browser's stderr when there is no result
//   --dump-capsets FILE   write this WebGL's capsets, real and profiled
//                  (kw_vgpu_set_profile), to FILE as JSON (hex), for the
//                  profile's values (kw_snap.c) and for --saved-capsets
//   --saved-capsets FILE  a --dump-capsets file of another WebGL: its
//                  profiled capsets must be covered here (kw_vgpu_covers),
//                  i.e. a snapshot session made there could restore here
//
// A small HTTP server on 127.0.0.1 serves the page (/test/) and the build
// (/out/): module scripts and wasm do not load from file:// URLs. The page
// POSTs its result to /result.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const outDir = resolve(opt('--out', join(process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(root, 'vendor/build'), 'gl-wasm')));
const browser = opt('--browser', process.env.CHROMIUM || 'chromium-headless');
const timeout = Number(opt('--timeout', '120')) * 1000;
// The flags of a WebGL2 that works headless here (ANGLE on SwiftShader).
const glFlags = opt('--gl-flags', '--use-angle=swiftshader --enable-unsafe-swiftshader').split(' ').filter(Boolean);
const dumpCapsets = opt('--dump-capsets');
const savedCapsets = opt('--saved-capsets') && resolve(opt('--saved-capsets'));

if (!existsSync(join(outDir, 'virgl.mjs'))) {
  console.error(`no build in ${outDir} (run gl/wasm/build.sh)`);
  process.exit(2);
}
if (savedCapsets && !existsSync(savedCapsets)) {
  console.error(`no ${savedCapsets} (made by --dump-capsets)`);
  process.exit(2);
}

const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
let resolveResult, lastStage = '(none)';
const result = new Promise((r) => { resolveResult = r; });

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/stage') {
    lastStage = '';
    for await (const chunk of req) lastStage += chunk;
    res.end('ok');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/saved-capsets' && savedCapsets) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(await readFile(savedCapsets));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/result') {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end('ok');
    resolveResult(body);
    return;
  }
  const map = [['/test/', here], ['/out/', outDir]];
  for (const [prefix, dir] of map) {
    if (!url.pathname.startsWith(prefix)) continue;
    const rel = normalize(decodeURIComponent(url.pathname.slice(prefix.length)) || 'index.html');
    if (rel.startsWith('..')) break;
    try {
      const data = await readFile(join(dir, rel));
      const ext = rel.slice(rel.lastIndexOf('.'));
      res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      break;
    }
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
// The capsets the SDK's device offers without the module (id:version:size,...).
const { VIRGL_CAPSETS } = await import(join(root, 'js/core/gl-gpu.ts'));
const capsets = VIRGL_CAPSETS.map((c) => `${c.id}:${c.version}:${c.size}`).join(',');
const url = `http://127.0.0.1:${server.address().port}/test/index.html?report=1&capsets=${capsets}${args.includes('--glcheck') ? '&glcheck=1' : ''}${dumpCapsets ? '&dump=1' : ''}${savedCapsets ? '&saved=1' : ''}`;

const chrome = spawn(browser, [
  '--no-sandbox', '--headless', ...glFlags,
  '--no-first-run', '--disable-gpu-sandbox', `--user-data-dir=${join(outDir, 'chromium-profile')}`,
  url,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d; });
const exited = new Promise((r) => chrome.on('exit', (code) => r(code)));
chrome.on('error', (e) => { console.error(`cannot run ${browser}: ${e.message}`); process.exit(2); });

const timer = new Promise((r) => setTimeout(() => r(null), timeout));
const body = await Promise.race([result, timer, exited.then(() => null)]);
chrome.kill('SIGKILL');
server.close();

if (body === null) {
  console.error(`no result from the page within ${timeout / 1000} s (or the browser exited); last stage: ${lastStage}`);
  if (args.includes('--keep-log')) console.error(chromeErr);
  process.exit(2);
}
const res = JSON.parse(body);
if (dumpCapsets && res.dump) {
  await writeFile(dumpCapsets, JSON.stringify({ date: new Date().toISOString().slice(0, 10), ...res.dump }, null, 2) + '\n');
  console.error(`capsets of ${res.dump.webgl} written to ${dumpCapsets}${res.dump.profiled ? '' : ' (real only: the profile stage did not get there)'}`);
}
delete res.dump;
console.log(JSON.stringify(res, (k, v) => (k === 'extensions' ? v.join(' ') : v), 2));
console.log(res.ok ? `PASS: loaded, initialised on WebGL2, answered GET_CAPS2 and GET_CAPSET, answered a busy wait ahead and parked a second, served two inline clients, drove virgl.Renderer, drove virgl.gpu (virtio-gpu), set the capset profile of snapshot sessions${res.profile?.saved ? ` (and covers the one of ${res.profile.saved.from})` : ''}, saved a renderer's guest state and restored it (KWGPU1, ${res.snapshot.save.bytes} bytes)${res.stages.transfer ? '' : ' (the plain TRANSFER_PUT/GET probe failed)'}`
  : `FAIL: ${res.error || 'see stages'}`);
process.exit(res.ok ? 0 : 1);
