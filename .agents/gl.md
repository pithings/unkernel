# Guest GL through virgl on WebGL2

The design, what was measured, how to test, and what is open. It is in
unkernel: `createKernel({ gl: true })` in a browser (unkernel, below), the
page's Guest GL option, on by default on Debian (The page, below; web.md,
Guest GL), and with `gpu: true` too a real `/dev/dri` with 3D (The DRM
path, below). The renderer loads on the guest's first GL use (Loading on
first use, below). All
work happens on the `webgl` branch (this worktree). Do not change `main`,
and do not commit until asked.

## Goal

Give guest programs hardware GL in the browser, in place of llvmpipe under
kwemu. The guest runs stock Mesa with the `virgl` driver; the host runs
virglrenderer compiled to wasm against one WebGL2 context.

```
vtest: app -> Mesa virgl (virpipe) -> /tmp/.virgl_test -> kwbox vtest
       -> kwvsock, host CID 2, port 1019 -> VsockHost -> StreamHost
DRM:   app -> Mesa virtio_gpu (virgl) -> /dev/dri/renderD128 -> virtio_gpu
       -> kwvirtio -> VirtioGpu + VirglGpuBackend -> GpuRenderer
both:  -> virglrenderer (wasm) -> WebGL2 (one context, OffscreenCanvas,
       on the thread that owns the VM)
```

Decided, do not reopen without new facts:

- WebGL2, not WebGPU. Zink needs logic ops, transform feedback and
  non-solid fill, which WebGPU lacks; Venus needs host Vulkan 1.1 and
  guest-mappable device memory.
- Two paths on one renderer: vtest (a byte stream, no kernel driver; GL
  clients need `GALLIUM_DRIVER=virpipe`) and virtio-gpu (stock
  `/dev/dri`, nothing set in the guest; The DRM path).
- Browser only. Node has neither WebGL nor WebGPU.
- No window system work here. On the vtest path frames come back by
  readback (vtest transfer); on the DRM path a KMS client's scanout is
  presented from its texture. wland (a Wayland compositor for the page,
  `/workspace/github/pithings/wland`) is a later, separate integration and
  is not a prerequisite.

The guest sees GL 2.1 compatibility (GLSL 1.20) and GLES 3.0 (GLSL ES
3.00): no compute shaders, no texture buffers, no GL 3.3 core;
multisampling up to WebGL2's `MAX_SAMPLES` (4 on SwiftShader) through
renderbuffers, which cannot be sampled (patch 17).

## What exists (2026-11-21)

| Path | What |
| --- | --- |
| `gl/patches/virglrenderer/` | the one series on virglrenderer 1.3.0 (tag commit ca50e00), both builds; see Patches |
| `gl/wasm/` | the wasm module: `build.sh` (emscripten pinned in `pins.sh`; also the `native` build), `kw_virgl.c`/`.h` (C API, GL context hooks, vtest I/O, the virtio-gpu entry `kw_vgpu_*`), `kw_journal.c`/`.h` and `kw_snap.c`/`.h` (snapshot sessions: journals, the capset profile, tables; see Snapshots with live GL state), `kw_gl.js` (GL entry points made from WebGL2), `gl-missing.txt` (the stubs), `epoxy/` (libepoxy stand-in), `post.js` (`Module.virgl`, the page's renderer, `Module.virgl.gpu`); see WebGL2 |
| `gl/wasm/test/check.mjs` | loads the module in headless Chromium: init on WebGL2, caps, busy waits (one answered ahead of its fence, one parked), two inline clients, `Module.virgl.Renderer`, `Module.virgl.gpu` (capset, the capsets' versions and sizes against the SDK's `VIRGL_CAPSETS`, a packed transfer each way, present, a fence), the capset profile of snapshot sessions (a second instance), a snapshot session's renderer state saved and restored (KWGPU1, three more instances) |
| `gl/wasm/test/journal-test.c` | the journal on the host, no GL; see Snapshots with live GL state |
| `gl/wasm/test/snap-test.c`, `host/` | `kw_snap.c`'s save and restore on the host, no GL (`host/`: stand-ins for two headers): a round trip, the restore's refusals, hostile blobs; see Save and restore |
| `gl/bridge/` | `vtest-bridge.c` (vtest socket to WebSocket or byte stream, fd termination) and the page that hosts a renderer: the wasm module or the relay to a native server; `README.md` has the wire dialect and the renderer interface |
| `test/gl/vtest-check.sh` | the check suite on this host; see Testing |
| `test/gl/bridge-check.sh` | the same suite with every byte through the page in headless Chromium; `--wasm` against the wasm renderer |
| `test/gl/kwgl-state.c` | the stale-state check run by `vtest-check.sh state` (surfaceless EGL clients taking turns) |
| `test/gl/kwgl-ubo12.c` | `vtest-check.sh ubo12`: a GLES 3 context, twelve uniform blocks in each stage, each from its own buffer (patch 21) |
| `js/core/gl.ts`, `gl-stream.ts` | the SDK's host side: `createKernel({ gl })`, `GlHost` (`vm.gl`), `StreamHost`; see unkernel |
| `js/core/gl-gpu.ts` | virtio-gpu 3D: `VirglGpuBackend` (device side), `GpuRenderer` (`vm.gl.gpu`); see The DRM path |
| `test/gl/drm-page.js`, `drm.html`, `test/gpu/prime.c`, `test/gpu/window-image.c`, `test/gpu/int-attrib.c`, `test/gpu/msaa.c`, `test/gpu/feedback.c` | `unkernel-check.mjs --drm`: the DRM path in headless Chromium |
| `test/gl-gpu.test.ts` | `VirglGpuBackend` against a fake link: the snapshot blocker, contexts made again after a restore, a GPU snapshot session's records (a create the renderer refused: kept, not made again; a reset forgets answers still to come), `saveState()` and `restoreState()`; `GpuRenderer` against fake renderers: a lost context, stale ids, new renderers, `save()` (fences, busy, reasons) and `restore()`; `VirtioGpu` and `VirtioHost`: the snapshot point's drain, the scanout and the interrupt after a restore; `Kernel.snapshotPoint()` on a kernel without a kernel (its second look at every device, its limits, a stop meanwhile); `prepareGl()`'s session wiring and `dropGl()` on a stub `OffscreenCanvas` (`pnpm test:gl-gpu`) |
| `test/api.test.ts` (GPU snapshot sessions) | the machine's side of `gl: { snapshots: true }` on Node, no WebGL: a fake `GpuBackend` inline, and in worker mode the worker's own device side over a fake `GpuRenderer` on the owner; see The machine (`gl.snapshots`) |
| `test/gl/debian-disk.mjs` | makes the prepared data disk once (Mesa and the test programs installed in Debian's upper layer) |
| `test/gl/unkernel-check.mjs`, `unkernel.html`, `unkernel-page.js` | the whole path in unkernel in headless Chromium; see Testing |
| `test/gl/page-check.mjs` | the page's GL option in headless Chromium (the dev server, the default URL); see The page |
| `guest/base/rootfs/etc/profile.d/kw-gl.sh` | the guest's shells' `GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1` when the command line has `kw.gl=1` and there is no DRM render node |
| `web/` (`config.ts`, `boot.ts` `showGl()`, `scripts/kernel.ts`, `vite.config.ts`) | the page's Guest GL option and how the page gets `virgl.*` (web.md, Guest GL) |
| `test/gl/build-guest-state.sh` | `kwgl-state.c` (or another GL test program, `window-image.c`) for the Debian guest (aarch64 glibc, linked against stand-ins for libEGL, libGLESv2 and libgbm) |
| `vendor/src/virglrenderer-wasm` (gitignored) | the source of both builds: branch `kw-wasm` = 1.3.0 + the series |
| `vendor/build/gl-wasm`, `vendor/build/gl-native` | `virgl.{mjs,wasm}`; `vtest/virgl_test_server` |
| `vendor/build/gl/` | `debian-gl.img` (the prepared disk), `kwgl-state-aarch64`, `vtest-bridge` (`build-guest.sh`) |

`vendor/` is not a record: commit on `kw-wasm` and re-export the series
(`gl/wasm/build.sh` has the command). `build.sh` never re-applies an
existing `kw-wasm`, and compares it with the series patch by patch: it
stops when the branch is the series' first patches without the later ones
(applied before they came; rename the branch to re-apply the series) and
warns when it differs otherwise (commits not exported, a patch changed).

```sh
gl/wasm/build.sh             # toolchain, source, the module (a few min the first time)
gl/wasm/build.sh native      # virgl_test_server of the same source for vtest-check.sh
```

The native build needs (Fedora 44) `libepoxy-devel mesa-libgbm-devel
libdrm-devel mesa-libEGL-devel python3-pyyaml meson ninja`.

## Patches

In order, each with its reason in the commit message:

1. the single GL context mode (Single GL context);
2. the GL blitter's shaders as GLSL ES 3.00 on a GLES 3.0 host: they are
   GLSL ES 3.10, which such a host rejects, and then those blits (3D
   mipmaps, swizzled formats) do nothing;
3. vtest ignores SIGPIPE, so a dead client cannot kill a `--no-fork` server;
4. to 6. emscripten: meson without `-pthread`, Mesa's util, the DRM ioctl
   macros;
7. vtest for an embedder: its own I/O, GL context hooks, backing stores in
   plain memory, the implicit fence counters (`vtest_renderer_fences`);
8. the mixed-attachment probe with a sized format (WebGL rejects unsized
   `GL_RED`, and the pending error then refused every command);
9. sampler view swizzles applied in the shaders on a host without
   `GL_TEXTURE_SWIZZLE_*` (WebGL2), probed at init; the GL blitter takes the
   source format's swizzle into its shader;
10. `VIRGL_RENDERER_COARSE_GL_ERRORS`: GL errors checked once per command
    buffer instead of after each command (glGetError is a round trip in
    WebGL; every command of a buffer is one context's).
11. caps filled on context 0 and the current context forgotten when one is
    created (Measured, the two upstream bugs);
12. a query's state marked pending (`VIRGL_QUERY_STATE_WAIT_HOST`) in its
    buffer when the guest asks for the result: Mesa writes that into memory
    it shares with the host, which the inline dialect does not share, so
    the buffer kept saying DONE from the query's last use, and a read
    before the new result was in returned the old one (Busy waits);
13. vtest shares the renderer: with `VTEST_EXTERNAL_IO` the resource ids
    it hands out start at 0x40000000 (a virtio-gpu guest numbers its own
    from 1, in its command streams), and `vtest_renderer_add_fence()` adds
    an implicit fence for another user, as vtest's write_fence callback
    takes every context 0 fence for one of its own (The DRM path);
14. `PIPE_TEX_WRAP_CLAMP_TO_BORDER` as `GL_CLAMP_TO_EDGE` on a GLES host
    without border clamp (WebGL2 has none): the guest's Mesa offers
    OES_texture_border_clamp whatever the host can do, GTK 4's GL renderer
    samples with it from its first frame, and WebGL's INVALID_ENUM then put
    the context in error, so a GTK 4 window stayed blank; only lookups
    outside a texture differ (its edge texel instead of the border colour).
15. typed vertex inputs and colour outputs on WebGL: vrend declared every
    vertex input and fragment output as a float vector unless `use_integer`
    (by default only an ARM host), and on a host without
    vertex_attrib_binding never filled the vertex elements' integer masks;
    WebGL refuses a draw whose input type differs from its attribute's
    (`glVertexAttribIPointer`; "Vertex shader input type does not match the
    type of the bound vertex attribute") or whose output type differs from
    its colour buffer's. Now the masks are filled at creation and an
    emscripten host uses integer types. Firefox's WebRender draws with
    instanced `ivec4` attributes from its first frame: before, its context
    went into error at that draw, every later submit and transfer of it
    failed (the guest's kernel: `response 0x1200 (command 0x207)` and
    `(command 0x205)`, flooding), and its window stayed fully transparent
    (2026-11-22; `unkernel-check.mjs --drm` step h).
16. integer colour buffers cleared with `glClearBuffer{u,i}v`: a clear of
    every bound colour buffer was one `glClear`, which WebGL refuses for
    an integer buffer ("No defined conversion between clear value and
    attachment format": the context in error), and the per-buffer path
    tested the format of a truth value (`surf && surf->format`), so it
    never took them (step h's RGBA8UI clear).
17. multisample resources as multisample renderbuffers on a GLES host
    without multisample textures (`vrend_state.ms_renderbuffers`; WebGL2
    has renderbuffers with up to `MAX_SAMPLES` samples, no
    `GL_TEXTURE_2D_MULTISAMPLE`): before, no format could be multisampled
    and the texture_multisample cap was off, so the guest's Mesa offered
    no multisampling at all (`GL_MAX_SAMPLES` 1, one sample per format),
    Chromium's ANGLE capped itself at OpenGL ES 2.0 (ES 3.0 needs 4
    samples for every required renderable format) and Chromium, which
    asks for ES 3.0 only, rendered in software (web.md, Wayland desktop,
    Chromium). Formats whose renderbuffer takes `MAX_SAMPLES` samples get
    the multisample bit, the cap is set (Mesa offers multisampling only
    with it), attachments of such a resource are renderbuffer attachments,
    a blit the GL blitter must do (it samples its source) resolves the
    renderbuffer into a single-sample texture first, and the guest gets the
    standard sample positions (WebGL cannot tell them). Such resources can
    be rendered to, cleared and resolved (GLES 3.0 multisample
    renderbuffers, multisampled EGL configs, WebGL's antialias in a guest
    browser), not sampled: the cap also gives a desktop GL 2.1 context
    ARB_texture_multisample, whose `sampler2DMS` does not build on WebGL,
    and the unit stays empty; nor transferred (Mesa resolves first).
    Step m (`test/gpu/msaa.c`, 2026-11-22). The GL blitter's resolve
    path is not reached by any test.
18. a deleted-key marker that no id can equal in `util_hash_table`: its
    keys are ids cast to pointers (object handles, resource and context
    ids), and Mesa's hash table marks a deleted slot with a static
    variable's address, which on wasm32 is a small number (62592 in one
    build), so the object with that handle was never found. Mesa's virgl
    numbers objects from one counter, about one a frame for a KMS client,
    so glmark2-es2-drm's whole run failed in its 31st scene (`Illegal
    surface 62592`, then every draw of the context; 2026-11-22, the full
    run by `unkernel-check.mjs --drm --cmd`, 0 errors since). The marker
    is UINTPTR_MAX, refused as a key.
19. a host GL error drops a call, not the context: both builds set
    `-Dcheck-gl-errors=false`, and without it vrend logs such an error as
    an error (`GL error 0x502 in context N "name": the host dropped a call
    (K so far)`; the first eight, then each time the count doubles; a
    release build does not print warnings) and counts it
    (`vrend_renderer_host_gl_errors()`, `kw_vgpu_gl_errors()`, the SDK's
    `stats.glErrors`). WebGL refuses calls that GLES leaves undefined (a
    texture both sampled and rendered into, a texture of another type than
    its sampler, a vertex buffer too small for a draw), and with the checks
    fatal one such call put the context in error for good (Firefox's window
    went blank). `GL_OUT_OF_MEMORY` still puts the context in error, as do
    vrend's own checks of the guest's commands.
20. textures WebGL refuses kept off used units
    (`vrend_state.strict_texture_units`, an emscripten host): WebGL refuses
    a draw when a texture on the unit of a sampler the program uses is
    attached to the draw framebuffer ("Feedback loop formed between
    Framebuffer and active Texture") or is of another base type (float,
    int, uint) than the sampler ("Mismatch between texture format and
    sampler type"), even when the shader never samples it; GLES leaves only
    what such a sampler returns undefined. Firefox's WebRender does both,
    and Mesa binds its RGBA8 fallback texture to an integer sampler that
    has no complete texture; each such draw was dropped (patch 19). Such a
    unit, and a used sampler with no view (which kept whatever another
    program or sub context left on its unit), now hold no texture: WebGL
    samples an empty unit as an incomplete texture of the sampler's type
    and does not refuse it. A unit is a loop when a level its view may
    sample (the view's levels and the texture's base and max level) is
    attached; the shader info records the integer samplers
    (`samplers_sint_mask`, `samplers_uint_mask`). A stencil-only view is
    uint only where the host samples stencil (`feat_stencil_texturing`;
    not WebGL 2, where it returns depth, float). A unit is looked at again,
    and its real texture comes back, when its view or the program changes,
    when a surface of its view's texture is attached or detached, when
    another view of that texture changes the texture's base or max level,
    and after the GL blitter set them behind the cache (then unknown: the
    loop check takes every level); taking a view away marks its unit too.
    Step t (`test/gpu/feedback.c`): issue #27's three draws, a draw with an
    RGBA8I texture on a `sampler2D` unit and an RGBA8 one on an
    `isampler2D` unit, and two draws that sample after each case (A back
    on its unit once only the framebuffer changed; correctly typed
    textures on the same units). Before the patch (without the sampled
    draws) two calls were dropped and the loop's and the type draw's
    colours were wrong; without the
    dirtying on detach, the sampled draw after the loop read an empty unit
    (2026-11-24). Not handled: a shadow sampler without a depth texture
    (or the reverse), a blit within one image and a vertex buffer too
    small for a draw; WebGL drops such a call (patch 19).
21. the system values as plain uniforms on a host with exactly 12 uniform
    blocks per stage (`vrend_state.plain_sysval_uniforms`, an emscripten
    host; by Niklas Olsson): vrend keeps one block per stage for its
    VirglBlock (clip planes, polygon stipple, `winsys_adjust_y`, the alpha
    reference, the draw id base), so the caps gave the guest 12 blocks
    with the default constant buffer, 11 uniform buffers, and Mesa needs
    12 for GLES 3.0: on WebGL2 over ANGLE's D3D11 backend (Chrome on
    Windows: 12 per stage, 24 combined and bindings) the guest got
    OpenGL ES 2.0. When 24 blocks and bindings fit and the uniform
    component limits keep the GLES 3.0 minimums (1024 vertex, 896
    fragment) after the system values' share (176 components, which the
    caps' constant buffer sizes leave out), the shaders declare them as
    plain uniforms, set per program when they change (the program's
    cookie), and the caps give 13 blocks. SwiftShader has 14 per stage, so
    the patch is off on it; `bridge-check.sh --wasm --ubo 12` has the
    page cap the limits (`?ubo=12`) and `test/gl/kwgl-ubo12.c` (test
    `ubo12`) draws with twelve blocks in each stage, each from its own
    buffer. Without the patch, under the cap: `info` ES 2.0, `ubo12` no
    GLES 3 config; with it the whole suite passes, and `state`'s frames
    equal those of a run without the cap (2026-11-28).
22. `vrend_renderer_context_in_error(ctx_id)`: whether a context error
    stopped a context. The decoder goes on after one and the command
    buffer may still be answered 0, so an embedder that keeps its own
    record of a context (the snapshot journal, Snapshots with live GL
    state) cannot see it otherwise. Since patch 19 a host GL error puts a
    context in error only when it is `GL_OUT_OF_MEMORY`; vrend's own
    checks of the guest's commands (an object or resource the context
    does not have, a bad command buffer) still do.
23. `vrend_renderer_queries_pending(&ctx_id, &handle)`: writes the
    results of the queries a guest waits for (GET_QUERY_RESULT answered
    later, on vrend's waiting list) that are ready, and says whether any is
    still to come, with the context and the handle of the first (the query
    keeps the guest's handle from its CREATE_OBJECT). Without
    `VIRGL_RENDERER_ASYNC_FENCE_CB` vrend checks that list only when a poll
    retires a fence, so with the guest idle and its last fence retired a
    result stays unwritten however long the host waits; a save (Save and
    restore, below) must see it written or refuse.

## Single GL context

`VIRGL_RENDERER_SINGLE_GL_CONTEXT` (vtest: `--single-gl-context` or
`VTEST_SINGLE_GL_CONTEXT`; patch 1) runs every renderer context, sub
context and the GL blitter on the GL context that `vrend_renderer_init`
creates. It lives in `vrend_renderer.c`, not in a winsys, so the web build
gets it with any winsys; the wasm module always sets it. It needs a GLES
host (on desktop GL it warns and keeps one context per sub context) and
ignores `VIRGL_RENDERER_THREAD_SYNC`.

`vrend_state.gl_owner` names the sub context whose state the GL context
holds. Every place that used to make a sub context's GL context current
calls `vrend_single_acquire`, which, when the owner changes:

- ends the old owner's active queries into a fresh GL query object (the
  result adds up, or ORs for boolean queries, the parts), its render
  condition, a running transform feedback, and its clip planes;
- resets to the GL defaults everything any sub context or the blitter
  changes (blend, colour mask, depth, stencil, scissor, cull, polygon
  offset, rasterizer discard, line width, depth clamp, clip control, sample
  mask and shading, program, transform feedback binding);
- emits the new owner's state: framebuffer and VAO bindings, transform
  feedback object, the last rasterizer state it bound (its `hw_rs_state`
  shadows forced), depth and stencil enables and depth function and mask
  from its shadows, colour mask from `hw_blend_state`, blend colour,
  viewports, depth ranges and scissors, sample mask and minimum sample
  shading (new shadows, as these were emitted once and never stored), and
  restarts its queries and render condition; texture units, samplers,
  uniform buffers, stencil functions and blend functions are marked dirty
  for the next draw or clear.

State every user binds before use is left alone: program (bound per draw
and clear), array, element, copy, indirect and uniform buffer bindings,
pixel store (each transfer sets and resets it), front face and primitive
restart (per draw). The blitter enters through
`vrend_renderer_single_enter_blitter` (owner released, defaults, texture
unit 0 with no sampler object, its VAO and buffer bound), and the client is
re-acquired after the blit. A sub context's creation releases the owner
before creating its objects; its destruction ends active transform
feedback and clears `gl_owner`. Fence checks no longer switch to context 0
in this mode (any context serves for sync objects).

Not covered, as no GLES 3.0 host has the feature: a split query used as a
render condition or read through a query buffer object counts only its
last part; transform feedback without TF objects (`transform_feedback2`);
desktop-only state (polygon stipple and clip plane equations in the
compatibility profile, tessellation default levels).

## WebGL2

The module renders through emscripten's WebGL2 bindings. What WebGL2 lacks
is made up at three levels, the shim first:

- `kw_gl.js` (JS library):
  - **Buffer types.** WebGL types a buffer at its first binding: an element
    array buffer can be bound nowhere else but the copy targets, nor the
    other way round, and the GPU cannot copy between the two kinds. Mesa's
    virgl streams vertices and indices through the same buffers, so vrend's
    buffers are never element buffers: binding one to
    `GL_ELEMENT_ARRAY_BUFFER` binds its element twin, made on first use.
    Data calls (`kw_glBufferData` and the rest; `epoxy/gl.h` renames vrend's
    calls) go to the buffer, through a copy target, and to its twin; a GPU
    write (buffer copy, transform feedback) marks the twin stale, and an
    indexed draw reloads a stale twin by reading the buffer back.
  - **Buffer maps.** `glMapBufferRange` is a copy in module memory (filled by
    `getBufferSubData` unless all of it is invalidated), written back by
    `bufferSubData` at unmap or flush: buffer upload and readback,
    stride-0 vertex attributes.
  - **Uniform buffer sizes.** WebGL refuses a draw whose uniform buffer
    range is smaller than its block (`UNIFORM_BLOCK_DATA_SIZE`), which
    desktop drivers allow and vrend passes on as the guest bound it.
    `kw_glBindBufferRange` rounds a uniform range up to 16 bytes (an std140
    block's size is a multiple of 16) and `kw_glBufferData` rounds every
    buffer vrend allocates the same way, so a range short of only its
    trailing padding draws: SuperTuxKart 1.4 (Matrices, 592 bytes in a
    584-byte buffer), whose context otherwise went into error at its first
    3D draw.
  - **Indexed blend and colour mask** on `OES_draw_buffers_indexed`, whose
    GLES name vrend's feature check finds in emscripten's extension list.
  - **Base vertex and base instance draws**:
    `WEBGL_draw_instanced_base_vertex_base_instance` when present (a draft
    extension: Chromium shows it only with `--enable-webgl-draft-extensions`,
    so not here), else every enabled array attribute is pointed that many
    elements further for the draw. Whether the check suite draws with a
    base vertex is not known.
  - `glFramebufferTexture3D(OES)` as `framebufferTextureLayer` (3D mipmaps
    through the blitter), `glGetQueryObjectiv`.
  - **Renderer name**: `glGetString(GL_RENDERER)` answers the unmasked name
    (`WEBGL_debug_renderer_info`) where WebGL says "WebKit WebGL", so the
    guest's renderer string, `virgl (...)` (vrend forwards GL_RENDERER in
    the caps, 63 bytes at most), names the WebGL implementation: here
    `virgl (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)`.
- `epoxy/gl.h`: aliases (`glGetQueryObjecti64v`, `glQueryCounter` and others
  to emscripten's EXT names).
- vrend patches: the sized probe format (8), texture swizzles in the
  shaders (9), coarse error checks (10).

What the suite proved needed, by the error it hit first: the buffer maps
(every buffer upload), the element twins (glmark2's desktop scene binds a
vertex buffer as its index buffer), the swizzles (any RGBX texture),
`framebufferTextureLayer` (3D mipmaps), the clamped inline transfers
(below, Weston). Stale twins and buffer readback through a map ran through
no failing case.

`gl-missing.txt` lists what stays a stub (logs its first call, returns 0).
On a GLES host vrend reaches none of it in the check suite (no stub logged
in any run). What vrend could still reach: `glGetTexImage` and friends are
not called on GLES (vrend reports them missing and reads back only formats
`glReadPixels` can read; Mesa reads the others back through a blit, as the
caps' readback formats tell it), 1D textures (vrend skips them on GLES),
and everything behind features that are off.

Formats: BGRA is stored as RGBA with a red/blue swizzle, as on any GLES
host, which patch 9 makes work in WebGL; frames of BGRA X11 windows and
Weston's BGRA client buffers come out right.

Extensions WebGL2 has but vrend does not see, all unused by the check
suite and left off: `EXT_disjoint_timer_query_webgl2` (vrend looks for
`GL_EXT_disjoint_timer_query`; the entry points are aliased already),
`WEBGL_clip_cull_distance` (the shaders would need
`GL_ANGLE_clip_cull_distance`), `WEBGL_polygon_mode` (vrend has no GLES
polygon mode path), `WEBGL_stencil_texturing` (vrend wants GLES 3.1),
`WEBGL_multi_draw`. `EXT_clip_control`, `EXT_depth_clamp`,
`EXT_polygon_offset_clamp`, `EXT_texture_mirror_clamp_to_edge`,
`EXT_conservative_depth`, `NV_shader_noperspective_interpolation` and
`OES_draw_buffers_indexed` are seen under their GLES names.

Shaders: ANGLE's WebGL validator accepted every shader vrend and its
blitter wrote in the check suite (glmark2's 32 scenes, neverball, Weston,
the state clients); no compile or link failure was logged.

Inline transfers: Mesa's `TRANSFER_GET2` may ask for more than a
resource's backing holds (Weston's 500x400 client asks 819,200 bytes of an
800,000-byte backing); the native server does not check, and the module,
like vtest-bridge, copies what the backing has and pads the reply.

Fences and busy waits: Busy waits, below.

## Busy waits

A fence is a `glFenceSync` plus `glFlush` at submit (the implicit fence of
every `VCMD_SUBMIT_CMD`), retired by polling (`glClientWaitSync`, timeout
0). Without the sync thread vtest's `RESOURCE_BUSY_WAIT` with the wait flag
loops until no client has a fence in flight, and in WebGL a sync object
signals only between tasks, so that loop would never end.

What Mesa's vtest winsys (25.0, 26.2) waits for with the flag: after every
`TRANSFER_GET2` (protocol 2 and later), before it reads its memfd;
`resource_wait` before and after a readback and before mapping a busy
resource; `fence_wait` without a timeout: glFinish, glClientWaitSync,
drisw's swap (it finishes the frame's fence, then copies the back buffer
out with `TRANSFER_GET2` and waits again), the shader link sync; and a
query result read with wait. Without the flag a busy wait is a poll, which
vtest answers as ever.

Where a frame's time goes with vtest's answers (strict, below;
2026-11-21, `bridge-check.sh --wasm es2`, SwiftShader, the counters of
Stats): one parked wait a frame, drisw's fence wait before the readback
(3,052 parks for 3,053 readbacks, 4.5 ms each, 14.0 s of the run's 32.8
s), then 1.1 ms reading back the finished frame, 0.6 ms issuing GL; every
wait right after a readback is answered at once even so (its fence retired
during the park). With that wait answered at once the readback takes 3.3
ms: of the 4.5 ms park about 2.2 ms is the GPU drawing, the rest WebGL
telling late (probably Chromium's GPU process polling fences, and the page
seeing the result only in a later task; not examined) and the polling
(19 polls a park: 16 messages, then 1 ms timeouts).

Why an early answer cannot make the guest read data that is not valid: the
guest shares no memory with the GPU. Every byte it reads comes in a
`TRANSFER_GET2` (inline) or `TRANSFER_GET` (plain) reply, read with
`glReadPixels` or `getBufferSubData` (`kw_gl.js`, buffer maps), which
return only once the commands before them that write those bytes have run;
every byte it writes goes in with `TRANSFER_PUT(2)`, which GL orders after
the commands before it. The one result the host writes outside the command
stream, a query's (at fence retirement, `vrend_check_query`), reads as
pending until it is written (patch 12), and Mesa reads it again until then.
So the answer to a wait decides only timing: how far the guest runs ahead
of the GPU. `busy_wait()` in `kw_virgl.c` answers:

- at once, right after a `TRANSFER_GET(2)` of the same resource with only
  busy waits between: the reply carried the data;
- through vtest when the fences submitted before it have retired;
- at once, ahead of those fences, when the client's last answer ahead has
  retired or a `TRANSFER_GET(2)` of the client has come since (a read that
  waited for the GPU work it reads): a client runs at most one wait ahead
  of the GPU, and one that reads back every frame never parks;
- else it parks until the fences of that earlier answer have retired (the
  page polls `kw_virgl_poll` through a message for the first 16 rounds,
  then 1 ms timeouts), then answers ahead. A program that glFinishes in a
  loop without reading back is held one frame behind the GPU this way.

A parked wait waits for the fences submitted before it, not for all to be
idle, which matters with several clients, whose submissions would
otherwise keep it waiting. `KW_VIRGL_STRICT_WAIT` (`kw_virgl_open`;
`Renderer`'s `strictWaits`, the SDK's `gl.strictWaits`, the page's
`?glwait=strict`, the bridge page's `?wait=strict`, `bridge-check.sh
--strict-waits`) parks every waiting busy wait until the fences submitted
before it have retired, vtest's answer, for comparison.

Not taken: no capability bit makes Mesa skip a wait (the winsys waits
after every `TRANSFER_GET2` from protocol 2 on, drisw's fence wait is
unconditional); Chromium's WebGL `finish()` is a flush and WebGL allows no
`clientWaitSync` timeout but 0, so nothing completes a fence within a task;
prompter wake-ups for parks were left, as parks are rare (188 in the run
below, state and es2, mostly as scenes start, 0.5 s in all).

Measured (2026-11-21, `bridge-check.sh --wasm state es2`, SwiftShader, a
noisy shared host, one run each): state 60 of 60 frames match with either
answer; glmark2-es2 (800x600, 2 s a scene), vtest's answers (the build
before these rules) / these rules: build 121 / 153,
texture 128 / 168, shading 116 / 141, bump 125 / 169, effect2d 126 / 143,
pulsar 123 / 150, desktop 48 / 55, buffer 91 / 93, ideas 64 / 74,
jellyfish 83 / 96, terrain 12 / 12, shadow 92 / 101, refract 31 / 33,
conditionals 123 / 156, function 124 / 155, loop 124 / 147. 3,766
readbacks in the run instead of 3,053: 3.35 ms reading back, 0.61 ms
issuing GL and almost nothing parked per readback; the renderer was busy
about 47% of the run, the rest is the client side (Mesa, the bridge, the
WebSocket carrying 1.2 MB a frame back, Xvfb). Two more pairs, default /
`--strict-waits` alternating, with the host loaded by others (load 6 to
10): 3,447 / 2,500 and 3,114 / 1,954 readbacks in the 32 s of es2; build
142 / 107 and 143 / 86, jellyfish 88 / 76 and 84 / 70.

### Stats

The module counts, over all clients since init (virtio-gpu's commands
too: SUBMIT_3D as a submit, TRANSFER_FROM_HOST_3D as a read,
TRANSFER_TO_HOST_3D as a write; `kw_virgl_stats()`,
`KW_VIRGL_STAT_*` in `kw_virgl.h`; `Renderer.totals()` adds the polls by
message and by timer; the SDK's `vm.gl.stats.renderer`, `VirglTotals`):
commands by kind with the time each took, GL calls included (submits,
reads = readbacks, writes = uploads, others), the waiting busy waits and
how each was answered (`waitsRead`, `waitsDone`, `waitsAhead`, `parks`),
time parked and the longest park, and polls. Two `emscripten_get_now()`
calls a command: cheap enough to leave on (with vtest's answers, es2 ran
within noise of the build without counters: 119 / 121 build, 84 / 83
jellyfish). The page's Guest GL row
(web.md, Guest GL) shows, over the last 2 s with readbacks, readbacks a
second and per readback the time parked, reading back, issuing GL and
uploading, how busy the renderer was, and how the waits were answered; the
bridge page logs the totals when a client closes.

Reading them on a GPU: parked per readback near 0 and `waitsAhead` about
one a frame is the expected state. Parked time with `waitsAhead` low means
waits the rules hold (a client that waits twice without a readback) or
`?glwait=strict`. A high reading-back time is the GPU's frame plus the
copy of the frame out (`glReadPixels` of 800x600 RGBA is 1.9 MB,
synchronous); its lever would be a pixel pack buffer read after a fence,
or not reading back at all (frames to the page's display). A high issuing
time is per-draw cost in emscripten and WebGL (desktop, ideas). A renderer
busy for a small share of the frame interval means the frame time is
outside it: the guest's Mesa under kwemu, kwvsock carrying the frame, Xvfb.

## Measured (2026-11-21, Fedora 44 container, no GPU)

Native: host GL llvmpipe (Mesa 26.2.7), surfaceless EGL, held to GLES 3.0
with 41 extensions that WebGL2 lacks disabled. Browser: headless Chromium,
WebGL 2.0 on ANGLE/SwiftShader (`--use-angle=swiftshader
--enable-unsafe-swiftshader`). Clients: Mesa's virgl driver over vtest
(`GALLIUM_DRIVER=virpipe`) on Xvfb, unmodified.

- The guest side reports GLES 3.0 and GL 2.1 on both renderers.
- **The wasm renderer passes the whole suite** (`bridge-check.sh --wasm`):
  info, es2 and gl (all 16 scenes each), sdl, weston, multi and state, no
  unexpected line in the page's log, frames looked at (every glmark2 scene,
  neverball's menu, Weston with a client, six clients at once). state's 60
  frames equal those of the same clients run alone on a second page; against
  the native multi-context renderer 51 checksums differ, by rounding
  (SwiftShader against llvmpipe; no pixel differs by more than 2%).
- FPS through the same bridge and page, wasm renderer against the relay to
  the native server (shared, noisy host; one run each): glmark2-es2 build
  90 / 115, texture 107 / 136, shading 87 / 105, desktop 37 / 80, ideas 61
  / 111, jellyfish 84 / 117, terrain 12 / 16, shadow 95 / 84, refract 27 /
  24, loop 124 / 122. Most scenes 0.75 to 1.1 of the relay; desktop and
  ideas, with many small draws, about half. Before patch 10, ideas ran at 6
  (three glGetError round trips a draw). Native without the bridge is 2 to 3
  times the relay.
- **One GL context needs state handling.** Every context on one GL context
  with nothing restored passes the screenshot tests with `--fork`, where no
  two clients share a renderer, but with one server process the `state`
  test fails (36 of 44 frames differ, queries count other clients'
  samples). With the single GL context mode all 60 frames match in every
  run; disabling any one part of its restore makes frames differ.
- **Two upstream bugs of a server that all clients share** (unpatched
  1.3.0 with `--no-fork`, any host GL) broke the client that drew last,
  seen as GL_INVALID_FRAMEBUFFER_OPERATION in Weston when a Wayland EGL
  client started: `vrend_renderer_fill_caps` ran its framebuffer probes on
  whichever GL context was current and left framebuffer 0 bound, and
  `vrend_create_context` made the new GL context current while the previous
  client stayed recorded as current. The series fixes both (caps on context
  0; a created context clears the current one). In WebGL the first would
  have drawn into the canvas with no error.
- Those features WebGL2 lacks that Mesa's llvmpipe cannot hide
  (`MESA_EXTENSION_OVERRIDE` disables every always-on extension with any
  one of them) were only testable against the real WebGL2, above.

From the source (1.3.0): GL contexts are created in
`vrend_renderer_create_sub_ctx` and switched through
`vrend_clicbs->make_current`; GL is reached through libepoxy; the vtest
server (`vtest/`) uses fork or threads, unix sockets, memfds and an
eventfd. vtest forks one server process per client unless given
`--no-fork`, also with `--multi-clients`; only `--no-fork` puts several
clients on one renderer, as the page does.

### unkernel (2026-11-21, `unkernel-check.mjs`, headless Chromium 157)

The guest is Debian 13 on the UP kernel (inline; worker mode passes (a)
and (b) the same), 1024 MiB, the prepared disk. The WebGL2 is ANGLE on
SwiftShader (software: every virgl number is a floor for a page with a
GPU). One run each, on the shared host:

- `vm.gl.ready` 0.6 s after the page started (boot, module, forwarder
  linked); `eglinfo -B -p surfaceless` on virgl 1.5 s: `virgl (ANGLE
  (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)`, GLES 3.0 and GL 2.1
  (Mesa 25.0.7).
- `kwgl-state` (7 clients, 8 turns, 64x64): all 60 checksums of the
  interleaved run equal each client's alone in the guest, and equal the
  host's own run of the same clients through `bridge-check.sh --wasm
  state` (x86 Mesa 26.2.7, the same renderer): the pixels are the
  renderer's, whatever carried them. On llvmpipe in the guest 52 of 60
  differ (rounding, as against the native renderer). 3.2 s on virgl, 32.4 s
  on llvmpipe.
- glmark2-es2 under Xvfb at 640x480, 10 s a scene, the same command with
  and without `GALLIUM_DRIVER=virpipe` (FPS from glmark2's mean frame time):

  | Scene | virgl (WebGL2 on SwiftShader) | llvmpipe (in the guest, under kwemu) | Ratio |
  | --- | --- | --- | --- |
  | build | 93.2 | 4.30 | 22x |
  | texture | 98.8 | 4.08 | 24x |
  | shading (phong) | 91.9 | 0.82 | 112x |
  | jellyfish | 69.8 | 0.32 | 218x |
  | desktop | 38.2 | 0.16 | 239x |

  virgl here is as fast as Mesa on this host through the bridge's
  WebSocket to the same renderer (Measured, above: build 90, texture 107,
  jellyfish 84, desktop 37, also 640x480, 2 s a scene): the browser's
  renderer bounds it, not the emulated guest or kwvsock. Each frame comes back to the guest
  by readback and goes to Xvfb by XPutImage, for virgl and llvmpipe alike.
- The prepared disk: 290 MiB used of a 4 GiB sparse image; made in 55 s
  (boot, apt over the direct network, power-off).

## Work packages

1. **Single context, hardened (native).** Done: Single GL context. Check:
   `test/gl/vtest-check.sh --single`.
2. **Emscripten build.** Done: `gl/wasm`. Check: `node gl/wasm/test/check.mjs`.
3. **WebGL2 gaps.** Done for everything the check suite exercises: WebGL2.
   Next, by what real programs would hit: timer queries, clip and cull
   distances, polygon mode through the WEBGL extensions; dEQP and piglit
   (below) would find the rest.
4. **Bridge and browser harness.** Done: `gl/bridge`, `bridge-check.sh`
   (relay or `--wasm`).
5. **unkernel.** Done: unkernel, below. Check: `node test/gl/unkernel-check.mjs`.
   The page's option: done (The page). Check: `node test/gl/page-check.mjs`.
   Next: frames to the page's display under X on kwfb (unverified); Wayland
   clients show on the page through wland (item 6). Busy waits: done (Busy
   waits).
6. **virtio-gpu 3D.** Done: The DRM path, in the page by default (The
   page), the renderer loaded on first use, window images (`image()`) for
   wland's relay mode, which the page uses (web.md, Wayland desktop). Check:
   `node test/gl/unkernel-check.mjs --drm`; the page's Wayland GL windows:
   `node test/wland/page-check.mjs --built --gpu`.

## unkernel

`createKernel({ gl: true })` (js.md, Guest GL; README.md):

- **Host** (`js/core/gl.ts`): on the thread that owns the VM, in both
  modes (vsock is served there: in worker mode the kernel's worker only
  passes packets), `StreamHost` (`js/core/gl-stream.ts`) serves every
  connection to vsock port 1019 from the boot on, and the renderer
  (`GlLoader`: the module imported from `new URL("./virgl.mjs",
  import.meta.url)` of the web entry, dist/virgl.mjs and virgl.wasm copied
  by `pnpm build`, never fetched without `gl`; `Module.virgl.Renderer` on a
  1x1 OffscreenCanvas's WebGL2) is loaded on the guest's first GL use
  (Loading on first use). Node: ignored with a log line (no
  OffscreenCanvas), unless `gl.renderer` gives a renderer object (the
  relay works there).
- **Guest** (`kwbox vtest`, kernel/guest.md): the bridge
  built stream-only, in the base's kw layer (in the bundle, so it always
  matches the SDK that speaks its link; 12 KB of the layer's kwbox,
  RAM-resident for every distro, Alpine included, which cannot use it;
  67 KB as a program of its own). The SDK starts it
  through kwtty as root once the renderer is up (`bridge --link
  vsock:2:1019 --daemon`); it makes `/tmp/.virgl_test` mode 0666 when the
  host sends READY (at once: the renderer is not needed for that), and
  `vm.gl.ready` resolves on its LOG line saying so.
- **Mesa**: not in the image; `apt-get install mesa-utils libegl-mesa0
  libgles2` (surfaceless, about 45 MB download), plus `libgl1-mesa-dri
  libglx-mesa0 xvfb xauth glmark2-es2-x11 glmark2-x11` for X11 (all of it:
  72 packages, 60 MB download, 238 MB installed). Debian trixie's Mesa
  25.0.7 has virpipe. Clients run with `GALLIUM_DRIVER=virpipe
  LIBGL_ALWAYS_SOFTWARE=1`, surfaceless or under Xvfb; without
  `GALLIUM_DRIVER` the same programs run on llvmpipe in the guest.
- **Snapshots**: renderer state is not saved. A restore resets the link
  (GL clients in the guest end); the restored guest's forwarder
  reconnects within a second and the new host's start of it exits 0.
  Verified on Node with the relay renderer (2026-11-21): eglinfo on virgl
  before the snapshot and after the restore, the same forwarder process.
- Alpine's Mesa has no virgl driver: Debian only.

## The DRM path

A real `/dev/dri` now exists: the stock virtio_gpu driver runs over
kwvirtio, a virtio transport whose registers are host imports
(kernel/devices.md), against the SDK's device model
(`js/core/virtio-gpu.ts`, `createKernel({ gpu })`, CLI `--gpu`). With
`gl` too, in a browser, the device has 3D: stock Debian Mesa picks its
`virtio_gpu` (virgl) driver on `renderD128` and `card0` with no
environment variables, and renders through the same wasm renderer and
WebGL2 context as the vtest path (js.md, virtio-gpu 3D, has the SDK side).
The kernel side is the stage 1 driver with nothing added; the base's rc
gives the DRM nodes udev's groups and modes (kernel/guest.md).

- **Discovery**: libdrm's `drmGetDevice2()` takes the platform device
  `kwvirtio.0` without an OF node (bus type platform, name from the
  MODALIAS), and Mesa's loader, finding no PCI ids, takes the driver name
  from DRM_IOCTL_VERSION: "device is not located on the PCI bus", "using
  driver virtio_gpu". GBM, EGL on gbm and surfaceless all find it.
- **Options**: `gl` is the renderer (and the vtest link), `gpu` the device;
  both, where `gl` gets WebGL2: the device offers VIRTIO_GPU_F_VIRGL and
  two capsets, whose contents are read from that WebGL2 context (their
  ids, versions and sizes are constants; Loading on first use). Not CONTEXT_INIT: with it
  the driver makes a file's context only on DRM_IOCTL_VIRTGPU_CONTEXT_INIT
  or first 3D use, and a PRIME import made before that is never attached
  to it (the renderer then refuses transfers of that resource as an
  illegal resource of that context); without it every resource a file
  opens is attached. The driver probes the features and asks for the
  capsets' ids, versions and sizes (GET_CAPSET_INFO) at boot, which the
  device answers without the renderer; a capset's contents (GET_CAPSET)
  are asked by the first `DRM_IOCTL_VIRTGPU_GET_CAPS` (Mesa's screen
  creation) and cached by the kernel per id and version.
- **Renderer front end** (`kw_virgl.c`, `kw_vgpu_*`): the virtio-gpu control
  commands mapped to virglrenderer's API as QEMU's
  `hw/display/virtio-gpu-virgl.c` maps them (context create with flags,
  destroy, attach and detach resource, RESOURCE_CREATE_3D, unref,
  TRANSFER_TO_HOST_3D and FROM_HOST_3D through `transfer_write_iov` and
  `transfer_read_iov`, SUBMIT_3D), plus the capsets
  (`get_cap_set`/`fill_caps`), a format table, fences, `resource_get_info`,
  present and read. Context ids are the guest's plus 0x40000000; resource
  ids are the guest's (they are in its command streams), and vtest's own
  start at 0x40000000 (patch 13), so both paths run at once. 2D (dumb)
  resources stay with the SDK's 2D model.
- **Memory, copies**: the guest's pages are in the kernel's memory, the
  renderer's in its own; no resource is shadowed. No resource gets an
  iovec in the renderer (ATTACH_BACKING stays with the device side), and
  the guest's capsets lose VIRGL_CAP_TRANSFER and VIRGL_CAP_COPY_TRANSFER
  (and COPY_TRANSFER_BOTH_DIRECTIONS, MEMINFO, RESOURCE_LAYOUT), so Mesa
  moves data with the transfer ioctls only: there are no transfers inside
  the command stream (VIRGL_CCMD_TRANSFER3D, COPY_TRANSFER3D: those read
  and write a resource's iovec, which is guest memory in QEMU and would be
  a stale shadow here) and no staging resources. A transfer's bytes are
  packed on the device side (each block row of the box, layer after layer;
  a buffer's range) and the command rewritten to offset 0 and the packed
  strides: an upload is one copy inline (guest pages into the module's
  heap), two in worker mode (pages into a transferred buffer, it into the
  heap); a readback is one copy out of the heap (plus the transfer in
  worker mode) and a row-by-row scatter, so bytes between rows stay the
  guest's. Query results (VIRGL_BIND_CUSTOM buffers) live in host memory
  (vrend's `res->ptr`), which patch 12 marks pending when asked and
  readbacks read.
- **Fences** (`GpuRenderer`): a fenced command's answer is its fence
  signal. Busy waits' reasoning holds (the guest shares no memory with the
  GPU; what it reads comes in a TRANSFER_FROM_HOST_3D answer, read after
  the work before it; queries read pending until written), so the answer
  decides only timing: at once by default, except that after a frame was
  presented (RESOURCE_FLUSH of the scanout) a fenced command waits until
  that frame's work is done, so a KMS client runs at most about a frame
  ahead of the GPU; readbacks at once. `gl.strictWaits`: each once its own
  work is done (QEMU's). Fences are vtest's implicit ones (one sequence on
  the one GL context; `vtest_renderer_add_fence`). Unfenced commands that
  only answer OK are answered by the device at once and posted.
- **Presentation**: a KMS client's framebuffer is a 3D resource; SET_SCANOUT
  of it gives the display its mode with no pixels, RESOURCE_FLUSH blits its
  texture into the renderer's OffscreenCanvas (sized to the scanout;
  `kw_vgpu_present` gives vrend's single GL context up first, as its
  blitter does, so the next command restores the client's state; it is
  `kw_vgpu_blit` with alpha set to 1 after the blit, as the drawing buffer
  has alpha for window images, below) and takes
  it with `transferToImageBitmap()`; `vm.gl.gpu.drawFrame(ctx)` draws that
  into the page's 2D canvas (Display.tsx does, per animation frame, in both
  modes; the renderer is on the page's thread either way). No `readPixels`
  on that path; `vm.frame()` reads the scanout back (screenshots). The
  texture's row k is the picture's row k (from the top, as the guest lays
  it out), or for a VIRGL_RESOURCE_Y_0_TOP resource its row height - 1 - k
  (vrend inverts transfers of such a resource); the blit flips the first
  kind.
  Page flips are paced by virtio-gpu's emulated vblank (60 Hz).
- **Display size**: the connector's preferred (and only) mode is the
  display option's size (the page: its Display window's box), from the device's EDID.
  `vm.updateDisplaySize()` (the page calls it 300 ms after that box last
  changed) gives a running guest a hotplug with the new mode
  (kernel/devices.md, js.md); the display and the page's canvas follow
  the mode a client sets, never the size asked. Who switches: KMS
  clients that read netlink uevents themselves (`test/gpu/kms-hotplug.c`);
  kmscube and glmark2-es2-drm at their next start; X only by `xrandr`
  (a plain `xrandr` probes, then `xrandr --output Virtual-1 --auto`; a
  bare `--auto` turned the output off, 2026-11-22), since its modesetting
  driver hears hotplugs from udev, which the guest has not: the X + glamor
  app (`apps/xkms.ts`) runs a follower (perl on netlink, then those two). No fbdev
  emulation on DRM (DRM_FBDEV_EMULATION is off); kwfb takes a new size at
  its next first open.
- **dmabuf**: PRIME export and import between openers of the device is the
  stock driver's self-import (no vmap); `DRM_IOCTL_VIRTGPU_RESOURCE_INFO`
  gives the resource id, `vm.gl.gpu.texture(id)` its `WebGLTexture` in
  the renderer's context, and `vm.gl.gpu.image(id, opts)` its picture as
  an ImageBitmap for a compositor on the page (textures do not cross WebGL
  contexts, images do; js.md). The page's Wayland desktop shows GL
  clients that way: wland's relay (`--dmabuf virtgpu`) names each client
  buffer by its resource, and the page's `gpu.resolve()` is `image()`
  (web.md, Wayland desktop, which has what Mesa picks and the numbers).
  Host code can also fill a guest resource: `vm.gl.gpu.write(id, box,
  fill)` is a TRANSFER_TO_HOST_3D in no guest context (vrend's context 0)
  with host bytes, after the commands before it; guest VA-API's exported
  surfaces are filled that way (va.md, Zero-copy output). `vm.gl.gpu.video(id,
  frame, w, h)` draws a VideoFrame into such a texture on the GPU instead
  (texSubImage2D on the renderer's context, its state restored: a BGRX
  resource is RGBA8 texels in RGBA order here, as transfers swizzle), for
  guest VA-API's video processing.
- **Window images** (`image()`): `kw_vgpu_blit` (inside the module, as
  present: vrend's state handled the same way) copies the resource's
  rectangle into the drawing buffer, sized to it, and
  `transferToImageBitmap()` takes it: no readback. Row 0 is the picture's
  top row as the guest lays it out (Y_0_TOP or not, as present), or its
  last with `flipY` (wland's y_invert flag, which the resolver honours);
  colour and alpha go as the client rendered them, so a Wayland client's
  premultiplied ARGB stays premultiplied (what a premultipliedAlpha drawing
  buffer and drawImage() of an ImageBitmap take), and `opaque` (by default
  for a format without alpha; the resolver passes it for XR24 and XB24)
  sets alpha to 1 after the blit (an X format's fourth byte is whatever
  the texel holds: blitted raw it showed). For that the renderer's WebGL2
  context has `alpha: true` (premultiplied, no preserveDrawingBuffer);
  with `alpha: false` every image was opaque. Chosen over a second canvas
  (a context has one) and readback (the point); the cost is a clear of the
  alpha channel per presented frame. Every blit starts with a full clear:
  WebGL clears a drawing buffer lazily before the first draw or clear
  after it was taken or resized, a blit does not trigger that, and
  Chromium folds it into the next clear, so the masked alpha clear wiped
  the blitted colour (opaque black images, and black scanout frames right
  after an image) until the blit came after a clear. The drawing buffer is
  resized to each image and back by the next present; nothing is lost, as
  each present blits the whole scanout and its frame is already an
  ImageBitmap (about 1.4 ms per resize on SwiftShader, below). A module
  without `blit` keeps `alpha: false`, and `image()` gives null. Each blit
  ends by clearing pending GL errors (logged as `kw_virgl: blit of
  resource N: GL error ...`): with errors checked once per command buffer
  (patch 10) one left there, or by a transfer, which vrend does not check,
  was charged to the next client's command buffer (counted and logged as
  that context's, patch 19).
- **Snapshots**: refused while any 3D resource exists or a context has
  submitted commands (its objects, shaders, states, sub contexts, live
  only in the renderer), before the guest parks; the page says a program
  is using the GPU. A context that never submitted, with no resource
  attached (none exists), is let through: a Wayland relay that imported
  clients' buffers and closed them keeps such a context for its DRM file.
  The renderer loses only its id; the restored guest's kernel still has
  it, and the device side makes it again (CTX_CREATE, no debug name) on
  the first command that names a context it did not see made. Without
  that, a transfer through the old context after the restore failed in
  the renderer while the guest saw no error (`--snapshot`, checked both
  ways, 2026-11-22).
- **GPU snapshot sessions** save them instead (opt-in: `snapshots` on
  `VirglGpuBackend` and on `GpuRendererOptions`; without it nothing here
  changes and no record is kept). Each module instance gets the capset
  profile before its first capset (`gpu.setProfile(1)`, also for a new
  renderer after a loss; a module that refuses gives no renderer).
  `blocker()` leaves contexts and resources to the renderer, whose save
  refuses what it cannot keep (Snapshots with live GL state). The device
  side keeps each context's CTX_CREATE and each 3D resource's
  RESOURCE_CREATE_3D as the guest sent them, the attachments (an unref
  detaches from every context, as in vrend), the backing pages and the
  last SET_SCANOUT the renderer got: `VirglDeviceState` (commands in
  base64), saved in `DeviceSnapshots.gpu.virgl`. `saveState()` gives it
  with the renderer's KWGPU1 blob (`GpuLink.save()`), the snapshot's `gpu`
  bytes; null while the renderer was never loaded. A create the renderer
  refused (an answer other than 0; the guest's kernel only logs
  `response 0x1200` and keeps the id) is kept with `refused: true`: the
  device sends a session's CTX_CREATE and RESOURCE_CREATE_3D with
  `GpuLink.call()`, even unfenced ones (the guest still gets OK at once),
  and `saveState()` waits for those answers after the renderer's save; a
  device reset forgets the ones still to come with the records they would
  mark, so a later save does not wait for an answer that may never come.
  `GpuRenderer.save()` waits, up to 2 s, until the queued commands have
  run, no fenced answer is held and a fence put after them has retired
  (an outstanding fence would never retire in the restored renderer); a
  -16 from the module is asked again from a later task within the same
  wait (a query result WebGL gives from a later task), any other code
  rejects at once. The error carries the module's stderr line and the
  code (`gpu save: context 1 has an active query (-16 EBUSY)`): gl.ts's
  printErr also calls the core's `stderr` listener, which save and restore
  set while they call the module. A module call that throws (an abort,
  out of memory) rejects the same way: `gpu save: <message>`, or a
  `GpuRestoreError` whose reason is the message.
  A session whose renderer failed, to load or to restore, has nothing to
  save the guest's 3D state with: there `blocker()` names resources and
  submitted contexts as without a session, with the cause
  (`virtio-gpu resources (a GPU snapshot session cannot save them: no 3D
  renderer: ...)`), and `saveState()` rejects with the same text rather
  than give a snapshot without them.
  A restore (`restoreState()`, into a new device before its guest
  resumes) first checks the records as the device checks the guest's
  commands: ids, each command's type and length, backing inside the
  guest's memory, and the scanout on scanout 0 with a rectangle inside a
  saved texture (the renderer sizes its canvas to it). Then it starts the
  renderer and makes, through the link, each saved context (its saved
  bytes, the fence flag cleared), each resource, each attachment and the
  scanout, each answered OK, then `GpuRenderer.restore()` hands the module
  the blob; guest commands that come meanwhile go after it. A context or
  resource saved as refused keeps its record and is not made, nor
  attached (the blob has nothing of it), so the guest's later commands on
  it fail as they did before the snapshot; any other record the renderer
  refuses, or the module finds that the blob does not have, rejects the
  restore. Any failure is a `GpuRestoreError` with the reason (a renderer
  that did not load: its load's error). One that fails after the
  module's checks leaves the renderer half restored, so a renderer takes
  `restore()` once, the device fails
  every later 3D command, and the caller ends the instance and boots
  fresh. After a restore the renderer presents the scanout once (the
  guest may not flush it again for a long time), and the contexts the
  blob replayed count as submitted (stale after a context loss, not made
  again empty). The machine's side (the option, the snapshot point, the
  boot order, worker mode): Snapshots with live GL state, The machine.
- WebGL warnings in the page's console when the renderer loads (any
  client's first GL use; 2026-11-22, SwiftShader): about 50 `texImage2D:
  invalid internalformat` / `invalid format` and one `texParameter:
  invalid parameter name` are vrend's probes, not errors: its format table
  (`vrend_formats.c`, a 32x32 `glTexImage2D` of each format; the ones
  WebGL refuses are left out of the caps, so the guest is never offered
  them; fewer on a GPU with more WebGL extensions) and the
  `GL_TEXTURE_SWIZZLE_R` probe of patch 9.
- Not done: blob resources and host-visible memory (no coherent buffer
  maps), Venus, dumb buffers used by 3D contexts, the cursor plane (taken
  and ignored). On
  SMP only a short check: `page-check.mjs --cpus 0` (the page's default, 4
  CPUs, worker mode; 2026-11-21) ran `eglinfo -B -p gbm` on virgl and
  kmscube at 55 to 57 fps; the 2D device: `test/gpu/check.mjs --cpus 2`.
- Guest notes: kmscube
  and glmark2-es2-drm stop at the first byte or EOF on stdin, so give them
  a stdin that stays open (`mkfifo /tmp/h; exec 3<>/tmp/h; kmscube <&3`).
  glmark2-es2-drm 2023.01 draws at the mode's size and never makes its
  window when `-s` equals the mode or with `--fullscreen` (a size check in
  its CanvasGeneric), and its first config is RGB565, which its
  drmModeAddFB(24, 32) refuses: run it without `-s` and with
  `--visual-config red=8:green=8:blue=8:alpha=0`. The kernel refuses
  strides in a TRANSFER_TO_HOST of a resource that is not a blob (Mesa
  sends none; the host takes the level's).

### Measured (2026-11-21, `unkernel-check.mjs --drm`, headless Chromium 157)

Debian 13 on the UP kernel with kwvirtio (the default bundle), 1024
MiB, display 640x480 (60 Hz), the prepared disk, WebGL2 on ANGLE/
SwiftShader (software: a floor); one run each on a shared host.

- No GL variables: `eglinfo -B -p gbm` and `-p surfaceless`: `virgl (ANGLE
  (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)`, OpenGL ES 3.0 Mesa
  25.0.7; libdrm's `drmdevice`: bus type platform, name `kwvirtio`, nodes
  card0 and renderD128.
- kmscube (600 frames): 59.9 to 60.0 fps, the vblank timer's rate; 601
  presents, about 600 drawn into the page's canvas; three frames sampled
  from the canvas (4096+ colours, the cube) equal the scanout read back in
  the same task pixel for pixel, inline and in worker mode.
- glmark2-es2 at 640x480, 5 s a scene, the DRM path (glmark2-es2-drm, which
  swaps in mailbox mode: frames render as fast as they can, at most 60 a
  second are flipped) against the vtest path (glmark2-es2 under Xvfb with
  virpipe, each frame read back and put to Xvfb), FPS from the mean frame
  time:

  | Scene | DRM | vtest | DRM, `--off-screen` | vtest, `--off-screen` |
  | --- | --- | --- | --- | --- |
  | build | 541 | 121 | 781 | 488 |
  | texture | 649 | 132 | 1333 | 646 |
  | shading (phong) | 309 | 111 | 403 | 318 |

  Off screen (nothing presented or read back) the DRM path is 1.3 to 2.1
  times the vtest link: the same renderer, without vtest-bridge, kwvsock
  and the inline transfers in the stream.
- kwgl-state's 60 frames on the DRM path (surfaceless EGL on the render
  node, its occlusion query included): all equal each client alone and
  the same clients on the vtest path; 3.3 s against 3.0 s.
- PRIME (`test/gpu/prime.c` as the default user): exporter and importer
  name the same resource; `vm.gl.gpu.texture()` finds its 64x64 texture
  with the importer's upload in it.
- Window images (2026-11-22, step g, inline and worker mode):
  `window-image.c`'s GBM window surfaces on Mesa's virgl are B8G8R8A8
  (ARGB8888) and B8G8R8X8 (XRGB8888), neither Y_0_TOP; Debian's Mesa has
  no EGL config for ABGR8888 or XBGR8888 on GBM. Every image (default,
  `opaque` as the fourcc says, `flipY`, a cropped quadrant) composited over
  black and white is exact: premultiplied translucency, X opaque, the top
  row at the top. kmscube's frames, drawn plain and over white, equal the
  scanout read back while images are taken between presents. Per image
  (image(), drawImage() into a 2D canvas, close(); 100 in a row, the GPU
  waited for at the end): 800x600 7.0 ms, 1920x1080 28.5 ms (without the
  drawImage 6.9 and 26.4); alternating the two sizes (a resize each) 19.3
  ms; with the scanout at 640x480 between them about 10 ms for a 64x48,
  a 1920x1080 and a 64x48. Nearly all of it is `transferToImageBitmap()`
  waiting for SwiftShader's blit: a plain WebGL2 OffscreenCanvas doing a
  clear, a blit of a texture of that size and the transfer takes the
  same (6.6, 26.3 ms), while its clear and transfer alone take 1.1 and
  4.3 ms. readPixels of the same textures is 0.7 and 2.6 to 4.0 ms
  here (SwiftShader's blit is slow, its readback a copy); on a GPU the
  blit is the cheap side. Not measured on a GPU.

## Loading on first use

The renderer (module and WebGL2 context) is loaded on the guest's first GL
use, not at boot (`GlLoader`, gl.ts): the first vtest client (an OPEN on
the forwarder's link: `LazyVtestRenderer` notes it and holds its bytes,
and StreamHost reads no more of the link meanwhile, so vsock credit holds
the forwarder), or virtio-gpu's first GET_CAPSET or 3D command (3D resource, submit;
`VirglGpuBackend` calls `GpuLink.start()`, in worker mode the message
`gpu-start`). A 2D client never loads it: with virgl the driver makes a
DRM file's context at its first dumb buffer too (CTX_CREATE, then
CTX_ATTACH_RESOURCE of each 2D resource it opens, CTX_DETACH and
CTX_DESTROY at the exit; no 3D resource), so before the load CTX_CREATE
is held (`#pending`) and made in the renderer when it loads, before the
command that loads it; attach and detach of a 2D resource, the destroy of
a context the renderer never got, and SET_SCANOUT 0 and RESOURCE_FLUSH
before any 3D use are answered without it (`test/gl-gpu.test.ts`; the
page check's case R, `kms-hotplug`). Commands
wait meanwhile: GET_CAPSET for the capsets, a 3D transfer for the format
table, and sends after a waiting one queue behind it. `gl.eager` loads it
before the boot instead (the page's `?glload=eager`).

- **Capset info without the module**: GET_CAPSET_INFO is answered from
  `VIRGL_CAPSETS` (gl-gpu.ts): VIRGL (1) version 1, 308 bytes, VIRGL2 (2)
  version 2, 1408 bytes, which are virglrenderer's constants
  (`VREND_CAPSET_*_MAX_VERSION`, `sizeof(struct virgl_caps_v1/v2)`;
  `virgl_renderer_get_cap_set()` "may be called before
  virgl_renderer_init"). Kept in step three ways: `kw_virgl.h` has the
  same numbers and `kw_virgl.c` `_Static_assert`s the sizes against
  virglrenderer's structs (a virglrenderer whose caps grew fails to build);
  `gl/wasm/test/check.mjs` checks the module's capsets against the SDK's
  table; `GpuRenderer` checks them when it loads the module and refuses a
  mismatch (no 3D, logged) rather than give a capset of another size than
  the driver cached.
- **Before the boot**: only a WebGL2 context is made and dropped
  (`probeWebGl2()`, `WEBGL_lose_context`; 5 to 6 ms in headless Chromium on
  SwiftShader), so that a browser without one gets the 2D device instead
  of a 3D one that fails at first use; a restore skips it (the snapshot's
  negotiated features decide).
- **The kernel's wait**: the first GET_CAPS waits for the load. Upstream
  waits 5 s and then gives -EBUSY, which Mesa takes for no caps (software
  rendering), although the answer comes later and serves every later
  client; kernel patch 0048 waits 30 s, killably. With `virgl.mjs` held 8 s
  (`unkernel-check.mjs --drm --gl-delay 8`) the first `eglinfo -B -p gbm`
  took 9.6 s and got virgl.
- **Failure**: if the module or the WebGL2 context fails at first use,
  every 3D command is answered ERR_UNSPEC (the kernel logs `response
  0x1200 (command 0x...)`), GET_CAPSET included, which the driver caches as
  a zeroed capset (it copies the reply's data whatever its type). Debian's
  Mesa 25.0.7 then gets no virgl screen and EGL falls back by itself
  (`libEGL warning: egl: failed to create dri2 screen` on surfaceless):
  `eglinfo -B -p gbm` and `-p surfaceless` report llvmpipe (LLVM 19.1.7,
  GLES 3.2), kmscube runs on llvmpipe with dumb buffers (17 to 18 fps),
  and a dumb-buffer KMS client (`test/gpu/kms-dumb.c`) works; vtest
  clients are closed (their socket ends). With no WebGL2 context at the
  probe the device is 2D (`-virgl`, 0 cap sets) and Mesa uses kms_swrast
  and llvmpipe from the start, without kernel errors. `ready` rejects then
  (the page's row says why). Checked 2026-11-21, `unkernel-check.mjs --drm
  --fail --glfail module` and `--fail --gl-flags "--disable-gpu
  --disable-software-rasterizer"` (the flags that make headless
  Chromium 157 give no WebGL2 context; `--disable-webgl` does not).
- **Snapshots**: the device offers the same features and capsets whether
  the renderer was loaded or not, so a session's device set does not
  depend on it; a guest that never used GL resumes as before, and loads
  the renderer on its next first use. A guest's kernel keeps the capset
  contents it cached, read from the WebGL2 of the page that saved it.

Measured (2026-11-21, `unkernel-check.mjs --drm --skip a,b,c,d,e`, inline
mode, the module from 127.0.0.1, SwiftShader, 5 boots each, medians):
`createKernel()` resolved after 98 ms lazily and 179 ms eagerly,
`vm.gl.ready` (the guest's forwarder linked) after 512 / 604 ms, the
first exec after 588 / 688 ms; the load itself took 105 to 231 ms (fetch,
compile, WebGL2 context, renderer init) and 80 to 100 ms on first use.
Over a network the fetch dominates: `virgl.wasm` is 155 KB brotli
(184 KB gzip), `virgl.mjs` 30 KB gzip.

## Context loss

The browser may drop the renderer's WebGL2 context: a GPU reset or driver
crash, the GPU process ended (WebKit marks every context of a GPU process
that went away lost, jetsam included; Chrome after a GPU process crash),
memory pressure, more than 16 contexts (the oldest goes; 4 in a worker),
`WEBGL_lose_context`. Every object the guest made lives only in that
context and the module instance that used it, so it cannot be had back.
Decided: a new renderer for new programs (level 1, below); nothing tells
the guest, and nothing is replayed.

What the guest can do about it (sources read 2026-11-22):

- Mesa 25.0.7's virgl keeps nothing to replay (objects are encoded into
  command buffers and forgotten), sets neither `get_device_reset_status`
  nor `set_device_reset_callback` (`src/gallium/drivers/virgl`; its only
  robustness cap is `robust_buffer_access_behavior`), so
  `glGetGraphicsResetStatus` never reports a reset on virgl and
  GL_KHR_robustness clients (Chromium, Firefox, GTK) never recreate their
  contexts for it. Its DRM winsys ignores failures: an EXECBUFFER error is
  a debug print ("got error from kernel - expect bad rendering"), the
  transfer ioctls' results are dropped.
- The kernel driver: an error answer is a rate-limited `response 0x1200
  (command 0x...)`, the fence is signalled all the same, and the ioctl
  returned long before. Nothing in the tree acts on
  VIRTIO_CONFIG_S_NEEDS_RESET (only its define); `config_changed` handles
  only VIRTIO_GPU_EVENT_DISPLAY; the PM restore path makes only non-virgl
  objects again (`virtio_gpu_object_restore_all`: "store non-virgl object
  ... to the restore list"), and hibernation is refused with virgl ("S4 not
  allowed when VIRGL is enabled"). So no device-side signal makes the guest
  notice, let alone rebuild.

Levels: (1) a new renderer that new programs use: done. (2) Making the
guest notice would take a kernel change: a host request that unbinds and
rebinds the device (remove: `drm_dev_unplug`, open DRM files get -ENODEV
and their programs fail; probe again: the nodes come back, maybe as new
minors while old files are open), which ends every user of the device,
2D ones (fbcon, X without glamor, compositors) included, and gives no state
back; or a new event and a Mesa change (unmodified Mesa is the rule). Not
done. (3) Replay: rebuilding a context needs every object its command
streams made (shaders, states, views, surfaces, sub contexts, queries),
so the host would record and replay each context's whole command history,
and what the GPU wrote (render targets, transform feedback, query results)
exists only in the lost context. The cheap part, uploading 3D resources
again from their guest backing (the device side keeps it), brings back
only what the guest last uploaded, which no program can use without its
context's objects: not done.

What happens (gl.ts `GlLoader`, `LazyVtestRenderer`; gl-gpu.ts
`GpuRenderer`):

- **At the loss**: the loader and the device each log a line; the event's
  default is prevented (so the browser may restore it). The vtest link
  closes every client (its Mesa sees the socket end). virtio-gpu answers
  every command at once without a GL call: ERR_UNSPEC (fenced ones too:
  the kernel signals the fence), OK for destroy, unref, detach, scanout
  and flush; waits for GPU work end, the scanout is cleared, `image()` and
  `texture()` give null. Contexts that submitted and every 3D resource
  become stale; contexts that never submitted (a Wayland relay's: its DRM
  file imports buffers, which makes a context, and never renders) are kept.
- **The next new GL use** makes a new renderer: virtio-gpu's next
  CTX_CREATE of an id that is not stale (the kernel makes a DRM file's
  context at its first 3D use, before its first resource), or the next
  vtest client. It is a new instance of the module (the factory again;
  `virgl.wasm` fetched again, normally from the HTTP cache) on a new
  OffscreenCanvas, 0.14 to 0.18 s on SwiftShader; commands queue
  meanwhile, the kept contexts are made again, the capsets are compared
  with those the guest's kernel cached (a size or version change fails it;
  other bytes are logged, as another GPU may lack features the guest
  uses). One try at a time; after a failure (no WebGL2 context: Chrome
  blocks a site from 3D after two GPU losses within 2 minutes, then
  `getContext()` gives null) the queued commands are answered as while
  lost and the next new GL program tries again a second later. A context
  that comes lost from its creation (the GPU process restarting) gets 5 s
  to be restored.
- **A restored context** (`webglcontextrestored`) is released at once
  (`loseContext()`): it is empty, and the module that used it is gone. The
  new renderer does not wait for it: Chrome restores a simulated loss only
  on `restoreContext()`, WebKit retries a real one every second, and a new
  context on a new canvas works in both while the page is not blocked.
- **After it**: commands naming a stale context or resource fail ("its
  context was in a WebGL2 context that was lost: restart the program",
  logged at most once a second) or are dropped (destroy, unref, detach,
  scanout, flush), so a stale program's ids leave no trace; new programs
  work as before.

What the user sees: programs running at the loss go on with every 3D
command failing until they exit, and must be restarted: glmark2-es2-drm ran
its scene to the end with a meaningless score, kmscube flipped its frames
to the end (paced by the vblank) with nothing shown, the guest's kernel
logged its rate-limited `response 0x1200` lines; X with glamor or a
compositor on the device: the same, restart it. A vtest client's socket
ends (glmark2-es2 under Xvfb: "lost connection to rendering server",
aborted). 2D is untouched: dumb buffers (fbcon, kms-dumb, X without glamor)
are the 2D model's, their pixels the guest's (a DRM file that opens one
makes a 3D context, which never submits: kept, or new; held without a
renderer if none was loaded). The page's display
shows no 3D frame until a live resource is scanned out (a stale KMS
client's scanout shows nothing; the 2D scanout returns when it exits).
Wayland: `image()` gives null for the stale clients' buffers, the relay
goes on, GL apps started after the loss show. Snapshots: stale resources
still block one until their programs end. The page's Guest GL row says
"WebGL context lost" (a warning: restart the GL programs; the next one
gets a new renderer, no reload) and afterwards counts the losses.

iOS (no device here; WebKit's source and bug reports, 2026-11-22): a
hidden or suspended page does not lose its contexts by itself (suspend
sets a flag); a GPU process that ends (crash, jetsam) loses every context
in it, restored by retries every second where the page prevented the
default (`didClose` -> `markContextLost`). Safari 16.7/17 betas lost
contexts on backgrounding (WebKit bugs 261331, 262628, fixed by 261313
around 17.1); on iOS 18 a page using about 2.7 GB lost its context, and
iOS may kill the whole page under memory pressure, reloading it, with no
event (bug 300782). No documented budget or guidance. `visibilitychange`
is not used: nothing of the renderer can be saved, so releasing the
context when hidden would itself end every GL program, and the new
renderer is made only on the guest's next GL use anyway. The iPhone
report of a second glmark2 run failing with SUBMIT_3D errors fits a loss
during or after the first run (every later command failed until a
reload); unconfirmed, and with this the next run gets a new renderer.

Checked 2026-11-22, `unkernel-check.mjs --drm --lose` (inline and
`--worker`, SwiftShader), four losses in one boot: during glmark2-es2-drm and restored, during
kmscube and a vtest glmark2-es2 and restored, during glmark2-es2-drm not
restored, during kmscube with `getContext()` giving no WebGL2 (the renewal
failed, the program at the loss and one after it ended); each time a
kmscube started after it rendered (frames on the canvas equal to the
scanout read back, 4096 colours, no failed command in the guest's kernel),
and after the first a dumb-buffer KMS client showed its picture and a vtest
client got virgl. `page-check.mjs --lose`: the row's warning, then the
ready row counting the loss after a new kmscube. `test/wland/page-check.mjs
--built --gpu` (worker): a weston-simple-egl window, the loss and restore,
then a new weston-simple-egl shown by resource with no renderer error
(the relay not restarted). `test/gl-gpu.test.ts` has the stale ids, the
kept contexts and two renewals against fake renderers.

## Snapshots with live GL state

A snapshot taken while GL programs run must make each guest context's
renderer state again on restore. The way chosen: keep, per guest context, a
journal of what its command streams made and set that still holds, replay
it through vrend's own decoder after a restore, and read the resources'
contents back separately. `gl/wasm/kw_journal.c` (`kw_journal.h`) is the
journal: packet bookkeeping, no GL. `gl/wasm/kw_snap.c` keeps one for each
guest context of a snapshot session (below).

Kept, per sub context (vrend keeps objects and state per sub context):

- The sub contexts: CREATE_SUB_CTX (a new one becomes current, as in
  vrend), SET_SUB_CTX, DESTROY_SUB_CTX (drops all of it; 0 is never
  destroyed).
- The CREATE_OBJECT packets of the live objects, in creation order. A long
  shader's continuation pieces go with its first under
  vrend_create_shader's rules: one transfer per stage, each piece at the
  offset where the text so far ends and within the length the first piece
  gave, or vrend drops the shader. DESTROY_OBJECT drops an object, a
  create with a handle that exists replaces it (vrend's hash table does),
  and either does what vrend does then: a sampler state leaves the slots
  that held it, the bound ones above moving down
  (vrend_destroy_sampler_state_object).
- The last value of each state slot: BIND_OBJECT (per type), BIND_SHADER
  (per stage), SET_FRAMEBUFFER_STATE, SET_VIEWPORT_STATE and
  SET_SCISSOR_STATE (per index), SET_SAMPLER_VIEWS and BIND_SAMPLER_STATES
  (per stage and slot; SET_SAMPLER_VIEWS also drops the views above its
  last slot), SET_VERTEX_BUFFERS, SET_INDEX_BUFFER, SET_CONSTANT_BUFFER
  (per stage: vrend ignores its index), SET_UNIFORM_BUFFER (per stage and
  index), SET_STENCIL_REF, SET_BLEND_COLOR, SET_CLIP_STATE, SET_SAMPLE_MASK,
  SET_MIN_SAMPLES, SET_POLYGON_STIPPLE, SET_STREAMOUT_TARGETS,
  SET_RENDER_CONDITION, SET_TWEAKS (per id). A binding vrend ignores is
  not kept (BIND_OBJECT of no live object of that type, BIND_SHADER of no
  live shader of that stage), and a view or sampler state handle that
  names no live one when it is set is kept as 0.
- BEGIN_QUERY, END_QUERY and GET_QUERY_RESULT (or its QBO form) of live
  query objects: the queries begun and not ended, and those ended whose
  result was not asked for since (destroying one ends both; Mesa sends
  GET_QUERY_RESULT with END_QUERY, but a full command buffer can go out
  between them). They and stream-out targets that are set make
  `kw_journal_busy()` (`KW_JOURNAL_BUSY_QUERY`, `_RESULT`, `_XFB`): a
  snapshot then waits or refuses.

Ignored: draws, clears, blits, copies, transfers and inline writes (their
effects are in the contents), the query results themselves, barriers, markers, debug
flags, LINK_SHADER (a hint). Not kept although they set state:
SET_TESS_STATE, SET_SHADER_BUFFERS, SET_SHADER_IMAGES, SET_ATOMIC_BUFFERS
and SET_FRAMEBUFFER_STATE_NO_ATTACH (GLES 3.1 and 3.2 features, which
vrend does not offer on WebGL2 and the capset profile turns off, so Mesa
does not send them; one that comes anyway taints the journal, below),
PIPE_RESOURCE_CREATE and PIPE_RESOURCE_SET_TYPE (blob resources, which
kw_virgl.c does not have), and video.

The replay (`kw_journal_replay`): per sub context, 0 first, its
CREATE_SUB_CTX and SET_SUB_CTX, its objects, then its state; it ends on the
current sub context. Objects made on a resource that no longer exists
(sampler views, surfaces, stream-out targets, queries) are left out, and a
handle field of a kept packet that names a dead object, an object of
another type or a dead resource is sent as 0. Ranges go out per slot: a
SET_VIEWPORT_STATE and a SET_SCISSOR_STATE per index set, a
SET_SAMPLER_VIEWS and a BIND_SAMPLER_STATES per stage from slot 0.
Bindings go before viewports, as vrend works out a viewport's depth range
from the rasterizer bound when it is set; a framebuffer whose colour
buffers all died goes out with none, as vrend refuses colour buffers that
are all 0.

What it cannot see: the walk runs before the decoder and stops where the
decoder stops (an unknown command, a packet past the end), and packets that
vrend_decode.c's own length and range checks refuse are not kept. A packet
whose handler fails further in (a create on a missing resource, a shader
that does not compile) also stops the decoder, with the rest of the buffer
journaled but never run, and the submit fails; a `GL_OUT_OF_MEMORY` fails
the submit after the whole buffer ran (`VIRGL_RENDERER_COARSE_GL_ERRORS`;
any other host GL error only drops its call, patch 19). A context
error (a binding of no object, among others) only sets vrend's `in_error`:
the decoder goes on and the submit may still return 0, but every later
draw of that context is refused. So a context whose submit failed or that
is in error has a journal not worth replaying: the taint rule (below)
looks at both.

Where the replay differs from vrend: vrend keeps a destroyed sampler view,
surface or shader bound (reference counted) and a destroyed blend or
rasterizer state too (bound by copy), where the replay sends 0 (a destroyed
DSA or vertex elements state vrend unbinds as well, and a destroyed
stream-out target: vrend destroys the stream-out objects that hold it);
a handle reused after a destroy binds the new object; and a viewport's
depth range is worked out from the rasterizer bound when the viewport is
set, so one set under a rasterizer with clip_halfz 0 and kept under one
with clip_halfz 1 comes back with near 0.5 where vrend keeps near 0, far 1.
None of these should arise with Mesa (its cso_context unbinds a state
object before deleting it, virgl's handles come from a counter, and Mesa
sets the viewports again when the clip control changes): not checked on a
guest.

Test (no GL; `vendor` from `gl/wasm/build.sh source`), `ok 22`:

```sh
cc -Wall -Werror -g -fsanitize=address,undefined -I gl/wasm -I vendor/src/virglrenderer-wasm/src \
  -o /tmp/journal-test gl/wasm/test/journal-test.c gl/wasm/kw_journal.c && /tmp/journal-test
```

### Snapshot sessions (`kw_snap.c`)

A session that may be snapshotted while GL programs run opts in before
the guest gets a capset: `kw_vgpu_set_profile(KW_VGPU_PROFILE_WEBGL2_V1)`
(`Module.virgl.gpu.setProfile(1)`), before the first `kw_vgpu_capset()`
and the first context or resource, else `-16` (EBUSY; `-22` for a profile
that does not exist). The snapshot functions answer with Linux's errno
numbers (`KW_VGPU_E*` in `kw_virgl.h`): emscripten's `<errno.h>`, which the
rest of the module uses, numbers them its own way (EINVAL is 28 there).
Without the profile (0, the default) the module does what it did before:
real capsets, and the hooks in `kw_vgpu_command` return at once (no
journal, no tables).

**The capset profile.** The guest's kernel caches the capsets, and Mesa
(and Skia, Chromium) derive formats, limits and workarounds from them, so a
restored guest goes on with the capsets of the browser that saved it. A
snapshot session therefore gives fixed ones, and `kw_vgpu_covers()` is
what a restore asks: whether the visitor's real capsets cover the saved
ones. The profile's values come from the capsets of the two WebGL2
implementations of the bench, measured 2026-11-24 with
`check.mjs --dump-capsets` (headless Chrome 158, Apple M5 Pro): the formats
both offer; for limits, `MAX_SAMPLES` 4 and `MAX_TEXTURE_SIZE` 4096 (and
the cube size), chosen for every browser of a snapshot session; the GLES
3.0 minimum where a desktop backend of Chrome or Edge (D3D11, Vulkan, GL)
is known to report less than both; otherwise, where the two differ, the
lower one. A phone is lower than both: Adreno 640 under Chrome 158 on
Android (a page that runs the renderer with the profile and compares,
2026-12-06) has no RGTC or BPTC sampler formats, no depth clamp, no
polygon offset clamp, and 4096 bytes of vertex and fragment uniforms, so
the profile drops those formats and bits and has that size. The first
reports from a public page that restores Android snapshots (2026-12-06)
added two more: Chrome and Edge on Windows (ANGLE's D3D11 backend, Intel
UHD 630 and Arc) report a texture LOD bias of 2, the GLES 3.0 minimum,
and Mali-G57 under Chrome on Android 10 has no `EXT_clip_control`, so the
profile caps the bias at 2 and turns off `VIRGL_CAP_CLIP_HALFZ`. Brave
with Shields up reports fewer uniform blocks than the guest needs (see
`max_uniform_blocks`), which no profile can meet. A profile number names
this shape of capsets, not one fixed list: a blob's exact lists are those
of the build that saved it, which a restore checks first (another build
id: -116 ESTALE), then the profile number, then the coverage. The values:

| Capset field | SwiftShader (ANGLE, Vulkan) | Mac GPU (ANGLE, Metal) | Profile 1 |
| --- | --- | --- | --- |
| sampler / render / readback / multisample formats | 97 / 64 / 62 / 36 | 108 / 70 / 68 / 42 | 89 / 64 / 62 / 36: the formats both offer (SwiftShader's, a subset of Metal's in each; Metal adds the 16-bit normalized formats of `EXT_texture_norm16`), less the eight sampler formats Adreno 640 lacks (RGTC1 and RGTC2, UNORM and SNORM; the four BPTC) |
| depth-stencil / vertex buffer formats | none | none | none |
| `depth_clip_disable`, `polygon_offset_clamp` (`bset`) | on | on | off: from `EXT_depth_clamp` and `EXT_polygon_offset_clamp`, which Adreno 640 under Chrome on Android lacks (`bset` 0x6d40 there, 0x40016d40 on both) |
| scanout formats | every one | every one | as given |
| `max_samples` | 4 | 8 | 4 |
| `max_texture_2d_size` | 8192 | 16384 | 4096 |
| `max_texture_cube_size` | 16384 | 16384 | 4096, as the 2D size |
| `max_uniform_blocks` | 14 | 16 | 13: the guest gets 12 uniform blocks, the GLES 3.0 minimum. The field counts the default uniform block too (vrend: `GL_MAX_VERTEX_UNIFORM_BLOCKS`, plus that block, less its own `VirglBlock`), and Mesa's virgl gives the guest one less; at 12 the guest's Mesa had no uniform buffers and offered OpenGL ES 2.0 (`unkernel-check.mjs --gpu-snapshot`, 2026-11-25). A WebGL2 that reports fewer than 13 (D3D11 has 14 constant buffer slots and ANGLE keeps some for itself) gives its guests OpenGL ES 2.0 with or without the profile, and does not cover it |
| `max_texture_array_layers` | 2048 | 2048 | 256, the GLES 3.0 minimum: D3D11 feature level 10_1, where ANGLE offers GLES 3.0, has 512 |
| `max_vertex_outputs` | 32 | 30 | 16 (64 components), the GLES 3.0 minimum: ANGLE's D3D11 backend keeps some of D3D11's 32 vertex output registers for its own varyings |
| `max_aliased_point_size` | 1023 | 511 | 255: Intel's GL and Vulkan drivers report about 255. Not the GLES minimum (1), which would leave the guest no point sprites |
| `uniform_buffer_offset_alignment` | 256 | 16 | 256 |
| `max_const_buffer_size` (each of the six stages) | 65536 | 16384 | 4096 (1024 components): Adreno 640's, the GLES 3.0 vertex minimum (the fragment minimum is 896) |
| `max_uniform_block_size` | 65536 | 16384 | 16384 |
| `max_texture_lod_bias` | 15 or more | 15 | 2, the GLES 3.0 minimum: ANGLE's D3D11 backend (Chrome and Edge on Windows) reports 2. GL clamps a bias to its maximum, so a guest program that asks for more draws as with 2 |
| `capability_bits`: `CLIP_HALFZ` | on | on | off: from `EXT_clip_control`, which Mali-G57 under Chrome on Android 10 lacks |
| `renderer` | the WebGL renderer string | the same | `WebGL2`: the guest's `GL_RENDERER` is `virgl (WebGL2)` |
| tessellation, compute, a framebuffer without attachments, shader buffers and images, atomic counters (GLES 3.1, 3.2) | off | off | off: the journal does not keep their state |

Every other field is the same on both and is left as the renderer gives it:
above the GLES 3.0 minimum, with no desktop backend known to report less,
`max_texture_3d_size` 2048, `max_render_targets` 8, `max_texture_lod_bias`
15 and `max_anisotropy` 16; `max_texture_samplers` is vrend's constant.
`max_vertex_attrib_stride` is vrend's 2048 for a GLES 3.0 host, where
WebGL2 refuses a stride above 255; left as it is. The profile is applied to
the real capsets (format masks ANDed, limits lowered, the alignment raised,
the GLES 3.1 fields zeroed), so on both implementations the profiled
capsets are byte for byte the same, and each covers the other's
(`check.mjs --saved-capsets`, both ways, 2026-12-03), and a machine
snapshotted while GL programs ran on one restores on the other, both ways
(`unkernel-check.mjs --gpu-snapshot save|restore`, 2026-12-03: The
machine); the real Mac capsets are not covered on SwiftShader (the 16-bit
formats first). Where another WebGL2 is below the profile, its profiled
capsets are lower there and a snapshot made here is not covered there: one
not to restore (the page boots fresh). Coverage: format masks and
capability bits a subset (the bits that say what the host is, not what it
can do, `HOST_IS_GLES`, `BGRA_SRGB_IS_EMULATED`, `DIFFERENT_GPU`,
`SCANOUT_USES_GBM`, the same), maxima no larger, minima no smaller,
alignments a multiple of the real one, the sample locations and video caps
the same, the renderer string not compared; a field of
`struct virgl_caps_v2` that `kw_snap.c`'s table does not name makes every
check refuse. The first field not covered goes to stderr.

**Tables.** For each guest context, its journal (walked with each SUBMIT_3D
buffer before the decoder runs it) and the resources attached to it; for
each resource, its create arguments. They follow vrend: a create counts
only when vrend's succeeded, an unref detaches the resource from every
context, a context's destroy drops its journal, and a second create of a
context that exists is one context, as in vrend. A record lost to a failed
allocation is remembered, and a save refuses on it: `kw_snap_lost()` says
why no snapshot of GL state can be trusted.

**The taint rule.** A context's journal is tainted, for good (until the
context is destroyed), when a SUBMIT_3D of the context was refused (not 0)
or left vrend with the context in error (patch 22), when one of the GLES
3.1 and 3.2 state commands above came in, or when `kw_snap_tainted()`,
which a save asks, finds the context in error (a context error outside a
submit, a transfer's). The first time, the module logs
`kw_virgl: context N can no longer be saved in a snapshot: <why>`;
`kw_snap_tainted()` gives that reason, and a save refuses with it.

**Build id.** `kw_vgpu_build_id()` (`gpu.buildId()`): 16 hex digits of a
sha256 over the virglrenderer source (the tree of `kw-wasm` and any change
to it; the branch's commit ids change with every `git am`) and the files
of `gl/wasm` but `test/` (build.sh), which a restore compares: a blob
restores only on the same build. A machine's restore by a module of
another build rejects with a GpuRestoreError before the guest runs,
naming both builds: `gpu restore: the blob is of build <the blob's id>,
this module is <its own id> (-116 ESTALE)` (`unkernel-check.mjs
--expect-restore-error`).

To derive the profile again, or to see whether a snapshot made on one
WebGL2 would restore on another, dump each one's capsets and check each
dump on the others:

```sh
node gl/wasm/test/check.mjs --dump-capsets swiftshader.json
node gl/wasm/test/check.mjs --gl-flags "--enable-gpu" --dump-capsets gpu.json
node gl/wasm/test/check.mjs --saved-capsets gpu.json      # covered on SwiftShader?
node gl/wasm/test/check.mjs --gl-flags "--enable-gpu" --saved-capsets swiftshader.json
```

### Save and restore (`kw_vgpu_save`, `kw_vgpu_restore`)

A snapshot session's renderer state goes into a blob, `KWGPU1`, and comes
back into another renderer of the same build and profile, whose contexts
and resources the device made again, empty, with the arguments they had.
`Module.virgl.gpu.save()` gives `{ code, data }` (`kw_vgpu_save`, then
`kw_vgpu_save_ptr`, `kw_vgpu_save_len`, `kw_vgpu_save_free`: `data` is a
copy, the module's is freed), `gpu.restore(bytes)` the code
(`kw_vgpu_restore`), and `gpu.snapStats()` the counts of the last save or
restore that succeeded (`kw_vgpu_snap_stats`): `{ saved, cleared,
contentBytes, journalBytes }`, the resources saved with their content, the
resources CLEARED, the content bytes as stored (each content once) and the
replay streams' bytes. The codes are Linux's (`KW_VGPU_E*`), the cause of a
failure on stderr.

**What is saved.** Per context, the resources attached to it and its
journal's replay stream (`kw_journal_replay`, above, with the context's
attachments as the live resources). Per resource, its create arguments
and, by kind:

| Kind | Saved |
| --- | --- |
| buffers, any bind (those vrend keeps in host memory too: `VIRGL_BIND_CUSTOM`, where query results go) | CONTENT: the bytes |
| colour textures, 2D, RECT, 2D array, cube and 3D, in a format the profiled capset 2 says reads back (`supported_readback_formats`: vrend's `VIRGL_TEXTURE_CAN_READBACK` and the profile's list) | CONTENT: per level, per array layer, cube face (+X, -X, +Y, -Y, +Z, -Z) or 3D slice |
| textures in a depth or stencil format, multisample resources (`nr_samples` above 1) | CLEARED: no content (WebGL2 reads none of them back exactly: `readPixels` reads colour only, WebGL2 cannot sample stencil, a multisample buffer reads only through a resolve). A restore makes them as new, so they hold WebGL2's zeros: depth 0.0, stencil 0, every sample 0. Known limits, below, says what that loses |
| anything else: 1D, 1D array and cube array textures (GLES has none; vrend makes 1D ones 2D), more than 16 levels, a format that does not read back (WebGL2 reads no compressed format back), a format whose blocks are not a pixel (R8G8_R8B8_422_UNORM, which the readback list has: vrend keeps it as RGBA8 a pixel, so the guest's own TRANSFER_TO_HOST of a 2x1-block row fails, GL_INVALID_OPERATION) | the save fails, -95, with the resource and its format named. Nothing is saved approximately: a format comes in with its own exact path when a test needs it |

Contents move through vrend's own transfer path on context 0, the guest's
TRANSFER_FROM_HOST_3D and TRANSFER_TO_HOST_3D (and `kw_vgpu_read`'s): a
piece is packed as the guest packs one (rows from row 0 as the guest lays
them out, `util_format_get_stride` bytes each, no padding), so vrend's BGRA
swizzle on a GLES host and its row flip of Y_0_TOP resources apply both
ways. Checked 2026-12-03 (`check.mjs`, stage snapshot, on SwiftShader and
on the Mac's GPU; the page throws on any byte that differs): every one of
the 61 formats of profile 1's readback list whose blocks are a pixel (a 4x4
texture each) and the targets above read back, on the saving renderer, the
bytes written to them, and the restored renderer reads back what the
saving one did. sRGB formats and the fourth byte of every X format
(B8G8R8X8_UNORM's too) come back as written: WebGL2's ReadPixels converts
neither. The ten float formats of the list (R32, R32G32, R32G32B32A32, R16,
R16G16, R16G16B16A16, L16, L32 and R16G16B16X16 FLOAT, R11G11B10_FLOAT)
hold, instead of the pattern, denormals (smallest, largest, negative),
+Inf, -Inf, quiet and signalling NaNs with payloads of either sign, and -0,
each value in each channel (R11G11B10, without a sign: denormals, Inf and
NaNs with the high or the low mantissa bit, per channel): every bit comes
back on both, so no float format is refused. The list's 62nd format,
R8G8_R8B8_422_UNORM, is refused (the table above).

**A save refuses**, in this order: no renderer, -19; no profile, -95; the
WebGL context lost, a table record lost (`kw_snap_lost()`), a context
tainted (`kw_snap_tainted()`; the context and the reason named), -5; a
resource it cannot save exactly, -95; a vtest client open, a query active,
a query ended whose result was not asked for yet or stream-out targets set
in a context (`kw_journal_busy()`, each named), or a query result the guest
waits for still to come (its context and handle named), -16 (the caller
saves again from a later task); out of memory, -12; a readback that failed
or raised a GL error, -5. Right after the first two checks
(`kw_vgpu_host_begin`, which a restore runs after its checks, before its
uploads) GL errors pending are cleared and logged: those earlier work
left, which a readback would be blamed for, and those of vrend's own
query checks, which vrend's check would charge to the next guest command
buffer of any context (patch 19); and once more right before the
readbacks, for those the capset probes in between may raise.

**A restore checks everything before it changes anything**: not KWGPU1 or
malformed, -22 (every offset and count within the blob, contexts,
attachments and resources in ascending order, contents ascending in the
data with no overlap, checked before any hash (the first content that
starts before the previous one ends is named), so the hashes read at most
the data's length, each content's bytes against its XXH64, hashed once
each, so damage to any content, a buffer's too, is caught before any
upload, a texture's format one util_format describes before any block
size is asked of it (a gap in the table, such as 73, is a zeroed entry
here: a zero block width), each resource's kind and pieces what this
build saves of its create arguments); another build id, -116;
another profile, or capsets the renderer's real ones do not cover
(`kw_vgpu_covers`, the first field on stderr), -95; resources other than
the blob's, or a context the blob does not have that has attachments or
has run a command buffer (the guest would find an empty one where it had
its own; contexts made and never used may be there, any number, since the
device makes a guest's context on first use), a context of the blob's that
has run a command buffer already (a second restore) or has other
attachments than the blob's, a resource made with other create arguments,
-5. Then it uploads every content, replays each context's stream as a
SUBMIT_3D of that context (whose journal records it as it would the
guest's; the context must come out untainted), and reads every content
back, every piece of every buffer and texture, against the saved XXH64: an
upload that went wrong is caught for every kind. A failure there is -5 and
leaves the renderer half restored: the page then boots fresh. The two
passes cost one hash of the blob's contents and one read-back of them.

Reading every texture back also keeps the restored contents from landing
after the guest's own later writes. A restore that read back only the
three largest colour textures let them land late, seen with ANGLE on
SwiftShader (Chrome 158, kwgl-state's mip client, 2026-11-25):
- The client's 3D texture (8x8x8, four levels) was restored at turn 29's
  contents. The restore uploads it level by level and slice by slice.
- At turn 30 the guest uploaded level 0 in one full-box TexSubImage3D,
  and the GL blitter rendered level 1 from it.
- Reading the texture right after that gave turn 29's level 0 and level
  1, and on level 2 neither turn's contents (7230c3ff, where turn 29 had
  6f30c1ff and turn 30 7a30c6ff). Turn 31 was right.

So the restore's per-slice uploads were applied after a later full-box
upload and a render into the texture: an ordering defect in the
implementation (perhaps ANGLE's per-slice staging of 3D uploads on
Vulkan), inferred, not traced in ANGLE's source and not reproduced in
`check.mjs` alone. Reading each level and layer once after the restore
orders them. A guest that uploads a 3D texture slice by slice and then
overwrites it might meet the same with no snapshot at all; not tested.

Measured 2026-11-25 (step S, three runs in each of four configurations,
SwiftShader or the Mac's GPU, inline or in worker mode; 1-minute load 1.5
to 2.2): kwgl-state's
restore (44 resources, 5.9 MB of contents) takes 11.7 to 11.9 ms in the
renderer on SwiftShader, inline and in worker mode, and 13.6 to 17.0 ms on
the Mac's GPU (median 14.5 inline, 14.0 in worker mode); kmscube's (3
resources, 2.5 MB) 2.7 to 2.8 ms and 7.4 to 8.0 ms.

**Known limits.** Depth, stencil and multisample contents are not saved
(CLEARED, above): a restored program finds zeros in them, depth 0.0 where
programs clear it to 1.0. That shows wrong pixels in two cases:

- a frame in progress at the snapshot point: what it drew before the
  point reached the renderer, and the rest is drawn after the restore
  against the zeros. With a depth test of LESS no fragment passes 0.0, a
  stencil clip is gone, and a multisample buffer loses what it held before
  its resolve, so that frame misses those draws; the next frame clears and
  is right.
- a program that keeps depth, stencil or samples across frames in a
  framebuffer of its own without clearing them: until its next clear.

Between frames a window surface loses nothing a program may use: EGL
leaves the depth, stencil and multisample buffers of a window surface
undefined after each `eglSwapBuffers`, so programs clear them every frame.
The saves measured clear only such buffers: an Android guest's
(LineageOS 24) at its home screen, three snapshot files of 2026-12-03,
clear 6 to 9 depth-stencil resources each (virgl format 20, no samples) at
window sizes (720x1280, 720x1224, 720x96, 720x56, 200x56), its window
surfaces' buffers, and every restore shows the saved home screen;
kwgl-state's saves clear the eight 64x64 depth-stencil renderbuffers of
its own framebuffers, which it clears at every turn, and its checksums
after a restore all equal the reference's. Refusing such saves would
refuse every one of these, so a save clears them. A host that controls the
guest can save when no frame is in progress (for example once the renderer
has run no command for a while); `vm.snapshot()` itself does not wait for
a frame to end.

Query objects come
back from the replay without a result of their own (their GL queries never
ran): a result vrend wrote to the query's buffer, where Mesa reads it, is
saved with the buffer. A result Mesa asked for (GET_QUERY_RESULT, sent as
soon as a query ends) that WebGL does not have yet stays on vrend's waiting
list, and its buffer says `VIRGL_QUERY_STATE_WAIT_HOST`; after a restore
nothing would write it and Mesa would wait for ever. So a save first writes
every waited-for result that is ready (vrend patch 23) and refuses, -16,
while one is still to come; WebGL gives query results only from a later
task (checked: the next save, 10 ms later, succeeds on both, and the
query's buffer then says DONE with the result). A query ended whose
GET_QUERY_RESULT has not come yet is refused too (the journal's
`_RESULT`): restored, its GET_QUERY_RESULT would find no GL query run. A
result asked of a query never begun never comes (WebGL's
`getQueryParameter` on such a query raises INVALID_OPERATION and gives
null, which emscripten stores as 0: checked in Chrome on both
implementations); since patch 19 the host drops the call that raised it
and no context is in error, so the result stays pending and a save is
-16, naming that query, until its context is destroyed (`check.mjs`,
2026-12-02).
A save answers -16 for an active query, a pending result or an open client
alike: the snapshot point is to come with the guest parked and the GPU
idle.

**The blob.** Little-endian 32-bit words, offsets in bytes from the blob's
start, every section 4-byte aligned, padding zero; a reader takes the
sections from the header's offsets. No compression inside (the snapshot
file's transport compresses). The header:

| Offset | Field |
| --- | --- |
| 0 | magic, 8 bytes: `KWGPU1\n\0` |
| 8 | build id, 16 bytes: `kw_vgpu_build_id()`'s hex digits, no NUL |
| 24 | the header's size: 96 |
| 28 | the capset profile (`KW_VGPU_PROFILE_*`) |
| 32, 36, 40 | capset 1 (VIRGL) as the guest got it (profiled): offset, size, version |
| 44, 48, 52 | capset 2 (VIRGL2): the same |
| 56, 60 | the saving WebGL2's `glGetString(GL_RENDERER)` (unmasked, not compared): offset, length, no NUL |
| 64, 68 | contexts: offset, count |
| 72, 76 | resources: offset, count |
| 80, 84 | the contents' table: offset, count |
| 88, 92 | the data: offset, length |

- A context, ascending by id: the guest's context id, the number N of its
  attached resources, the length W of its replay stream in words; N
  resource handles, ascending; W words of virgl command packets, a SUBMIT_3D
  buffer.
- A resource, ascending by handle: its 11 create arguments (handle, target,
  format, bind, width, height, depth, array_size, last_level, nr_samples,
  flags: `struct virgl_renderer_resource_create_args`), its kind (0 CLEARED,
  1 CONTENT), the number P of its pieces (0 when CLEARED), then P times
  level, layer, content index. A buffer has one piece: level 0, layer 0,
  `width` bytes. A texture has, level after level from 0 to last_level, one
  piece per layer (array layers, cube faces, or the level's 3D slices): the
  level's whole box at that layer, `nblocksy(height >> level)` rows of
  `util_format_get_stride(format, width >> level)` bytes (each size at least
  1).
- The contents' table, 4 words per content: XXH64 (seed 0) of its bytes,
  low word first; its offset in the data; its size in bytes. Identical
  pieces share one content (the same hash, then the bytes compared). The
  contents ascend by offset and do not overlap: each starts at or after
  the end of the one before it.
- The data: the contents' bytes, each at a 4-byte aligned offset.

Measured 2026-12-03 (`check.mjs`, stage snapshot: a context with a blend
state and a sampler view, 11 resources of which 2 CLEARED, and the 61
textures of the format sweep): 49712 bytes on SwiftShader, 49688 on the
Mac's GPU (the renderer names differ), 70 resources saved, 2 cleared, 41232
content bytes, 100 journal bytes; the restored renderer saves the same
blob byte for byte.

Test (no GL: vrend's transfers, its format table and the module's helpers
are stubbed; `vendor` from `gl/wasm/build.sh lib`, whose meson directory
has `config.h` and the generated headers), `ok 5`: a round trip (nine
resources of every kind, a context with a replay stream, restored into
the emptied resources and saved again byte for byte), the restore's
refusals, a byte of each content changed (-22 before any upload) and an
upload of a buffer and of a texture that goes wrong (-5, the resource
named), a 16 MiB blob whose contents' table has 524288 entries, each the
whole data with its right hash (-22 at the second entry, in under 1 s;
about 4 TiB to hash if overlaps were let through: without the check the
run stops after 5 s, checked 2026-11-25), then hostile blobs: cut at
every section edge and a byte either side, every header and table word
set to extreme values and to the blob's length, and seeded random flips,
words, header offsets and cuts (20000; another number as the argument).
Each mutated or cut blob is restored from an allocation of exactly its
length, so a read even a few bytes past it is reported. Each must answer
0 or a negative code with no sanitizer report; a bounds check taken out
of `blob_parse` fails it, and so does one that lets 8 bytes past the end
through (checked 2026-11-25).

```sh
b=vendor/build/gl-wasm/meson s=vendor/src/virglrenderer-wasm/src
cc -std=gnu11 -Wall -Werror -g -fsanitize=address,undefined -fno-sanitize-recover=all \
  -DKW_VGPU_BUILD_ID='"0123456789abcdef"' -imacros $b/config.h -DHAVE_CONFIG_H=1 \
  -I gl/wasm/test/host -I gl/wasm -I $b -I $b/src -I $b/src/mesa/util -I $b/src/gallium \
  -I $s -I $s/gallium/include -I $s/gallium/auxiliary -I $s/mesa -I $s/mesa/util \
  -I $s/mesa/compat -I $s/mesa/pipe -o /tmp/snap-test \
  gl/wasm/test/snap-test.c gl/wasm/kw_snap.c gl/wasm/kw_journal.c && /tmp/snap-test
```

### The machine (`gl.snapshots`)

`createKernel({ gl: { snapshots: true }, gpu: true })` makes a GPU
snapshot session: `prepareGl()` gives `snapshots` to `GpuRenderer` and the
instance gives it to `VirglGpuBackend` (inline; in worker mode the boot
spec's `gpuSnapshots` does, for the worker's), and the renderer loads
before the kernel boots, as with `eager` (`ready` waits for it and rejects
if it fails): `setProfile(1)` must come before the module gives any
capset, which a vtest client could otherwise ask first. Without the
option nothing below happens and snapshots behave as before (refused while
3D resources or submitted contexts exist, or commands are in flight).
`GpuBackend.snapshots` with `saveState` tells the kernel
(`VirtioGpu.snapshots`); a backend that has `snapshots` but no `saveState`
gets no session, and `VirtioGpu.held()` refuses every snapshot of it
(`virtio-gpu 3D state (its backend has snapshots but no saveState)`):
its `blocker()` leaves 3D state to a save it does not have.

The snapshot point (`Kernel.snapshotPoint()`, every task parked, on SMP
every other CPU held, so the guest adds nothing):

1. Everything that refuses a snapshot today still does (block, network
   frames, vsock, shm, a 2D dumb buffer held), except virtio-gpu commands
   in flight: when `virtio-gpu commands` is the only thing in flight the
   point goes on, asynchronously (the import is a JSPI suspending one, as
   for a commit; `#gpuPoint()`).
2. `VirtioGpu.drainCommands(2000)`: until every command in flight is
   answered (answers written into the guest's memory, chains on the used
   ring, interrupts raised as usual); past 2 s the snapshot is refused
   (`snapshot: virtio-gpu commands in flight (not answered within 2000
   ms)`). Answering a command that held the queue (an unfenced one) takes
   the ones the guest queued behind it in the same task, and the host
   may queue network frames, vsock packets or shm requests for the guest
   meanwhile, so everything step 1 asks is asked again, virtio-gpu
   commands included: a dumb buffer's `RESOURCE_CREATE_2D` queued behind a
   3D command refuses the snapshot (`snapshot: virtio-gpu resources in
   flight`), as it would have before the session. A frame that came in
   the wait has the point asked for again, as step 1 does
   (`SNAPSHOT_BUSY_RETRIES`, `Kernel.#askAgain()`): the memory copy would
   not have it, and the guest takes it in between; once the retries are
   used up, the snapshot is refused (`snapshot: network frames in
   flight`).
3. `VirtioGpu.save3d()` = `VirglGpuBackend.saveState()`: the device's
   records and `GpuRenderer.save()`'s blob (its own wait for fences, up to
   2 s, and its retries of a busy module). A rejection refuses the
   snapshot with `snapshot: <reason>` (for example `snapshot: gpu save:
   context 1 has an active query (-16 EBUSY)`), the import answers -EBUSY
   and every task resumes: the guest goes on. `null` (the guest never used
   3D) saves no GPU state. Everything is asked again after it too. The
   point waits 5 s at most in all (`GPU_POINT_MS`: the drain's 2 s,
   `GPU_SAVE_WAIT_MS`, the save's own 2 s, and 1 s for the link and the
   module's last call), so a renderer or a link that never answers (the
   owner's `GpuRenderer.save()` waits for its load unbounded) refuses it
   with `snapshot: virtio-gpu 3D state not saved within 5000 ms` and
   unparks the guest; a save that settles later is dropped. A `stop()`
   meanwhile rejects the snapshot (`the kernel ended at its consistent
   point`) and the kernel is not resumed, whatever the wait gave.
4. Then the snapshot as before (disks sealed, memory copied, devices
   saved), with the records in `devices.gpu.virgl` and the blob in
   `KernelSnapshot.gpu`; a commit or hold waits after that, as before.
   Host events during steps 2 and 3 only queue, as during a commit's
   hold; what they queued for the guest refuses the snapshot at the
   second look, as it would at a synchronous point, rather than be left
   out of the copy. A second `snapshot()` meanwhile is refused ("one is in
   progress").

A restore (`Kernel.boot()`): `createKernel` first refuses a snapshot with
GPU state (`gpu` bytes or `devices.gpu.virgl`) without `gpu` and
`gl: { snapshots: true }` (`snapshot: it holds GPU state; pass gl: {
snapshots: true } and gpu`, a BootError, before anything boots; worker
mode: on the owner, also when the owner has no renderer to restore into,
then as a GpuRestoreError). Then, after `loadSnapshot()` (memory, IRQ bits
cleared, the transport's queues) and before `kw_resume` starts:

1. `VirtioGpu.restore3d()`: `VirglGpuBackend.restoreState()` (the
   contexts, resources, attachments and scanout made again, then the
   blob; The DRM path), awaited.
2. The display gets the saved scanout's mode (`VirglDeviceState.scanout`:
   the resource and rectangle of the last SET_SCANOUT, checked against the
   restored resource's size), as the guest's SET_SCANOUT gave it
   (`#scanout3d`, no pixels: the renderer presents it), so the page shows
   the restored frame, not kwfb's, without waiting for the guest to set a
   scanout again.
3. `VirtioHost.interruptAll()`: each live virtio device's used-buffer
   interrupt, once. The answers step 2 of the snapshot point wrote are in
   the memory, but `loadSnapshot()` cleared the host's pending interrupt
   requests, so without it a guest task waiting on such an answer would
   wait for the next interrupt. A spurious one is harmless (the driver
   finds no new used buffer). A session restored from a snapshot without
   GPU state gets it too.
4. The guest's monotonic clock is set again from the snapshot's
   (`loadSnapshot()` set it before the restore's wait), so it goes on
   from where it was saved, not from before the renderer's restore (a
   wait that grows with the saved state).
5. Only then do the `forkDisks` overlays load into the caller's
   CowDisks (checked before the boot), after `signal` is asked again: a
   refused or aborted renderer restore leaves those disks as they were
   (`test/api.test.ts`).

A rejection of step 1 is a `GpuRestoreError`: `boot()` rejects with it
before the guest ran, `createKernel` stops the instance and rejects with
that error itself (not a BootError: `name` "GpuRestoreError", `reason` the
whole cause), and in worker mode the worker posts `boot-error` with
`gpuRestore` (the reason) and the owner rejects with `new
GpuRestoreError(reason)` and ends the worker. The renderer may be half
restored: the caller boots fresh (a new instance, a new renderer); nothing
retries into it. The eagerly loaded renderer goes at once (`dropGl()`:
`GpuRenderer.dispose()`, a reset that also stops listening for the
context's loss, also of a core still loading, then `GlLoader.release()`
loses its WebGL2 context; neither reports or counts it as a loss), on
that path and on any other failure of `createKernel` before the kernel
takes the renderer (a kernel, distro or disk that does not load, a
refused option, a boot that fails, inline or in the worker), since
browsers cap live WebGL contexts and the caller makes a second one. Worker
mode refuses a snapshot with GPU state when the owner has no renderer
before it starts a worker or loads the kernel.

Worker mode: the kernel and `VirglGpuBackend` run in the worker, the
renderer (`GpuRenderer`) on the owner's thread. `GpuLink.save` posts
`{ t: "gpu-save", rid }` and the owner answers `{ t: "gpu-saved", rid,
blob }` (transferred) or `{ t: "gpu-saved", rid, error }` (the
`gpu save: ...` message); `GpuLink.restore` posts `{ t: "gpu-restore",
rid, blob }` (transferred) and the owner answers `{ t: "gpu-restored", rid
}` or with `error` (a GpuRestoreError's `reason`, which the worker turns
back into one). Messages keep their order, so a save or restore reaches
the renderer after the commands posted before it. The worker handles them
while its kernel waits at the snapshot point (a suspended import) or
before it starts. The snapshot's `gpu` bytes are transferred in
`snapshot-held` and `snapshot-result` (its memory too, unless the copy
is shared, 2 GiB or more: js.md, Snapshots in worker mode), and a copy is transferred in the restore sent to the worker (with
`transferRestore`, the caller's buffer when they are the whole of it).

Dumb buffers: the 2D model's resources (DRM dumb buffers: a KMS client's
framebuffers, a cursor GBM gives with `GBM_BO_USE_WRITE`) still refuse a
snapshot in a session ("virtio-gpu resources"). They do not block every
snapshot of a GPU-mode guest: the kernel has no fbdev emulation on
virtio-gpu (`# CONFIG_DRM_FBDEV_EMULATION is not set`, kw_defconfig), so
the console makes none, and a GL client's buffers are 3D resources
(kmscube's GBM surface on virgl; kwgl-state is surfaceless). A program
that holds one while the snapshot is asked makes it refused, as before.

Tested on Node without WebGL (`test/api.test.ts`, describe "GPU snapshot
sessions"): a fake `GpuBackend` whose state and blob land in the snapshot;
a refusing one (the guest runs `exec()` after); no guest output while a
save is pending (a background job that prints every 20 ms); a drain that
times out (the device stubbed: the test kernel has no DRM client), after
which the guest goes on and the next snapshot is taken; the guest's
uptime across a 1.5 s restore; the restore awaited before the guest's
first output; a GpuRestoreError rejecting `createKernel`; the option's
message; and worker mode with the worker's real `VirglGpuBackend` over a
fake `GpuRenderer` on the owner: restored before the guest, the next
snapshot's blob from the owner, a refusal that keeps the guest running, a
failed restore that ends the worker, `transferRestore` with gpu bytes
(transferred when whole, else copied), and the owner's refusal before any
worker. `test/gl-gpu.test.ts` has the drain, the scanout and the interrupt
on `VirtioGpu`/`VirtioHost` with guest rings in a fake memory; the
snapshot point on a `Kernel` without a kernel (an empty module): the
second look after the drain and after the save (a 2D resource, a
network frame that came in the wait), the 2 s and 5 s limits,
a stop meanwhile, a backend without `saveState`; and `prepareGl()`'s
session wiring and `dropGl()` against a stub `OffscreenCanvas` whose
contexts are lost as the browser's are (the event from a later task):
no loss logged or counted, for a renderer up and for one still loading,
while a renderer not dropped still hears a loss; and `createKernel` with a
kernel that does not compile lets its session renderer's context go.

Run with GL programs in a browser (`unkernel-check.mjs --drm
--gpu-snapshot`, step S, Testing), 2026-12-03, once in each of four
configurations: ANGLE on SwiftShader or on the Mac's GPU (Metal, Apple M5
Pro, `--gl-flags "--enable-gpu"`), inline or in worker mode; all passing.
kwgl-state's seven clients, paused after their 30th turn, were
snapshotted at the first attempt, restored in the same page, and went on
to all 450 checksums of a run without a pause. kmscube was snapshotted at
the first attempt while it animated; 30 new frames reached the canvas
within 0.53 s of the restore resolving, each equal to the scanout. The
guest logged no failed virtio-gpu command. The saves cleared only
kwgl-state's eight 64x64 depth-stencil renderbuffers (virgl format 20).
In a session the guest's eglinfo says `OpenGL ES 3.0 Mesa 25.0.7` and
`virgl (WebGL2)`. The times are in Measured, below.

Across implementations (`--gpu-snapshot save`, then `--gpu-snapshot
restore` in a second browser run with the first's profile, Testing),
2026-12-03: S1's machine saved at the pause on SwiftShader and restored
on the Mac's GPU, and the other way, both passing. Each restore resolved:
profile 1 was covered both ways as it is, and every texture read back on
the other implementation the contents saved on the first. The clients
went on and exited 0, the guest logged no failed virtio-gpu command, and
a kmscube started in the restored machine put frames on the canvas equal
to the scanout. The checksums, judged: turns 0 to 29 (drawn before the
pause, back in the guest's memory) equal the saving run's reference, and
turns 30 to 59 (drawn after the restore) equal the restoring
implementation's own run of the same command, run alone after it (the
same rasterizer, as page mode's S1 judges); no samples-passed is above 0.
195 of those 240 lines differ between the two implementations, which is
reported and not judged. So the restored clients draw exactly what that
implementation draws for them in a run of its own; a journal that brought
back a blend function, a uniform or a sampler parameter wrongly, with no
GL error, would show there (exit 0 and no failed command alone do not).

A restore by a module of another build (`--virgl`, a renderer built from
other sources) rejected with a GpuRestoreError naming both builds before
the guest ran (Snapshot sessions, Build id), and the same snapshot then
restored with this build, SwiftShader to SwiftShader, and passed with every
checksum equal to the saving run's (2026-12-03).

### Measured (2026-12-03)

Host: Apple M5 Pro (`machdep.cpu.brand_string`), `hw.ncpu` 18; Google
Chrome 158.0.8127.107, headless; Node 26.0.0; on AC power. Not a quiet
machine: other builds ran, and the 1-minute load average (`sysctl
vm.loadavg`) was 4.3 to 10 over the runs (its value at each run's start
is in the tables). One run of each; earlier quiet runs of the same steps
(2026-11-25, three of each) gave the renderer's restore in Save and
restore. Every snapshot was taken at the first attempt, with blobs of the
same size and counts each time:

| | kwgl-state (S1, paused after turn 30) | kmscube (S2, animating) |
| --- | --- | --- |
| blob | 5 924 132 bytes on SwiftShader, 5 924 108 on the GPU (its renderer string is 24 bytes shorter) | 2 463 036 / 2 463 012 bytes |
| blob, gzip -6 | 43 732 to 43 744 bytes (0.7 %; the three S1 blobs of the new-browser runs) | 223 664 / 223 540 bytes (9.1 %; 2026-11-25, one blob each, posted by a run with a temporary edit of `drm-page.js`: the page keeps no S2 blob) |
| resources saved, cleared | 44, 8 (64x64 depth-stencil, virgl format 20) | 3, 0 |
| content, journal bytes | 5 902 392, 15 420 | 2 458 464, 2 400 |

Times in ms (step S, `--drm --gpu-snapshot --skip c`). "Renderer
restore" is `stats.snapshot.restoreMs`, part of `createKernel({ restore
})`; kwgl-state is surfaceless: its restore ends when `createKernel`
resolves.

| Program | Configuration | 1-min load | `vm.snapshot()` (of 5000) | renderer save | `createKernel` | renderer restore | first new frame, from the call | 30th new frame, from the resolve |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| kwgl-state | SwiftShader, inline | 7.1 | 38 | 9 | 97 | 12 | | |
| kwgl-state | SwiftShader, worker | 9.7 | 42 | 9 | 144 | 12 | | |
| kwgl-state | GPU, inline | 6.3 | 42 | 13 | 140 | 19 | | |
| kwgl-state | GPU, worker | 8.3 | 39 | 11 | 152 | 16 | | |
| kmscube | SwiftShader, inline | (the same runs) | 24 | 2 | 92 | 3 | 96 | 499 |
| kmscube | SwiftShader, worker | | 29 | 2 | 111 | 3 | 145 | 514 |
| kmscube | GPU, inline | | 49 | 9 | 118 | 9 | 130 | 495 |
| kmscube | GPU, worker | | 69 | 12 | 120 | 8 | 148 | 528 |

- **The snapshot point** took 69 ms at most of its 5 s (GPU, worker
  mode).
- **A restore in a new browser** (`--gpu-snapshot save`, then `restore`
  with `--port`, one each; loads 4.8 to 5.9): the snapshot file of
  259 246 970 to 260 426 761 bytes was fetched and decoded in 248 to
  305 ms, then:

  | Saved on, restored on | `createKernel` | renderer's first load (`vm.gl.status.loadMs`) | renderer restore | a new kmscube: first, 30th frame from its start |
  | --- | --- | --- | --- | --- |
  | SwiftShader, the Mac's GPU | 155 | 49 | 21 | 333, 819 |
  | the Mac's GPU, SwiftShader | 823 | 663 | 92 | 320, 826 |
  | SwiftShader, SwiftShader | 807 | 647 | 97 | 345, 956 |

  A SwiftShader restore in a new browser takes 92 to 97 ms in the
  renderer, against 12 ms in the saving page; not examined, perhaps the
  replayed programs compiling cold.
- **Shader compiles do not dominate the restore.** The renderer's restore
  holds every upload, the replay of the journals (which creates every
  shader object; vrend compiles them there) and the read-back of every
  content: 3 to 14 % of `createKernel` in the page, 11 to 14 % in a new
  browser. Programs link at the guest's next draw: kmscube's first new
  frame came 4 to 34 ms after `createKernel` resolved. The whole restore
  of step S stays under 0.16 s in the page and 0.83 s in a new browser
  (1.08 s with the file's fetch and decode), so a vrend patch that
  compiles lazily (skipping the creation-time `vrend_shader_select` while
  replaying) is not needed for these programs.

**The journal's cost** (2026-11-25, Chrome 158.0.8127.88, a quiet
machine: before each run no other benchmark held it, and while the
1-minute load was above 6 the run waited in 5-minute stretches). glmark2
(step c: `glmark2-es2-drm` on screen and
`--off-screen`, `glmark2-es2` under Xvfb on the vtest path, the default
scenes for 5 s each) without and with `--gpu-snapshot`, three runs each,
alternating, inline. The journal walks only the DRM path's SUBMIT_3D
buffers (`kw_vgpu_submit`), so the vtest rows are a control. A session
also differs in more than the journal: the capset profile, the renderer
loaded before the boot. FPS (glmark2's integer FPS), mean (min to max):

| Path | Scene | SwiftShader: without; with; difference | Mac GPU: without; with; difference |
| --- | --- | --- | --- |
| DRM, on screen | build | 978 (968 to 991); 970 (953 to 979); −0.8 % | 5613 (5105 to 5951); 5661 (5572 to 5769); +0.9 % |
| DRM, on screen | texture | 3001 (2940 to 3103); 3021 (2903 to 3101); +0.7 % | 5360 (4699 to 5874); 5562 (5421 to 5664); +3.8 % |
| DRM, on screen | shading (phong) | 631 (629 to 634); 618 (615 to 620); −2.0 % | 5697 (5487 to 5965); 6308 (6066 to 6502); +10.7 % |
| DRM, off screen | build | 1161 (1148 to 1181); 1159 (1150 to 1173); −0.1 % | 11425 (11337 to 11471); 11069 (10832 to 11253); **−3.1 %** |
| DRM, off screen | texture | 3624 (3453 to 3779); 3645 (3567 to 3703); +0.6 % | 10771 (10603 to 10930); 10514 (10171 to 10739); −2.4 % |
| DRM, off screen | shading (phong) | 703 (689 to 710); 692 (686 to 700); −1.5 % | 11543 (11140 to 12057); 11603 (11541 to 11638); +0.5 % |
| vtest, on screen (control) | build | 327 (321 to 336); 323 (321 to 328); −1.1 % | 240 (232 to 251); 243 (237 to 254); +1.1 % |
| vtest, on screen (control) | texture | 428 (400 to 442); 424 (424 to 425); −0.9 % | 194 (185 to 203); 195 (191 to 200); +0.3 % |
| vtest, on screen (control) | shading (phong) | 277 (264 to 287); 274 (269 to 278); −1.3 % | 216 (207 to 228); 222 (210 to 229); +2.5 % |
| vtest, off screen (control) | build | 583 (526 to 613); 585 (571 to 608); +0.4 % | 727 (649 to 876); 1063 (1034 to 1080); +46.2 % |
| vtest, off screen (control) | texture | 757 (617 to 1030); 618 (613 to 627); −18.4 % | 938 (850 to 1067); 1216 (996 to 1372); +29.7 % |
| vtest, off screen (control) | shading (phong) | 555 (515 to 578); 571 (568 to 576); +2.9 % | 645 (635 to 661); 722 (637 to 777); +11.9 % |

The runs' 1-minute loads: 5.26, 4.22, 4.02 without and 4.54, 3.43, 5.85
with on SwiftShader; 3.76, 3.79, 3.62 and 3.95, 4.02, 3.57 on the GPU
(each SwiftShader run left the load at 8.7 to 11.8, so the run after it
waited 5 minutes).

On SwiftShader every DRM scene is within 2 % (−2.0 to +0.7 %). On the GPU
one scene is slower by more than 3 %: DRM off screen, build, 11 425
(11 337 to 11 471) without and 11 069 (10 832 to 11 253) with, −3.1 %, the
ranges apart: 2.8 µs more a frame (87.5 against 90.3 µs; the journal walks
each frame's command buffer once, before the decoder). Its texture scene is
−2.4 % with the ranges overlapping, and the other GPU scenes ran faster
with a session (up to +10.7 %). The control moves more with no journal in
its path (vtest off screen −18 % to +46 %), so three runs do not resolve a
difference of a few percent here. Reported; nothing changed.

## The page

Guest GL (Settings > Display and sound; on by default on Debian where the display
is, `?gl=0` off; web.md, Guest GL) boots with `gl: true` and `gpu: true`,
where the page's build has the renderer and the page's thread has WebGL2;
otherwise the option is disabled with the reason. `?gpu=0` (this load
only; also `?display=0`) leaves the device out: the vtest link alone, for
comparison; `?glload=eager` loads the renderer before the boot. The page builds with `virgl.mjs` and `virgl.wasm` from
`vendor/build/gl-wasm/` (with a local kernel), `KW_GL=<dir>`, or the
release's assets of those names (release.yml attaches them); the dev
server answers `/_gl/virgl.*`, a build emits both into
`/assets/virgl-<hash>/`; only the guest's first GL use fetches them. With GL on
the page adds `kw.gl=1` to the command line, for which the base's
`/etc/profile.d/kw-gl.sh` exports `GALLIUM_DRIVER=virpipe
LIBGL_ALWAYS_SOFTWARE=1` in the guest's shells only where there is no DRM
render node, so plain `eglinfo` or `glmark2-es2` uses virgl: through
`/dev/dri` with the device, through the vtest link without (with the
device, `GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 cmd` takes the
vtest link for one program). KMS clients (kmscube, glmark2-es2-drm) show
on the page's display (Display.tsx, `vm.gl.gpu.drawFrame()`). The Guest GL row in System > Environment says
"on, not loaded yet" until the guest's first GL use, then names the
WebGL2 renderer (unmasked; a software one, SwiftShader, llvmpipe or WARP,
is a warning and a toast) and how long the load took and `vm.gl.stats` with the per-readback
breakdown of the renderer's counters (Stats) and the device's
(`vm.gl.stats.gpu`: presents, parks, time parked, readbacks, errors and
the last one's text; a lost WebGL2 context is a warning row, Context loss); `?glwait=strict` answers busy
waits as vtest does. The browser console has `[unkernel] guest GL: WebGL2
renderer ...`.

Checked 2026-11-21, `test/gl/page-check.mjs --suspend` (the dev server,
the default URL with `?data=0&cpus=1`, worker mode): GL on, `vm.gl.ready`
1.1 s after the page was opened with the renderer not loaded, the row
"on, not loaded yet" and no request for `virgl.*`; Suspend and a plain
load resumed it, still not loaded, the forwarder linked again; after
apt-get the first `eglinfo -B -p gbm` fetched both files (0.4 s after it
started) and got virgl, the load took 0.10 s; Suspend while kmscube ran
was refused with the page's message; a session suspended with `?gl=0`
resumed on the default URL with GL off. Before it, `--xorg` (then with
`?gl=1&data=0&cpus=1`, worker mode): `vm.gl.ready` 2.7 s after the page
was opened; a login shell had no GL variables, `/dev/dri/card0` (video,
0660) and `renderD128` (0666), and `/tmp/.virgl_test`; `apt-get install`
of Mesa, kmscube and X.Org over the page's network (deb.debian.org
through the CORS mirror) took 96 s; then `eglinfo -B -p gbm`: `virgl
(ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)`, OpenGL ES 3.0
Mesa 25.0.7; kmscube (default user) at 55 to 58 fps, 121 presents in the
Guest GL row; X.Org 21.1.16's modesetting driver on `/dev/dri/card0`
("glamor X acceleration enabled on virgl (...)"), on it `glxinfo -B`
(virgl, OpenGL 2.1 compat, GLES 3.0, direct rendering) and glxgears at 60
FPS (page flips at the vblank rate, about 640 presents); X segfaults when
it is ended (SIGTERM; not examined). Before the device the same check
(now `--gpu0`) had the variables and `eglinfo -B -p surfaceless` on
virgl; not rerun since. The built server sends `/assets/virgl-*/virgl.{mjs,wasm}` with
JavaScript and wasm types, br-encoded, immutable (curl, not a browser).
Not checked: with `?gpu=0`, a GL client on the page's display (X.Org's
fbdev driver on kwfb, `sudo Xorg :0`, then `DISPLAY=:0 glmark2-es2`) and
its frame rate (kwfb is read about 50 times a second, at most about 1M
pixels); the device on several CPUs; packages
kept across reloads on the data disk. By hand on GPUs (2026-11-22): the
launcher's kmscube, glmark2 and X + glamor apps (web.md, Launcher) work
in Chrome, Safari and Firefox.

## Testing

```sh
gl/wasm/build.sh && gl/wasm/build.sh native
node gl/wasm/test/check.mjs                  # the module alone, a few s
node gl/wasm/test/check.mjs --gl-flags "--enable-gpu"   # the same on the host's GPU
test/gl/bridge-check.sh --wasm               # the suite on the wasm renderer, about 5 min
test/gl/bridge-check.sh --wasm --keep state  # one test, keep the logs and frames
test/gl/bridge-check.sh --wasm --strict-waits es2  # busy waits as vtest answers them
test/gl/bridge-check.sh --wasm --ubo 12      # the suite with WebGL2's uniform block limits capped as on D3D11 (patch 21)
test/gl/bridge-check.sh --single             # the suite through the page to the native server
test/gl/vtest-check.sh --single              # the native server alone, about 2 min
test/gl/vtest-check.sh --fork                # a server process per client
test/gl/vtest-check.sh --server "$(command -v virgl_test_server)" info es2
test/gl/stream-check.sh state                # the stream link (unix socket) to the relay
test/gl/stream-check.sh --guest state        # the same through the guest's build under qemu-aarch64
node test/gl/debian-disk.mjs                 # the prepared disk, once (skipped when it exists)
node test/gl/unkernel-check.mjs              # unkernel in headless Chromium, about 4 min
node test/gl/unkernel-check.mjs --worker --skip c   # worker mode, without the benchmark
node test/gl/unkernel-check.mjs --drm        # the DRM path (gl and gpu; a bundle with kwvirtio), about 2 min
node test/gl/unkernel-check.mjs --drm --skip c,d --cmd 'modetest -c'   # a command of yours first (as root), its output printed
node test/gl/unkernel-check.mjs --drm --gl-flags ""   # the browser's own WebGL2 (a host with a GPU) instead of SwiftShader
node test/gl/unkernel-check.mjs --drm --eager --skip c   # the renderer loaded before the boot (gl.eager)
node test/gl/unkernel-check.mjs --drm --fail --glfail module   # the renderer fails at first use: what Mesa does, a dumb-buffer KMS client
node test/gl/unkernel-check.mjs --drm --fail --gl-flags "--disable-gpu --disable-software-rasterizer"   # no WebGL2 context: the 2D device
node test/gl/unkernel-check.mjs --drm --skip b,c,d,e --gl-delay 8   # virgl.mjs served 8 s late: the first GET_CAPS waits
node test/gl/unkernel-check.mjs --drm --snapshot --skip a,b,c,d,e,g   # step s: a snapshot with an idle 3D context, restored, the context used again
node test/gl/unkernel-check.mjs --drm --skip a,b,c,d,e,g,h   # step r: a display size change (--resize WxH): the hotplug, kmscube and glmark2-es2-drm at the new mode, the canvas (Display size)
node test/gl/unkernel-check.mjs --drm --lose --skip a,b,c,d,e,g,h,r   # step l: the WebGL2 context lost four ways, new programs after each (Context loss)
# step S in a GPU snapshot session (gl.snapshots): kwgl-state paused at turn 30
# and kmscube while it animates, each snapshotted and restored in the page (The
# machine); the lazy step is judged as eager
node test/gl/unkernel-check.mjs --drm --gpu-snapshot --skip a,b,c,e,g,h,m,r
# every step in a session; step s's idle context is made again by the restore;
# eglinfo must give `virgl (WebGL2)` and OpenGL ES 3.0 (the capset profile's)
node test/gl/unkernel-check.mjs --drm --snapshot --gpu-snapshot --skip c
# S1 up to its snapshot: the snapshot to DIR/gsnap.kwsnap, the browser profile
# (the disk's overlay) kept in DIR
node test/gl/unkernel-check.mjs --drm --gpu-snapshot save --port 8433 --keep-profile --out DIR --skip a,b,c,d,e,g,h,m,r
# that machine restored by a second run, here on the host's GPU: S1's clients go
# on (their turns before the pause must equal the saving run's, those after it
# this renderer's own run of the same command), then a new kmscube (files in
# DIR/restore; once per snapshot)
node test/gl/unkernel-check.mjs --drm --gpu-snapshot restore --port 8433 --keep-profile --out DIR --gl-flags "--enable-gpu"
# a renderer of another build (OTHER/virgl.mjs, virgl.wasm) must refuse it,
# naming the build (files in DIR/restore-error)
node test/gl/unkernel-check.mjs --drm --gpu-snapshot restore --expect-restore-error --virgl OTHER --port 8433 --keep-profile --out DIR
# VirglGpuBackend's snapshot blocker and contexts made again, GpuRenderer's
# context loss, GPU snapshot sessions' save and restore on both sides, the
# snapshot point (drain, second look, limits), the session's eager load, no
# browser
pnpm test:gl-gpu
node --test --test-name-pattern "GPU snapshot sessions" test/api.test.ts   # gl.snapshots on a booted machine (fake renderer, inline and worker mode), no browser
node test/gl/page-check.mjs                  # the page's option (dev server, port 8091, the default URL), about 1 min; needs the internet
node test/gl/page-check.mjs --suspend        # plus suspend and resume before GL use, the refusal while kmscube runs, a session saved without GL
node test/gl/page-check.mjs --lose           # plus the WebGL2 context lost under kmscube: the row's warning, a new kmscube, the row after (Context loss)
node test/gl/page-check.mjs --gpu0           # the same with ?gpu=0 (the vtest link alone)
node test/gl/page-check.mjs --xorg           # plus X.Org's modesetting driver with glamor on the device (reported)
node test/gl/page-check.mjs --no-apt         # without Mesa: GL up, the guest's environment and the display resize (R)
node test/gl/page-check.mjs --no-apt --server http://127.0.0.1:8080   # against a dev server that runs (only read from); --inline for ?worker=0
```

`unkernel-check.mjs` builds what it needs and skips what exists: `pnpm
build` (the page imports `/dist/web.mjs`; `--no-build` skips it), the
prepared disk `vendor/build/gl/debian-gl.img` (`debian-disk.mjs`: boots
Debian on Node with the direct network, apt-installs the packages of
unkernel above as root, powers off cleanly; delete it after a new Debian
image, since its upper layer belongs to the image it was made on), and
`kwgl-state` for the guest (`build-guest-state.sh`). It serves the Debian
image and the disk read-only with Range requests (the guest's writes stay
in the page's memory), and the page boots with `gl: true` and runs: (a)
`eglinfo -B -p surfaceless` on virpipe (the renderer must be `virgl
(...)`); (b) `kwgl-state` interleaved against each client alone, as
`vtest-check.sh state` judges it, and with `--state-ref FILE` (the
`state.txt` that `bridge-check.sh --wasm --keep state` keeps) against the
host's own run, plus the same clients on llvmpipe (reported, not judged);
its frames are written as PPM; (c) glmark2-es2 under Xvfb, the same scenes
at the same size on virgl and on llvmpipe (`--size`, `--scenes`). The
steps' output, the page's log and the guest's console go to `--out`
(default a new `/tmp/kwgl.*`).

Tests: `info` (versions), `es2` and `gl` (glmark2, 16 scenes each; the
`.png` has a frame of each scene), `sdl` (neverball), `weston` (GL
compositor with a GL client), `multi` (six clients at once), `state`
(`kwgl-state.c`: seven surfaceless EGL clients, each with its own
deliberately different GL state set once, take turns frame by frame on the
server under test; each frame's checksum must equal that of the same client
run alone on a reference: the native multi-context server, or with `--wasm`
a second page with a fresh wasm renderer; it covers texture units and
samplers, uniform buffers, blend, colour mask, depth, stencil, cull, polygon
offset, scissor, viewport and depth range, vertex attribute enables, an
occlusion query open across turns, 3D mipmaps through the GL blitter, and
two contexts in one client), `ubo12` (`kwgl-ubo12.c`: a surfaceless
GLES 3 context, twelve uniform blocks in each stage, each its own buffer,
two draws that must read every one); with `KWGL_PAUSE=FRAME:FILE` every client
waits after that turn until the file exists, which step S uses to
snapshot it mid-run). The screenshot tests only know that something
was drawn: look at the frames. With `--wasm` the page's log (the renderer's
stderr included) must have no unexpected line; `--glcheck` logs every
WebGL call that raises an error and `--glcount` the most frequent calls
(both fail that check by design). vtest-check's default server is
`vendor/build/gl-native`; it prints the one it uses. Unix socket paths must
stay under 108 bytes, so the scripts work in `/tmp/kwgl.*`.

Results (2026-11-21, the series of Patches):

| Run | Result |
| --- | --- |
| `bridge-check.sh --wasm` | all pass, logs clean |
| `bridge-check.sh --single` (relay) | all pass on the series before its last patch; not rerun since |
| `vtest-check.sh --single` | all pass, log clean |
| `vtest-check.sh` (multi-context, one process) | all pass, log clean |
| `vtest-check.sh --fork`, `--single --fork` | all pass; in some runs a client killed mid-command leaves a `VTEST_CLIENT_ERROR_COMMAND_DISPATCH` line |
| `stream-check.sh state`, `--guest state` | pass |
| `stream-check.sh info state` | state times out (its clients wait 120 s for replies the relay never brings), also at the commit before unkernel; `state` alone passes. Not examined |
| `unkernel-check.mjs` (inline; `--worker --skip c`) | all pass; Measured |
| `unkernel-check.mjs --drm` (inline; `--worker --skip c`) | all pass; The DRM path, Measured |
| `unkernel-check.mjs --drm --skip c`, lazy and `--eager`; `--fail` both ways; `--gl-delay 8` | all pass (2026-11-21); Loading on first use |
| `page-check.mjs`, `--suspend` | all pass; The page |
| `unkernel-check.mjs --drm --skip c` (inline; `--worker --skip c,d`) with window images (g), `--snapshot` (s) both modes | all pass (2026-11-22); The DRM path |
| `unkernel-check.mjs --drm --lose` (inline, `--worker`), `page-check.mjs --lose`, `test/wland/page-check.mjs --built --gpu`'s loss case | pass (2026-11-22); Context loss |
| `unkernel-check.mjs --drm --skip c` (inline) with multisampling (m, patch 17) | all pass (2026-11-22) |
| `unkernel-check.mjs --drm --skip c` (inline) with texture units (t, patch 20) | all 15 pass, no WebGL error (2026-11-24) |
| `bridge-check.sh --wasm`, `--wasm --ubo 12`, `vtest-check.sh --single` with `ubo12` (patch 21) | all pass, logs clean (2026-11-28) |
| `unkernel-check.mjs --drm --skip a,b,c,d,e,g,h` (step r) and `page-check.mjs --no-apt` (R), inline and worker mode | all pass (2026-11-22); Display size |
| `unkernel-check.mjs --drm --gpu-snapshot --skip c` (step S and every step but glmark2) and `--snapshot --gpu-snapshot --skip c` (inline, SwiftShader) | all pass (2026-12-03); The machine (`gl.snapshots`) |
| step S with `--worker` on SwiftShader, inline and `--worker` on the Mac's GPU; `--gpu-snapshot save` and `restore` from SwiftShader to the GPU and back; `--expect-restore-error` with another build, then `restore` | all pass (2026-12-03); The machine (`gl.snapshots`), Measured |
| step c (glmark2) without and with `--gpu-snapshot`, three runs each on both implementations | all pass (2026-11-25); Measured (the journal's cost) |

Workloads that need no window system of ours (so nothing waits on wland):

| Workload | State |
| --- | --- |
| Xvfb with any X11 GL client (glmark2, SDL games, nested Weston) | works; what the scripts use. Xvfb needs no display device, so the same runs in the guest. |
| Surfaceless EGL through virgl | works with no display server at all (`kwgl-state.c` is one). |
| dEQP-GLES2/GLES3 and piglit | not packaged in Fedora; build from source. This is what Mesa's CI runs for virgl over vtest, with expectation lists in Mesa's tree (`src/gallium/drivers/virgl/ci/`). The best correctness suite now that the basics pass. |
| SDL's `offscreen` video driver | did not go through virgl as is: it picks an EGL device and Mesa then refuses the software driver. Unexplored further. |
| GL as compute (machine learning) | stops at GLES 3.0: no compute shaders, so no llama.cpp. A fragment-shader workload such as TensorFlow.js's WebGL backend is the only kind that could fit; unverified. |

## Open questions

- The DRM path on a GPU: not measured. Each presented frame is a blit and
  `transferToImageBitmap()` of the renderer's canvas, drawn into the
  page's 2D canvas; whether the page's compositor copies it again, and the
  fence rule's effect (`vm.gl.stats.gpu`: parks, parkedMs), are open.

- Readback cost per frame over kwvsock, and when to move it to kwshm: at
  640x480 the guest gets as many frames as a host client through the
  bridge (unkernel, Measured), so kwvsock is not the limit on SwiftShader;
  not measured with a GPU-backed WebGL2, where it may be.
- Frames on the page's display: whether X.Org's fbdev driver on kwfb
  presents virgl's frames as Xvfb does (the driver reads each frame back
  and puts it to X either way), and at what rate.
- Not tried in unkernel: the vtest path and the state checks on the SMP
  kernel (`cpus` > 1; vsock and so GL stay on the owner's thread, as on one
  CPU; the DRM path only as The DRM path says), and the vtest path in
  Firefox and Safari (the DRM path works there, The page).
- Busy waits on a GPU: not measured. On SwiftShader the rules of Busy
  waits remove the per-frame park (4.5 ms, about half of it WebGL's lag
  in telling a fence retired); on a GPU the page's Guest GL row shows the
  per-readback breakdown, and `?glwait=strict` vtest's answers for
  comparison.
- glFinish may return one wait before the GPU is done (Busy waits): a
  program that times the GPU with glFinish alone measures too little.
  Nothing else found relies on it.
- Draw-heavy scenes run at half the relay's rate in the browser; the
  remaining per-draw cost (state calls through emscripten, the base vertex
  emulation's attribute queries) is unmeasured in detail (`--glcount`).

Snapshots with live GL state (2026-11-25; in parentheses what each is
about):

- Other browsers' capsets (`kw_snap.c`'s profile 1; Snapshot sessions):
  profile 1 comes from SwiftShader and this Mac's Metal only. Chrome and
  Edge on Windows (ANGLE on D3D11) and on Linux are not measured: run
  `check.mjs --dump-capsets` there, and `--saved-capsets` both ways,
  before the first public snapshot. A host below the profile boots fresh;
  a change to the profile's shape is profile 2, and its lists are pinned
  by the build id (Snapshot sessions). The uniform size floors that
  `check.mjs` asks of the profile (4096 vertex and fragment, 16384 per
  block) fail on a host that reports less. One phone is measured (Adreno
  640, Chrome 158 on Android, 2026-12-06) and profile 1 is lowered to it;
  other phone GPUs (Mali, PowerVR, Xclipse) are not.
- Formats profile 1 offers that no save keeps (`kw_snap.c`'s sampler list
  against `res_kind`; Save and restore): 22 of its 89 sampler formats. The
  ten compressed ones (ETC2); eleven uncompressed ones not in the readback list (R8, R8G8,
  R8G8B8A8, R8G8B8X8 and L8 SNORM; R9G9B9E5_FLOAT; R32G32B32 FLOAT, UINT and
  SINT; B10G10R10A2 and B10G10R10X2 UNORM); and R8G8_R8B8_422_UNORM. A save
  refuses, -95, while one texture in such a format lives. ETC2 is mandatory
  in OpenGL ES 3.0 and a 10-bit BGRA config a likely pick, so a guest's
  apps may meet it first; an app's ETC2 textures are not measured. The choice (mask them
  out of the profile, where Mesa then decompresses ETC2 itself, to be
  confirmed by a run; add exact paths; or keep the refusal) is made before
  the first public snapshot, together with the Windows and Linux capset
  dumps above, because both change profile 1's lists, which a public
  snapshot then pins by its build id (another build refuses it, ESTALE).
- Large saves (`GPU_POINT_MS`; The machine): worker mode refuses a save
  whose renderer read-back outlasts the snapshot point's 5000 ms, on every
  try and with a full read-back each time; inline lets a late save win.
  kwgl-state's 5.9 MB needed at most 85 ms (Measured); a heavier
  program's state is not measured here, and the cap may have to grow
  with it. A save holds about
  twice the blob in memory at its peak (`kw_vgpu_save`): the blob is one
  allocation of its largest size, every piece counted before identical
  contents are stored once, and a save whose largest size passes 2 GiB is
  refused, -12, however small deduplication would make it. A restore
  hashes every content before it uploads and reads every content back
  after, two passes over the content bytes (Save and restore).
- A park refused in worker mode (kernel.md, Parking; step S): while
  kmscube animates, a save can be refused with `snapshot: errno 16,
  kworker/u4:1[21]:D did not park` (an attempt in 5 of 39 worker-mode
  runs of step S on 2026-11-25, all three attempts in 2 of them; none in
  56 inline runs). Read from the source, not traced: a page flip is an
  atomic nonblocking commit, whose work on the unbound `system_dfl_wq`
  (`commit_tail()`) waits uninterruptibly for the frame's fence; the
  fence signals when `virtio_gpu_dequeue_ctrl_func` runs, work queued
  from the virtio interrupt; in worker mode the renderer answers from
  the page's thread, so an answer that lands while the kernel threads
  park leaves that work behind workers already parked. A guest that
  makes no KMS commit does not meet it.
- The restore-order defect (Save and restore): restored per-slice 3D
  uploads landed after the guest's later full-box upload and a blitter
  render on ANGLE on SwiftShader; reading every texture back hides it.
  Open: a reproduction in the module alone from the captured blob and
  command stream, and a guest-only control (per-slice `TexSubImage3D`, a
  full-box upload, `GenerateMipmap`, no snapshot) to see whether it happens
  without a snapshot; whether to report it to ANGLE follows from that.
- `createKernel({ restore })` was bimodal in twelve quiet runs of step S
  (2026-11-25): about 0.2 s more in three of them, between the renderer's
  load and the kernel's import check (the kernel module, the disks, the
  guest's memory); not split further.
- A SwiftShader renderer restore in a new browser (Measured) takes 92 to
  97 ms, against 12 ms in the saving page; why is open.
- The journal's cost (`kw_vgpu_submit`; Measured): −3.1 % on one GPU scene
  at 11 000 frames a second, while the control path without a journal
  moved more than that between runs.
- Query results (Save and restore, Known limits): a query that ended
  before the snapshot comes back with no GL query run; its result stays in
  the query's buffer, which is saved, but a `GET_QUERY_RESULT` of it after
  the restore is not tested.
- Depth, stencil and multisample contents (Save and restore, Known limits)
  come back as WebGL2's zeros, which a frame in progress at the snapshot
  point, or a program that keeps them across frames without a clear, can
  show. The alternatives, for the maintainer: an exact save (depth through
  a shader that samples it into a colour target, stencil bit by bit through
  the stencil test; multisample contents have no exact path on WebGL2), or
  a session option that refuses a save while such a resource lives, for a
  host that cannot choose its snapshot point. Neither is done: every save
  measured would be refused, and the exact paths cost a draw per resource
  and level in every save and restore.
- Not verified (the profile): which `max_const_buffer_size` index the
  guest's Mesa 25 reads for its fragment stage (vrend's 1 or a newer
  Gallium order's 4, where the profile has 0). Step S's judge's
  DEPTH_STENCIL format numbers are `virgl_hw.h`'s depth and stencil
  formats (checked 2026-12-03).
- Older than snapshots (`kw_virgl.c`, vrend): kw_virgl's poll before each
  guest command does not clear GL errors, so a query never begun and left
  waiting raises 0x502 at each fence retire, and the next command
  buffer's check charges it to that buffer's context, whichever it is.
  Since patch 19 that puts no context in error, but vrend's line names
  that context as one whose call the host dropped, and `stats.glErrors`
  counts it. `vrend_renderer_fill_caps` drains stale GL errors silently;
  vrend reports `max_vertex_attrib_stride` 2048 on a GLES 3.0 host where
  WebGL2 refuses strides above 255.
- The snapshot point's waits (`Kernel.snapshotPoint()`) are plain
  `setTimeout`s: a page frozen during the point thaws to overdue timers
  and refuses (never wrong).
- Not covered (The machine, across implementations): a kmscube animating
  across a restore on the other implementation, and WebGL2
  implementations other than these two.
- A rebuilt renderer refuses every saved GPU snapshot (Build id): any
  change to `gl/wasm` or the virglrenderer source changes the build id
  (-116), so a new `virgl.wasm` needs new snapshots. A host that offers
  saved snapshots can compare the module it serves with the one that
  saved them before the big downloads, and boot fresh when they differ.
- The disk's overlay (a restore in a new page; `gsnap=restore` in
  `drm-page.js`): a restore must come before anything opens the overlay
  for writing, and the overlay lives in the origin's IndexedDB, so a
  snapshot taken to another origin or device needs its overlay with it.
- Test tooling (`unkernel-check.mjs`): Node 26.0.0 hung once in
  `process.exit()` after a check had printed every result (a V8
  background thread waiting for a garbage collection the exiting main
  thread never runs); not again in 32 later runs of the check
  (2026-11-25). `--snapshot` without `--drm` is ignored silently (older
  than snapshots).
