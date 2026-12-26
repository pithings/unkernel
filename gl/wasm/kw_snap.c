// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Snapshot sessions (kw_vgpu_set_profile, kw_virgl.h): what lets a snapshot
// taken while GL programs run be restored, on this renderer or on another
// WebGL2 implementation.
//
//   profile   the guest keeps the capsets it was given across a snapshot, so
//             a session that may be snapshotted gets fixed ones: formats the
//             WebGL2 implementations measured all offer, limits capped,
//             GLES 3.1 and 3.2 features off (the journal does not keep their
//             state), the renderer string pinned (profile_v1, profile_v2).
//   covers    whether this renderer's real capsets cover saved ones: what a
//             restore asks before it puts a guest back (kw_vgpu_covers).
//   tables    per guest context its journal (kw_journal.c) and the resources
//             attached to it; every resource's create arguments. They follow
//             vrend: a context or resource is in them while it exists there.
//   taint     a context whose command buffers vrend did not run as its
//             journal recorded them cannot be saved (kw_snap_tainted).
//   save      the journals' replay streams and every resource's content in a
//             KWGPU1 blob (kw_vgpu_save); restore puts one back into a
//             renderer whose contexts and resources were made again, empty
//             (kw_vgpu_restore).
//
// With the profile none, the default, the hooks return at once.

#include <errno.h> // emscripten's numbers inside; the API answers with KW_VGPU_E* (kw_virgl.h)
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>

#include <emscripten/emscripten.h>

#include <epoxy/gl.h>
#include "virglrenderer.h"
#include "virgl_hw.h"
#include "pipe/p_defines.h"
#include "util/u_format.h"

#include "kw_journal.h"
#include "kw_snap.h"
#include "kw_virgl.h"

#ifndef KW_VGPU_BUILD_ID
#error "KW_VGPU_BUILD_ID: gl/wasm/build.sh defines it"
#endif

// virglrenderer patch 22
bool vrend_renderer_context_in_error(uint32_t ctx_id);

static uint32_t profile;  // KW_VGPU_PROFILE_*
static bool started;      // a capset was given or a context or resource made
static const char *lost;  // kw_snap_lost

// --- the profile ---
//
// Measured 2026-11-24 with gl/wasm/test/check.mjs --dump-capsets (headless
// Chrome 158 on an Apple M5 Pro) on the two WebGL2 implementations of the
// bench: ANGLE on SwiftShader (Vulkan 1.3.0, LLVM 10) and ANGLE on the Mac's
// GPU (Metal). The format lists are the formats both offer: SwiftShader's,
// which are a subset of Metal's in every mask (Metal adds the 16-bit
// normalized formats, EXT_texture_norm16). Both offer no depth-stencil and
// no vertex buffer formats in those masks (vrend fills them only on a
// desktop GL host) and every format as a scanout (left as it is). The limits:
// MAX_SAMPLES 4 and MAX_TEXTURE_SIZE (and the cube size) 4096 for every
// browser of a snapshot session; the GLES 3.0 minimum where a desktop backend
// is known to report less than both (D3D11, Vulkan or GL under Chrome or
// Edge); otherwise, where the two differ, the lower of them. A phone is lower
// still: Adreno 640 under Chrome 158 on Android (gpu-check page, 2026-12-06)
// has no RGTC or BPTC formats, no depth clamp or polygon offset clamp, and
// 4096 bytes of vertex and fragment uniforms, so the profile has none of
// them and that size. gl.md, Snapshots with live GL state, has the values
// side by side, with the reasons.

#define F(x) VIRGL_FORMAT_##x
static const uint16_t sampler_formats[] = {
	F(B8G8R8A8_UNORM), F(B8G8R8X8_UNORM), F(B5G6R5_UNORM), F(R10G10B10A2_UNORM), F(L8_UNORM),
	F(A8_UNORM), F(Z16_UNORM), F(Z32_UNORM), F(Z32_FLOAT), F(S8_UINT_Z24_UNORM), F(Z24X8_UNORM),
	F(R32_FLOAT), F(R32G32_FLOAT), F(R32G32B32_FLOAT), F(R32G32B32A32_FLOAT), F(R8_UNORM),
	F(R8G8_UNORM), F(R8G8B8A8_UNORM), F(R8_SNORM), F(R8G8_SNORM), F(R8G8B8A8_SNORM), F(R16_FLOAT),
	F(R16G16_FLOAT), F(R16G16B16A16_FLOAT), F(B8G8R8A8_SRGB), F(B8G8R8X8_SRGB), F(R8G8B8A8_SRGB),
	F(R11G11B10_FLOAT), F(R9G9B9E5_FLOAT), F(Z32_FLOAT_S8X24_UINT), F(B10G10R10A2_UNORM),
	F(R8G8B8X8_UNORM), F(L8_SNORM), F(L16_FLOAT), F(L32_FLOAT), F(R8_UINT), F(R8G8_UINT),
	F(R8G8B8A8_UINT), F(R8_SINT), F(R8G8_SINT), F(R8G8B8A8_SINT), F(R16_UINT), F(R16G16_UINT),
	F(R16G16B16A16_UINT), F(R16_SINT), F(R16G16_SINT), F(R16G16B16A16_SINT), F(R32_UINT),
	F(R32G32_UINT), F(R32G32B32_UINT), F(R32G32B32A32_UINT), F(R32_SINT), F(R32G32_SINT),
	F(R32G32B32_SINT), F(R32G32B32A32_SINT), F(A8_UINT), F(L8_UINT), F(A8_SINT), F(L8_SINT),
	F(A16_UINT), F(L16_UINT), F(A16_SINT), F(L16_SINT), F(A32_UINT), F(L32_UINT), F(A32_SINT),
	F(L32_SINT), F(R8G8_R8B8_422_UNORM), F(R8G8B8X8_SNORM), F(R8G8B8X8_SRGB), F(R8G8B8X8_UINT),
	F(R8G8B8X8_SINT), F(B10G10R10X2_UNORM), F(R16G16B16X16_FLOAT), F(R16G16B16X16_UINT),
	F(R16G16B16X16_SINT), F(R10G10B10A2_UINT), F(ETC2_RGB8), F(ETC2_SRGB8), F(ETC2_RGB8A1),
	F(ETC2_SRGB8A1), F(ETC2_RGBA8), F(ETC2_SRGBA8), F(ETC2_R11_UNORM), F(ETC2_R11_SNORM),
	F(ETC2_RG11_UNORM), F(ETC2_RG11_SNORM), F(R10G10B10X2_UNORM), F(A4B4G4R4_UNORM),
};

static const uint16_t render_formats[] = {
	F(B8G8R8A8_UNORM), F(B8G8R8X8_UNORM), F(B5G6R5_UNORM), F(R10G10B10A2_UNORM), F(L8_UNORM),
	F(A8_UNORM), F(R32_FLOAT), F(R32G32_FLOAT), F(R32G32B32A32_FLOAT), F(R8_UNORM), F(R8G8_UNORM),
	F(R8G8B8A8_UNORM), F(R16_FLOAT), F(R16G16_FLOAT), F(R16G16B16A16_FLOAT), F(B8G8R8A8_SRGB),
	F(B8G8R8X8_SRGB), F(R8G8B8A8_SRGB), F(R11G11B10_FLOAT), F(B10G10R10A2_UNORM), F(R8G8B8X8_UNORM),
	F(L16_FLOAT), F(L32_FLOAT), F(R8_UINT), F(R8G8_UINT), F(R8G8B8A8_UINT), F(R8_SINT), F(R8G8_SINT),
	F(R8G8B8A8_SINT), F(R16_UINT), F(R16G16_UINT), F(R16G16B16A16_UINT), F(R16_SINT), F(R16G16_SINT),
	F(R16G16B16A16_SINT), F(R32_UINT), F(R32G32_UINT), F(R32G32B32A32_UINT), F(R32_SINT),
	F(R32G32_SINT), F(R32G32B32A32_SINT), F(A8_UINT), F(L8_UINT), F(A8_SINT), F(L8_SINT), F(A16_UINT),
	F(L16_UINT), F(A16_SINT), F(L16_SINT), F(A32_UINT), F(L32_UINT), F(A32_SINT), F(L32_SINT),
	F(R8G8_R8B8_422_UNORM), F(R8G8B8X8_SRGB), F(R8G8B8X8_UINT), F(R8G8B8X8_SINT),
	F(B10G10R10X2_UNORM), F(R16G16B16X16_FLOAT), F(R16G16B16X16_UINT), F(R16G16B16X16_SINT),
	F(R10G10B10A2_UINT), F(R10G10B10X2_UNORM), F(A4B4G4R4_UNORM),
};

static const uint16_t readback_formats[] = {
	F(B8G8R8A8_UNORM), F(B8G8R8X8_UNORM), F(B5G6R5_UNORM), F(R10G10B10A2_UNORM), F(L8_UNORM),
	F(A8_UNORM), F(R32_FLOAT), F(R32G32_FLOAT), F(R32G32B32A32_FLOAT), F(R8_UNORM), F(R8G8_UNORM),
	F(R8G8B8A8_UNORM), F(R16_FLOAT), F(R16G16_FLOAT), F(R16G16B16A16_FLOAT), F(B8G8R8A8_SRGB),
	F(B8G8R8X8_SRGB), F(R8G8B8A8_SRGB), F(R11G11B10_FLOAT), F(R8G8B8X8_UNORM), F(L16_FLOAT),
	F(L32_FLOAT), F(R8_UINT), F(R8G8_UINT), F(R8G8B8A8_UINT), F(R8_SINT), F(R8G8_SINT),
	F(R8G8B8A8_SINT), F(R16_UINT), F(R16G16_UINT), F(R16G16B16A16_UINT), F(R16_SINT), F(R16G16_SINT),
	F(R16G16B16A16_SINT), F(R32_UINT), F(R32G32_UINT), F(R32G32B32A32_UINT), F(R32_SINT),
	F(R32G32_SINT), F(R32G32B32A32_SINT), F(A8_UINT), F(L8_UINT), F(A8_SINT), F(L8_SINT), F(A16_UINT),
	F(L16_UINT), F(A16_SINT), F(L16_SINT), F(A32_UINT), F(L32_UINT), F(A32_SINT), F(L32_SINT),
	F(R8G8_R8B8_422_UNORM), F(R8G8B8X8_SRGB), F(R8G8B8X8_UINT), F(R8G8B8X8_SINT),
	F(R16G16B16X16_FLOAT), F(R16G16B16X16_UINT), F(R16G16B16X16_SINT), F(R10G10B10A2_UINT),
	F(R10G10B10X2_UNORM), F(A4B4G4R4_UNORM),
};

static const uint16_t multisample_formats[] = {
	F(NONE), F(B8G8R8A8_UNORM), F(B8G8R8X8_UNORM), F(B5G6R5_UNORM), F(R10G10B10A2_UNORM), F(L8_UNORM),
	F(A8_UNORM), F(Z16_UNORM), F(Z32_UNORM), F(Z32_FLOAT), F(S8_UINT_Z24_UNORM), F(Z24X8_UNORM),
	F(R32_FLOAT), F(R32G32_FLOAT), F(R32G32B32A32_FLOAT), F(R8_UNORM), F(R8G8_UNORM),
	F(R8G8B8A8_UNORM), F(R16_FLOAT), F(R16G16_FLOAT), F(R16G16B16A16_FLOAT), F(B8G8R8A8_SRGB),
	F(B8G8R8X8_SRGB), F(R8G8B8A8_SRGB), F(R11G11B10_FLOAT), F(Z32_FLOAT_S8X24_UINT),
	F(B10G10R10A2_UNORM), F(R8G8B8X8_UNORM), F(L16_FLOAT), F(L32_FLOAT), F(R8G8_R8B8_422_UNORM),
	F(R8G8B8X8_SRGB), F(B10G10R10X2_UNORM), F(R16G16B16X16_FLOAT), F(R10G10B10X2_UNORM),
	F(A4B4G4R4_UNORM),
};
#undef F

_Static_assert(VIRGL_FORMAT_MAX <= 16 * 32, "a format mask has 16 words");

#define LEN(a) (sizeof(a) / sizeof((a)[0]))
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))

// keep only the formats of LIST (N of them) in M
static void formats_and(struct virgl_supported_format_mask *m, const uint16_t *list, size_t n)
{
	uint32_t keep[16] = { 0 };

	for (size_t i = 0; i < n; i++)
		keep[list[i] / 32] |= 1u << (list[i] % 32);
	for (int w = 0; w < 16; w++)
		m->bitmask[w] &= keep[w];
}

static void profile_v1(struct virgl_caps_v1 *c)
{
	formats_and(&c->sampler, sampler_formats, LEN(sampler_formats));
	formats_and(&c->render, render_formats, LEN(render_formats));
	formats_and(&c->depthstencil, NULL, 0);
	formats_and(&c->vertexbuffer, NULL, 0);
	c->bset.has_tessellation_shaders = 0;
	// from extensions (EXT_depth_clamp, EXT_polygon_offset_clamp) a phone may lack
	c->bset.depth_clip_disable = 0;
	c->bset.polygon_offset_clamp = 0;
	c->max_samples = MIN(c->max_samples, 4); // SwiftShader 4, Metal 8
	// the GLES 3.0 minimum, 12 for the guest: the field counts the default
	// uniform block too (Mesa's virgl gives the guest one less; 12 here gave
	// it OpenGL ES 2.0); 14, 16
	c->max_uniform_blocks = MIN(c->max_uniform_blocks, 13);
	// the GLES 3.0 minimum: D3D11 feature level 10_1 (ES 3.0 in ANGLE) has 512
	// array layers; 2048, 2048
	c->max_texture_array_layers = MIN(c->max_texture_array_layers, 256);
}

static void profile_v2(struct virgl_caps_v2 *c)
{
	formats_and(&c->supported_readback_formats, readback_formats, LEN(readback_formats));
	formats_and(&c->supported_multisample_formats, multisample_formats, LEN(multisample_formats));
	// SwiftShader's value, then Metal's. Point size: Intel's drivers report
	// about 255; the GLES minimum (1) would leave the guest no point sprites
	c->max_aliased_point_size = MIN(c->max_aliased_point_size, 255.0f);               // 1023, 511
	// the GLES 3.0 minimum: ANGLE's D3D11 backend (Chrome, Edge on Windows) reports 2
	c->max_texture_lod_bias = MIN(c->max_texture_lod_bias, 2.0f);                     // 15 on the Mac
	// the GLES 3.0 minimum (64 components): ANGLE's D3D11 backend keeps some of
	// D3D11's 32 output registers for its own varyings
	c->max_vertex_outputs = MIN(c->max_vertex_outputs, 16);                           // 32, 30
	c->uniform_buffer_offset_alignment = MAX(c->uniform_buffer_offset_alignment, 256); // 256, 16
	c->max_texture_2d_size = MIN(c->max_texture_2d_size, 4096);                       // 8192, 16384
	c->max_texture_cube_size = MIN(c->max_texture_cube_size, 4096);                   // 16384, 16384
	// 1024 components, Adreno 640's (ES 3.0's vertex minimum; fragment's is 896)
	for (int i = 0; i < 6; i++)
		c->max_const_buffer_size[i] = MIN(c->max_const_buffer_size[i], 4096);     // 65536, 16384
	c->max_uniform_block_size = MIN(c->max_uniform_block_size, 16384);                // 65536, 16384
	// GLES 3.1 and 3.2 (none offered on either): compute, a framebuffer
	// without attachments, tessellation, shader buffers and images, atomic
	// counters; the journal does not keep their state (kw_journal.c)
	c->capability_bits &= ~(VIRGL_CAP_COMPUTE_SHADER | VIRGL_CAP_FB_NO_ATTACH);
	// EXT_clip_control, which Mali-G57 under Chrome on Android 10 lacks
	c->capability_bits &= ~VIRGL_CAP_CLIP_HALFZ;
	c->max_shader_patch_varyings = 0;
	c->max_shader_buffer_frag_compute = 0;
	c->max_shader_buffer_other_stages = 0;
	c->max_shader_image_frag_compute = 0;
	c->max_shader_image_other_stages = 0;
	c->max_image_samples = 0;
	c->max_compute_work_group_invocations = 0;
	c->max_compute_shared_memory_size = 0;
	memset(c->max_compute_grid_size, 0, sizeof(c->max_compute_grid_size));
	memset(c->max_compute_block_size, 0, sizeof(c->max_compute_block_size));
	c->max_combined_shader_buffers = 0;
	memset(c->max_atomic_counters, 0, sizeof(c->max_atomic_counters));
	memset(c->max_atomic_counter_buffers, 0, sizeof(c->max_atomic_counter_buffers));
	c->max_combined_atomic_counters = 0;
	c->max_combined_atomic_counter_buffers = 0;
	c->max_tcs_outputs = 0;
	c->max_tes_outputs = 0;
	memset(c->max_shader_storage_blocks, 0, sizeof(c->max_shader_storage_blocks));
	// the guest's GL_RENDERER is "virgl (" this ")"
	memset(c->renderer, 0, sizeof(c->renderer));
	strcpy(c->renderer, "WebGL2");
}

void kw_snap_capset(uint8_t *caps, uint32_t size)
{
	started = true;
	if (profile != KW_VGPU_PROFILE_WEBGL2_V1)
		return;
	if (size >= sizeof(struct virgl_caps_v1))
		profile_v1((struct virgl_caps_v1 *)caps);
	if (size >= sizeof(struct virgl_caps_v2))
		profile_v2((struct virgl_caps_v2 *)caps);
}

EMSCRIPTEN_KEEPALIVE int kw_vgpu_set_profile(uint32_t p)
{
	if (p != KW_VGPU_PROFILE_NONE && p != KW_VGPU_PROFILE_WEBGL2_V1)
		return -KW_VGPU_EINVAL;
	if (started)
		return -KW_VGPU_EBUSY;
	profile = p;
	return 0;
}

EMSCRIPTEN_KEEPALIVE const char *kw_vgpu_build_id(void)
{
	return KW_VGPU_BUILD_ID;
}

// --- coverage: every field of struct virgl_caps_v2, in order, and what a
// saved value must be to the real one ---

enum {
	MASK,  // a subset (bits in EQ: the same)
	LE,    // a maximum: <=
	LE_F,  // a float maximum: <=
	GE_F,  // a float minimum: >=
	LE_I,  // a signed maximum: <=
	GE_I,  // a signed minimum: >=
	ALIGN, // an alignment: a multiple of the real one (any, if that is 0)
	EQ,    // the same
	ANY,   // not compared (the renderer string)
};

static const struct field {
	const char *name;
	uint16_t off, n; // bytes, words
	uint8_t kind;
	uint32_t eq;     // MASK: bits that say what the host is, not what it can do
} fields[] = {
#define FIELD(f, kind, ...) { #f, offsetof(struct virgl_caps_v2, f), \
		sizeof(((struct virgl_caps_v2 *)0)->f) / 4, kind, __VA_ARGS__ }
	FIELD(v1.max_version, LE),
	FIELD(v1.sampler, MASK),
	FIELD(v1.render, MASK),
	FIELD(v1.depthstencil, MASK),
	FIELD(v1.vertexbuffer, MASK),
	FIELD(v1.bset, MASK),
	FIELD(v1.glsl_level, LE),
	FIELD(v1.max_texture_array_layers, LE),
	FIELD(v1.max_streamout_buffers, LE),
	FIELD(v1.max_dual_source_render_targets, LE),
	FIELD(v1.max_render_targets, LE),
	FIELD(v1.max_samples, LE),
	FIELD(v1.prim_mask, MASK),
	FIELD(v1.max_tbo_size, LE),
	FIELD(v1.max_uniform_blocks, LE),
	FIELD(v1.max_viewports, LE),
	FIELD(v1.max_texture_gather_components, LE),
	FIELD(min_aliased_point_size, GE_F),
	FIELD(max_aliased_point_size, LE_F),
	FIELD(min_smooth_point_size, GE_F),
	FIELD(max_smooth_point_size, LE_F),
	FIELD(min_aliased_line_width, GE_F),
	FIELD(max_aliased_line_width, LE_F),
	FIELD(min_smooth_line_width, GE_F),
	FIELD(max_smooth_line_width, LE_F),
	FIELD(max_texture_lod_bias, LE_F),
	FIELD(max_geom_output_vertices, LE),
	FIELD(max_geom_total_output_components, LE),
	FIELD(max_vertex_outputs, LE),
	FIELD(max_vertex_attribs, LE),
	FIELD(max_shader_patch_varyings, LE),
	FIELD(min_texel_offset, GE_I),
	FIELD(max_texel_offset, LE_I),
	FIELD(min_texture_gather_offset, GE_I),
	FIELD(max_texture_gather_offset, LE_I),
	FIELD(texture_buffer_offset_alignment, ALIGN),
	FIELD(uniform_buffer_offset_alignment, ALIGN),
	FIELD(shader_buffer_offset_alignment, ALIGN),
	FIELD(capability_bits, MASK, VIRGL_CAP_HOST_IS_GLES | VIRGL_CAP_BGRA_SRGB_IS_EMULATED),
	FIELD(sample_locations, EQ),
	FIELD(max_vertex_attrib_stride, LE),
	FIELD(max_shader_buffer_frag_compute, LE),
	FIELD(max_shader_buffer_other_stages, LE),
	FIELD(max_shader_image_frag_compute, LE),
	FIELD(max_shader_image_other_stages, LE),
	FIELD(max_image_samples, LE),
	FIELD(max_compute_work_group_invocations, LE),
	FIELD(max_compute_shared_memory_size, LE),
	FIELD(max_compute_grid_size, LE),
	FIELD(max_compute_block_size, LE),
	FIELD(max_texture_2d_size, LE),
	FIELD(max_texture_3d_size, LE),
	FIELD(max_texture_cube_size, LE),
	FIELD(max_combined_shader_buffers, LE),
	FIELD(max_atomic_counters, LE),
	FIELD(max_atomic_counter_buffers, LE),
	FIELD(max_combined_atomic_counters, LE),
	FIELD(max_combined_atomic_counter_buffers, LE),
	FIELD(host_feature_check_version, LE),
	FIELD(supported_readback_formats, MASK),
	FIELD(scanout, MASK),
	FIELD(capability_bits_v2, MASK, VIRGL_CAP_V2_DIFFERENT_GPU | VIRGL_CAP_V2_SCANOUT_USES_GBM),
	FIELD(max_video_memory, LE),
	FIELD(renderer, ANY),
	FIELD(max_anisotropy, LE_F),
	FIELD(max_texture_samplers, LE),
	FIELD(supported_multisample_formats, MASK),
	FIELD(max_const_buffer_size, LE),
	FIELD(num_video_caps, EQ),
	FIELD(video_caps, EQ),
	FIELD(max_uniform_block_size, LE),
	FIELD(max_tcs_outputs, LE),
	FIELD(max_tes_outputs, LE),
	FIELD(max_shader_storage_blocks, LE),
#undef FIELD
};

// The table above names every word of the struct once, in order: a field
// added to struct virgl_caps_v2 and not here makes kw_vgpu_covers refuse.
static bool fields_whole(void)
{
	uint32_t at = 0;

	for (size_t i = 0; i < LEN(fields); i++) {
		if (fields[i].off != at)
			return false;
		at += 4 * fields[i].n;
	}
	return at == sizeof(struct virgl_caps_v2);
}

static bool word_covered(const struct field *f, uint32_t saved, uint32_t real)
{
	float fs, fr;
	int32_t is, ir;

	memcpy(&fs, &saved, 4);
	memcpy(&fr, &real, 4);
	memcpy(&is, &saved, 4);
	memcpy(&ir, &real, 4);
	switch (f->kind) {
	case MASK:
		return !(saved & ~real) && !((saved ^ real) & f->eq);
	case LE:
		return saved <= real;
	case LE_F:
		return fs <= fr; // a NaN is not covered
	case GE_F:
		return fs >= fr;
	case LE_I:
		return is <= ir;
	case GE_I:
		return is >= ir;
	case ALIGN:
		return !real || (saved && saved % real == 0);
	case EQ:
		return saved == real;
	default:
		return true;
	}
}

EMSCRIPTEN_KEEPALIVE int kw_vgpu_covers(uint32_t id, const uint8_t *saved, uint32_t len)
{
	union {
		struct virgl_caps_v2 caps;
		uint32_t w[sizeof(struct virgl_caps_v2) / 4];
	} real, s;
	uint32_t ver;
	int size;

	if (!fields_whole()) {
		fprintf(stderr, "kw_virgl: kw_snap.c's capset fields do not match struct virgl_caps_v2\n");
		return -KW_VGPU_EINVAL;
	}
	size = kw_vgpu_real_capset(id, (uint8_t *)real.w, sizeof(real), &ver);
	if (size == -ENODEV)
		return -KW_VGPU_ENODEV;
	if (size <= 0 || !saved)
		return -KW_VGPU_EINVAL;
	if (len != (uint32_t)size) {
		fprintf(stderr, "kw_virgl: capset %u is %d bytes here, %u saved: not covered\n", id, size, len);
		return 0;
	}
	memcpy(s.w, saved, len);
	for (size_t i = 0; i < LEN(fields); i++) {
		const struct field *f = &fields[i];

		if (f->off + 4u * f->n > len)
			break;
		for (uint32_t k = 0; k < f->n; k++) {
			uint32_t a = s.w[f->off / 4 + k], b = real.w[f->off / 4 + k];

			if (!word_covered(f, a, b)) {
				fprintf(stderr, "kw_virgl: capset %u is not covered: %s[%u] is 0x%x saved, 0x%x here\n",
					id, f->name, k, a, b);
				return 0;
			}
		}
	}
	return 1;
}

// --- the tables ---

// a hash map of nonzero u32 keys (open addressing, linear probing)
struct map {
	uint32_t *keys;
	void **vals;
	uint32_t cap, n;
};

static uint32_t home(const struct map *m, uint32_t key)
{
	return (key * 2654435761u) & (m->cap - 1);
}

static int map_find(const struct map *m, uint32_t key)
{
	if (!m->cap || !key)
		return -1;
	for (uint32_t i = home(m, key);; i = (i + 1) & (m->cap - 1)) {
		if (m->keys[i] == key)
			return (int)i;
		if (!m->keys[i])
			return -1;
	}
}

static void map_place(struct map *m, uint32_t key, void *val)
{
	uint32_t i = home(m, key);

	while (m->keys[i])
		i = (i + 1) & (m->cap - 1);
	m->keys[i] = key;
	m->vals[i] = val;
	m->n++;
}

static bool map_put(struct map *m, uint32_t key, void *val)
{
	int i = map_find(m, key);

	if (!key) // the mark of an empty slot
		return false;
	if (i >= 0) {
		m->vals[i] = val;
		return true;
	}
	if (4 * (m->n + 1) > 3 * m->cap) {
		struct map g = { 0 };

		g.cap = m->cap ? 2 * m->cap : 64;
		g.keys = calloc(g.cap, sizeof(*g.keys));
		g.vals = calloc(g.cap, sizeof(*g.vals));
		if (!g.keys || !g.vals) {
			free(g.keys);
			free(g.vals);
			return false;
		}
		for (uint32_t k = 0; k < m->cap; k++)
			if (m->keys[k])
				map_place(&g, m->keys[k], m->vals[k]);
		free(m->keys);
		free(m->vals);
		*m = g;
	}
	map_place(m, key, val);
	return true;
}

// KEY leaves M (the entries after it in its run move back); its value, or NULL
static void *map_del(struct map *m, uint32_t key)
{
	int i = map_find(m, key);
	uint32_t hole, j, mask = m->cap - 1;
	void *val;

	if (i < 0)
		return NULL;
	val = m->vals[i];
	hole = j = (uint32_t)i;
	for (;;) {
		j = (j + 1) & mask;
		if (!m->keys[j])
			break;
		// an entry may fill the hole when the hole lies between its home and it
		if (((j - home(m, m->keys[j])) & mask) >= ((j - hole) & mask)) {
			m->keys[hole] = m->keys[j];
			m->vals[hole] = m->vals[j];
			hole = j;
		}
	}
	m->keys[hole] = 0;
	m->vals[hole] = NULL;
	m->n--;
	return val;
}

static void map_free(struct map *m)
{
	free(m->keys);
	free(m->vals);
	memset(m, 0, sizeof(*m));
}

struct ctx {
	uint32_t id;          // the guest's
	struct kw_journal *j; // NULL: none could be made (kw_snap_tainted says so)
	struct map res;       // the resources attached (keys only)
	bool told;            // its taint was logged
	bool ran;             // a command buffer was submitted (a restore wants none)
};

static struct ctx *ctxs;               // the contexts, in no order
static uint32_t nctx, capctx;
static struct map resources;           // handle -> struct virgl_renderer_resource_create_args *

static void lose(const char *what, uint32_t id)
{
	if (lost)
		return;
	lost = "a table of the snapshot session lost a record (out of memory)";
	fprintf(stderr, "kw_virgl: out of memory recording %s %u: no snapshot of this session can be saved\n", what, id);
}

static struct ctx *ctx_find(uint32_t id)
{
	for (uint32_t i = 0; i < nctx; i++)
		if (ctxs[i].id == id)
			return &ctxs[i];
	return NULL;
}

void kw_snap_ctx_created(uint32_t ctx)
{
	struct ctx *c;

	started = true;
	if (!profile)
		return;
	// vrend answers 0 to a second create of a context it has (one context)
	if (ctx_find(ctx))
		return;
	if (nctx == capctx) {
		uint32_t cap = capctx ? 2 * capctx : 16;
		struct ctx *n = realloc(ctxs, cap * sizeof(*n));

		if (!n) {
			lose("context", ctx);
			return;
		}
		ctxs = n;
		capctx = cap;
	}
	c = &ctxs[nctx++];
	memset(c, 0, sizeof(*c));
	c->id = ctx;
	c->j = kw_journal_new();
}

void kw_snap_ctx_destroyed(uint32_t ctx)
{
	struct ctx *c;

	if (!profile || !(c = ctx_find(ctx)))
		return;
	kw_journal_free(c->j);
	map_free(&c->res);
	*c = ctxs[--nctx];
}

void kw_snap_res_created(const struct virgl_renderer_resource_create_args *args)
{
	struct virgl_renderer_resource_create_args *r;

	started = true;
	if (!profile)
		return;
	r = malloc(sizeof(*r));
	if (!r || !map_put(&resources, args->handle, r)) {
		free(r);
		lose("resource", args->handle);
		return;
	}
	*r = *args;
}

// vrend detaches a resource it frees from every context
void kw_snap_res_unref(uint32_t res)
{
	void *r;

	if (!profile || !(r = map_del(&resources, res)))
		return;
	free(r);
	for (uint32_t i = 0; i < nctx; i++)
		map_del(&ctxs[i].res, res);
}

// vrend attaches only a resource and a context that both exist
void kw_snap_attached(uint32_t ctx, uint32_t res)
{
	struct ctx *c;

	if (!profile || !(c = ctx_find(ctx)) || map_find(&resources, res) < 0)
		return;
	if (!map_put(&c->res, res, NULL))
		lose("attachment of resource", res);
}

void kw_snap_detached(uint32_t ctx, uint32_t res)
{
	struct ctx *c;

	if (profile && (c = ctx_find(ctx)))
		map_del(&c->res, res);
}

struct kw_journal *kw_snap_journal(uint32_t ctx)
{
	struct ctx *c;

	if (!profile || !(c = ctx_find(ctx)))
		return NULL;
	return c->j;
}

// The taint rule: a context's journal says what its command buffers did only
// while vrend ran them as recorded. A refused buffer (the decoder stopped,
// with the rest journaled) or a context error (vrend's in_error: the decoder
// goes on and the buffer may be answered 0, but every later draw is refused;
// with VIRGL_RENDERER_COARSE_GL_ERRORS a GL_OUT_OF_MEMORY fails the buffer
// after all of it ran, while any other host GL error only drops its call,
// patch 19) taints it for good. Logged once per context.
static const char *ctx_tainted(struct ctx *c)
{
	const char *why;

	if (!c->j) {
		why = "no journal (out of memory)";
	} else {
		if (!kw_journal_tainted(c->j) && vrend_renderer_context_in_error(c->id + KW_VGPU_CTX_BASE))
			kw_journal_taint(c->j, "the renderer put it in error (a context error, logged above)");
		why = kw_journal_tainted(c->j);
	}
	if (why && !c->told) {
		c->told = true;
		fprintf(stderr, "kw_virgl: context %u can no longer be saved in a snapshot: %s\n", c->id, why);
	}
	return why;
}

void kw_snap_submitted(uint32_t ctx, int ret)
{
	struct ctx *c;
	char why[64];

	if (!profile || !(c = ctx_find(ctx)))
		return;
	c->ran = true;
	if (ret && c->j) {
		snprintf(why, sizeof(why), "the renderer refused a command buffer (error %d)", ret);
		kw_journal_taint(c->j, why);
	}
	ctx_tainted(c);
}

const char *kw_snap_lost(void)
{
	return lost;
}

const char *kw_snap_tainted(uint32_t ctx)
{
	struct ctx *c = ctx_find(ctx);

	return c ? ctx_tainted(c) : "no such context";
}

bool kw_snap_res_alive(uint32_t ctx, uint32_t res)
{
	struct ctx *c = ctx_find(ctx);

	return c && map_find(&c->res, res) >= 0;
}

// --- save and restore: the KWGPU1 blob (.agents/gl.md has its layout) ---
//
// A save refuses first, in this order: no renderer (ENODEV); no profile
// (ENOTSUP); the WebGL context lost, a table record lost, a context in error
// (EIO); a resource it cannot read back exactly (ENOTSUP, named); a vtest
// client open, a query active, a query ended whose result was not asked for
// yet, stream-out targets set, a query result the guest waits for still to
// come (EBUSY). Then it writes the blob into one allocation of its largest
// size (at most 2 GiB, before identical contents are stored once): the
// header, the profiled capsets, the WebGL renderer's name, per context its
// attachments and its journal's replay stream, per resource its create
// arguments and pieces (a buffer's bytes; a texture's levels times layers,
// faces or slices), read back into the blob through vrend's transfer path
// on context 0, as the guest's own TRANSFER_FROM_HOST_3D, each stored once
// (by XXH64, the bytes compared), then the contents' table (ascending, no
// overlap). A restore checks everything before it changes anything (each
// content's bytes against its hash too), uploads the contents
// (TRANSFER_TO_HOST_3D's path on context 0), replays each context's stream
// as a SUBMIT_3D of that context (its journal records it again), and reads
// every content back, buffers' and textures', against the saved hashes.

static const uint8_t magic[8] = { 'K', 'W', 'G', 'P', 'U', '1', '\n', 0 };

// the header: byte offsets of its fields (little-endian u32 words)
enum {
	H_BUILD = 8,      // 16 bytes: kw_vgpu_build_id()
	H_SIZE = 24,      // the header's size
	H_PROFILE = 28,
	H_CAPSET1 = 32,   // offset, size, version
	H_CAPSET2 = 44,   // offset, size, version
	H_RENDERER = 56,  // offset, length
	H_CONTEXTS = 64,  // offset, count
	H_RESOURCES = 72, // offset, count
	H_CONTENTS = 80,  // offset, count
	H_DATA = 88,      // offset, length
	H_END = 96,
};

enum { KIND_CLEARED, KIND_CONTENT };
#define RES_WORDS 13      // the 11 create arguments, the kind, the number of pieces
#define CONTENT_BYTES 16  // hash (2 words), offset in the data, size
#define MAX_LEVELS 16     // vrend's VR_MAX_TEXTURE_2D_LEVELS is 15

_Static_assert(sizeof(KW_VGPU_BUILD_ID) == 17, "the build id is 16 hex digits");
_Static_assert(sizeof(struct virgl_renderer_resource_create_args) == 44, "11 words of create arguments");

typedef struct virgl_renderer_resource_create_args res_args;

struct content {
	uint64_t hash;
	uint32_t off, size; // in the data
};

static uint8_t *saved;          // the last save's blob
static uint32_t saved_len;
static uint32_t snap_stats[4];  // kw_vgpu_snap_stats
static uint32_t replay_ctx;     // the context kw_journal_replay runs for

// XXH64 with seed 0 (xxHash's spec), over the bytes as they are
#define XP1 0x9E3779B185EBCA87ull
#define XP2 0xC2B2AE3D27D4EB4Full
#define XP3 0x165667B19E3779F9ull
#define XP4 0x85EBCA77C2B2AE63ull
#define XP5 0x27D4EB2F165667C5ull

static uint64_t rotl64(uint64_t x, int r)
{
	return x << r | x >> (64 - r);
}

static uint64_t get64(const uint8_t *p)
{
	uint64_t v;

	memcpy(&v, p, 8); // wasm is little-endian
	return v;
}

static uint64_t xxh_round(uint64_t acc, uint64_t in)
{
	return rotl64(acc + in * XP2, 31) * XP1;
}

static uint64_t xxh_merge(uint64_t acc, uint64_t v)
{
	return (acc ^ xxh_round(0, v)) * XP1 + XP4;
}

static uint64_t xxh64(const uint8_t *p, size_t n)
{
	const uint8_t *end = p + n;
	uint64_t h;

	if (n >= 32) {
		uint64_t v1 = XP1 + XP2, v2 = XP2, v3 = 0, v4 = 0 - XP1;

		do {
			v1 = xxh_round(v1, get64(p));
			v2 = xxh_round(v2, get64(p + 8));
			v3 = xxh_round(v3, get64(p + 16));
			v4 = xxh_round(v4, get64(p + 24));
			p += 32;
		} while (end - p >= 32);
		h = rotl64(v1, 1) + rotl64(v2, 7) + rotl64(v3, 12) + rotl64(v4, 18);
		h = xxh_merge(xxh_merge(xxh_merge(xxh_merge(h, v1), v2), v3), v4);
	} else {
		h = XP5;
	}
	h += n;
	for (; end - p >= 8; p += 8)
		h = rotl64(h ^ xxh_round(0, get64(p)), 27) * XP1 + XP4;
	if (end - p >= 4) {
		uint32_t w;

		memcpy(&w, p, 4);
		h = rotl64(h ^ w * XP1, 23) * XP2 + XP3;
		p += 4;
	}
	for (; p < end; p++)
		h = rotl64(h ^ *p * XP5, 11) * XP1;
	h ^= h >> 33;
	h *= XP2;
	h ^= h >> 29;
	h *= XP3;
	return h ^ h >> 32;
}

static void put32(uint8_t *p, uint32_t v)
{
	memcpy(p, &v, 4);
}

static uint32_t get32(const uint8_t *p)
{
	uint32_t v;

	memcpy(&v, p, 4);
	return v;
}

static uint64_t pad4(uint64_t n)
{
	return (n + 3) & ~(uint64_t)3;
}

static int u32_order(const void *a, const void *b)
{
	uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;

	return x < y ? -1 : x > y;
}

// the keys of M, ascending (NULL when out of memory; *N their count)
static uint32_t *map_keys(const struct map *m, uint32_t *n)
{
	uint32_t *k = malloc(((size_t)m->n + 1) * sizeof(*k));

	*n = 0;
	if (!k)
		return NULL;
	for (uint32_t i = 0; i < m->cap; i++)
		if (m->keys[i])
			k[(*n)++] = m->keys[i];
	qsort(k, *n, sizeof(*k), u32_order);
	return k;
}

static int ctx_order(const void *a, const void *b)
{
	return u32_order(&ctxs[*(const uint32_t *)a].id, &ctxs[*(const uint32_t *)b].id);
}

// a format util_format describes: a number past the table, or a gap in it
// (a zeroed entry here, NULL in other Mesa versions), has no block size, so
// no stride or block count may be asked of it (a division by zero in wasm)
static bool format_known(uint32_t format)
{
	const struct util_format_description *d;

	if (format >= VIRGL_FORMAT_MAX)
		return false;
	d = util_format_description((enum pipe_format)format);
	return d && d->name;
}

static const char *format_name(uint32_t format)
{
	return format_known(format) ? util_format_name((enum pipe_format)format) : "an unknown format";
}

// vrend keeps a subsampled format (R8G8_R8B8_422: 2x1 blocks) as RGBA8 a
// pixel, so the guest's transfers of one fail: no exact path
static bool pixel_blocks(uint32_t format)
{
	return util_format_get_blockwidth((enum pipe_format)format) == 1 &&
	       util_format_get_blockheight((enum pipe_format)format) == 1;
}

// --- the kinds and the pieces ---

static bool is_texture(uint32_t target)
{
	return target == PIPE_TEXTURE_2D || target == PIPE_TEXTURE_RECT || target == PIPE_TEXTURE_2D_ARRAY ||
	       target == PIPE_TEXTURE_CUBE || target == PIPE_TEXTURE_3D;
}

// depth, stencil, multisample: no content is saved (WebGL2 reads none of
// them back exactly); restored as made, which WebGL2 fills with zeros (depth
// 0.0, stencil 0, every sample 0): gl.md, Save and restore, says what that loses
static bool res_cleared(const res_args *a)
{
	return a->target != PIPE_BUFFER &&
	       (a->nr_samples > 1 ||
		(format_known(a->format) && util_format_is_depth_or_stencil((enum pipe_format)a->format)));
}

// What a save does with resource A: KIND_CONTENT or KIND_CLEARED; -1 when it
// cannot be saved exactly (named on stderr). READBACK: the formats the
// profiled capset says read back (vrend's VIRGL_TEXTURE_CAN_READBACK).
static int res_kind(const res_args *a, const struct virgl_supported_format_mask *readback)
{
	if (a->target == PIPE_BUFFER)
		return KIND_CONTENT;
	if (res_cleared(a))
		return KIND_CLEARED;
	if (!is_texture(a->target) || a->last_level >= MAX_LEVELS) {
		fprintf(stderr, "kw_virgl: save: resource %u is a texture of target %u with %u levels, which a save does not read back\n",
			a->handle, a->target, a->last_level + 1);
		return -1;
	}
	if (!format_known(a->format) || !(readback->bitmask[a->format / 32] >> (a->format % 32) & 1)) {
		fprintf(stderr, "kw_virgl: save: resource %u is in %s (%u), which the profile does not read back: not saved approximately\n",
			a->handle, format_name(a->format), a->format);
		return -1;
	}
	if (!pixel_blocks(a->format)) {
		fprintf(stderr, "kw_virgl: save: resource %u is in %s (%u), whose blocks vrend's transfers do not keep: not saved approximately\n",
			a->handle, format_name(a->format), a->format);
		return -1;
	}
	return KIND_CONTENT;
}

// a size at LEVEL (vrend's u_minify)
static uint32_t minify(uint32_t v, uint32_t level)
{
	return level < 32 && v >> level ? v >> level : 1;
}

// a texture's layers at LEVEL: array layers, cube faces, 3D slices
static uint32_t res_layers(const res_args *a, uint32_t level)
{
	switch (a->target) {
	case PIPE_TEXTURE_3D:
		return minify(a->depth, level);
	case PIPE_TEXTURE_2D_ARRAY:
	case PIPE_TEXTURE_CUBE:
		return a->array_size;
	default:
		return 1;
	}
}

static uint64_t res_pieces(const res_args *a)
{
	uint64_t n = 0;

	if (a->target == PIPE_BUFFER)
		return 1;
	for (uint32_t l = 0; l <= a->last_level && l < MAX_LEVELS; l++)
		n += res_layers(a, l);
	return n;
}

// a piece at LEVEL, packed as the guest's transfers pack it: its box's
// width and height, the bytes of a row (of blocks) and the rows; a buffer
// is one row of its width in bytes
struct piece {
	uint32_t level, layer, w, h, stride, rows;
	uint64_t size;
};

static void piece_at(const res_args *a, uint32_t level, uint32_t layer, struct piece *p)
{
	p->level = level;
	p->layer = layer;
	if (a->target == PIPE_BUFFER) {
		p->w = p->stride = a->width;
		p->h = p->rows = 1;
	} else {
		p->w = minify(a->width, level);
		p->h = minify(a->height, level);
		p->stride = util_format_get_stride((enum pipe_format)a->format, p->w);
		p->rows = util_format_get_nblocksy((enum pipe_format)a->format, p->h);
	}
	p->size = (uint64_t)p->stride * p->rows;
}

// the next piece after P (level-major), or false after the last
static bool piece_next(const res_args *a, struct piece *p)
{
	if (a->target == PIPE_BUFFER)
		return false;
	if (p->layer + 1 < res_layers(a, p->level)) {
		piece_at(a, p->level, p->layer + 1, p);
		return true;
	}
	if (p->level >= a->last_level)
		return false;
	piece_at(a, p->level + 1, 0, p);
	return true;
}

// TRANSFER_FROM_HOST_3D (READ) or TO_HOST_3D of piece P on context 0: 0 or
// the renderer's error
static int piece_transfer(const res_args *a, const struct piece *p, uint8_t *bytes, bool read)
{
	struct virgl_box box = { 0, 0, p->layer, p->w, p->h, 1 };
	struct iovec iov = { bytes, (size_t)p->size };
	uint32_t stride = a->target == PIPE_BUFFER ? 0 : p->stride;
	uint32_t layer_stride = a->target == PIPE_BUFFER ? 0 : p->stride * p->rows;

	if (!p->size)
		return 0;
	return read ? virgl_renderer_transfer_read_iov(a->handle, 0, p->level, stride, layer_stride, &box, 0, &iov, 1)
		    : virgl_renderer_transfer_write_iov(a->handle, 0, p->level, stride, layer_stride, &box, 0, &iov, 1);
}

// --- save ---

static bool replay_res_alive(uint32_t res)
{
	return kw_snap_res_alive(replay_ctx, res);
}

struct emit_to {
	uint8_t *p;
	uint64_t at, end;
};

static int emit_count(void *arg, const uint32_t *pkt, uint32_t ndw)
{
	(void)pkt;
	*(uint64_t *)arg += ndw;
	return 0;
}

static int emit_copy(void *arg, const uint32_t *pkt, uint32_t ndw)
{
	struct emit_to *e = arg;

	if (4 * (uint64_t)ndw > e->end - e->at)
		return -1; // a second walk that gives more than the first did
	memcpy(e->p + e->at, pkt, 4 * (size_t)ndw);
	e->at += 4 * (uint64_t)ndw;
	return 0;
}

// kw_journal_replay of context C into EMIT: 0 or a KW_VGPU_E* error
static int replay(const struct ctx *c, int (*emit)(void *, const uint32_t *, uint32_t), void *arg)
{
	int r;

	replay_ctx = c->id;
	r = kw_journal_replay(c->j, replay_res_alive, emit, arg);
	replay_ctx = 0;
	if (r == -ENOMEM) {
		fprintf(stderr, "kw_virgl: save: the journal of context %u lost a packet (out of memory)\n", c->id);
		return -KW_VGPU_ENOMEM;
	}
	if (r < 0) {
		fprintf(stderr, "kw_virgl: save: the journal of context %u replayed differently twice\n", c->id);
		return -KW_VGPU_EIO;
	}
	return 0;
}

// CONTENTS[0..*N) indexed by SLOTS (open addressing on the hash, MASK + 1
// slots holding an index + 1): the index of the bytes at DATA + OFF that are
// stored already, or a new one (*fresh)
static uint32_t content_put(struct content *contents, uint32_t *n, uint32_t *slots, uint32_t mask,
			    const uint8_t *data, uint64_t hash, uint32_t off, uint32_t size, bool *fresh)
{
	uint32_t i = (uint32_t)hash & mask;

	for (; slots[i]; i = (i + 1) & mask) {
		const struct content *c = &contents[slots[i] - 1];

		if (c->hash == hash && c->size == size && !memcmp(data + c->off, data + off, size)) {
			*fresh = false;
			return slots[i] - 1;
		}
	}
	contents[*n] = (struct content){ hash, off, size };
	slots[i] = ++*n;
	*fresh = true;
	return *n - 1;
}

// kw_journal_busy's flags, as a save names them
static const struct {
	int flag;
	const char *what;
} busy_what[] = {
	{ KW_JOURNAL_BUSY_QUERY, "a query active" },
	{ KW_JOURNAL_BUSY_RESULT, "a query ended whose result it has not asked for yet" },
	{ KW_JOURNAL_BUSY_XFB, "stream-out targets set" },
};

EMSCRIPTEN_KEEPALIVE int kw_vgpu_save(void)
{
	uint8_t caps1[KW_VGPU_CAPSET_VIRGL_SIZE];
	union {
		struct virgl_caps_v2 v2;
		uint8_t b[KW_VGPU_CAPSET_VIRGL2_SIZE];
	} caps2;
	uint32_t ver1 = 0, ver2 = 0, nres = 0, nkeys, ncontents = 0, nsaved = 0, ncleared = 0, mask;
	uint32_t *res = NULL, *cord = NULL, *slots = NULL, *keys;
	uint64_t *cdw = NULL, total, res_bytes = 0, data_max = 0, pieces = 0, journal = 0;
	uint64_t at, data_at, d;
	struct content *contents = NULL;
	const char *renderer, *why;
	uint8_t *blob = NULL;
	size_t rlen;
	int size1, size2, ret = 0;
	uint32_t wait_ctx, wait_handle;
	bool pending;

	kw_vgpu_save_free();
	memset(snap_stats, 0, sizeof(snap_stats));
	if (!kw_vgpu_ready())
		return -KW_VGPU_ENODEV;
	if (profile == KW_VGPU_PROFILE_NONE) {
		fprintf(stderr, "kw_virgl: save: not a snapshot session (no capset profile: kw_vgpu_set_profile)\n");
		return -KW_VGPU_ENOTSUP;
	}
	pending = kw_vgpu_host_begin(&wait_ctx, &wait_handle);
	if (kw_vgpu_gl_lost()) {
		fprintf(stderr, "kw_virgl: save: the WebGL context is lost\n");
		return -KW_VGPU_EIO;
	}
	if (lost) {
		fprintf(stderr, "kw_virgl: save: %s\n", lost);
		return -KW_VGPU_EIO;
	}
	for (uint32_t i = 0; i < nctx; i++) {
		if ((why = ctx_tainted(&ctxs[i]))) {
			fprintf(stderr, "kw_virgl: save: context %u cannot be saved: %s\n", ctxs[i].id, why);
			return -KW_VGPU_EIO;
		}
	}
	// the capsets the guest has (profiled), and the formats they read back
	size1 = kw_vgpu_capset(1, caps1, sizeof(caps1), &ver1);
	size2 = kw_vgpu_capset(2, caps2.b, sizeof(caps2.b), &ver2);
	if (size1 != (int)sizeof(caps1) || size2 != (int)sizeof(caps2.b)) {
		fprintf(stderr, "kw_virgl: save: capsets of %d and %d bytes\n", size1, size2);
		return -KW_VGPU_EIO;
	}
	res = map_keys(&resources, &nres);
	cord = malloc(((size_t)nctx + 1) * sizeof(*cord));
	cdw = calloc((size_t)nctx + 1, sizeof(*cdw));
	if (!res || !cord || !cdw) {
		ret = -KW_VGPU_ENOMEM;
		goto out;
	}
	for (uint32_t i = 0; i < nres; i++) {
		const res_args *a = resources.vals[map_find(&resources, res[i])];
		int kind = res_kind(a, &caps2.v2.supported_readback_formats);
		struct piece p;

		if (kind < 0) {
			ret = -KW_VGPU_ENOTSUP;
			goto out;
		}
		res_bytes += 4 * RES_WORDS;
		if (kind == KIND_CLEARED)
			continue;
		res_bytes += 12 * res_pieces(a);
		pieces += res_pieces(a);
		piece_at(a, 0, 0, &p);
		for (uint64_t j = 0; j < res_pieces(a); j++, piece_next(a, &p))
			data_max += pad4(p.size);
	}
	if (kw_virgl_clients()) {
		fprintf(stderr, "kw_virgl: save: %d vtest clients are open\n", kw_virgl_clients());
		ret = -KW_VGPU_EBUSY;
		goto out;
	}
	for (uint32_t i = 0; i < nctx; i++) {
		int busy = kw_journal_busy(ctxs[i].j);

		if (busy) {
			char what[160] = "";

			for (size_t k = 0; k < LEN(busy_what); k++)
				if (busy & busy_what[k].flag)
					snprintf(what + strlen(what), sizeof(what) - strlen(what), "%s%s", *what ? ", " : "",
						 busy_what[k].what);
			fprintf(stderr, "kw_virgl: save: context %u has %s\n", ctxs[i].id, what);
			ret = -KW_VGPU_EBUSY;
			goto out;
		}
	}
	if (pending) {
		// its buffer still says WAIT_HOST: after a restore nothing would write it
		fprintf(stderr, "kw_virgl: save: a query result pending: %scontext %u, query %u (WebGL gives it from a later task, "
			"none for a query never begun)\n", wait_ctx >= KW_VGPU_CTX_BASE ? "" : "vtest ",
			wait_ctx >= KW_VGPU_CTX_BASE ? wait_ctx - KW_VGPU_CTX_BASE : wait_ctx, wait_handle);
		ret = -KW_VGPU_EBUSY;
		goto out;
	}
	// the sizes: the replay streams, then the rest
	renderer = (const char *)glGetString(GL_RENDERER);
	if (!renderer)
		renderer = "";
	rlen = strlen(renderer);
	total = H_END + pad4(sizeof(caps1)) + pad4(sizeof(caps2.b)) + pad4(rlen) + res_bytes + data_max +
		CONTENT_BYTES * pieces;
	for (uint32_t i = 0; i < nctx; i++) {
		cord[i] = i;
		if ((ret = replay(&ctxs[i], emit_count, &cdw[i])))
			goto out;
		total += 4 * (3 + (uint64_t)ctxs[i].res.n + cdw[i]);
		journal += 4 * cdw[i];
	}
	qsort(cord, nctx, sizeof(*cord), ctx_order);
	if (total > INT32_MAX) {
		fprintf(stderr, "kw_virgl: save: a blob of %llu bytes is too large\n", (unsigned long long)total);
		ret = -KW_VGPU_ENOMEM;
		goto out;
	}
	for (mask = 16; mask < 2 * pieces; mask *= 2)
		;
	blob = malloc(total);
	contents = malloc((pieces + 1) * sizeof(*contents));
	slots = calloc(mask, sizeof(*slots));
	mask--;
	if (!blob || !contents || !slots) {
		ret = -KW_VGPU_ENOMEM;
		goto out;
	}
	memset(blob, 0, H_END);
	memcpy(blob, magic, sizeof(magic));
	memcpy(blob + H_BUILD, KW_VGPU_BUILD_ID, 16);
	put32(blob + H_SIZE, H_END);
	put32(blob + H_PROFILE, profile);
	at = H_END;
	put32(blob + H_CAPSET1, at);
	put32(blob + H_CAPSET1 + 4, sizeof(caps1));
	put32(blob + H_CAPSET1 + 8, ver1);
	memcpy(blob + at, caps1, sizeof(caps1));
	at += pad4(sizeof(caps1));
	put32(blob + H_CAPSET2, at);
	put32(blob + H_CAPSET2 + 4, sizeof(caps2.b));
	put32(blob + H_CAPSET2 + 8, ver2);
	memcpy(blob + at, caps2.b, sizeof(caps2.b));
	at += pad4(sizeof(caps2.b));
	put32(blob + H_RENDERER, at);
	put32(blob + H_RENDERER + 4, rlen);
	memset(blob + at, 0, pad4(rlen));
	memcpy(blob + at, renderer, rlen);
	at += pad4(rlen);
	// the contexts: id, attachments, replay stream
	put32(blob + H_CONTEXTS, at);
	put32(blob + H_CONTEXTS + 4, nctx);
	for (uint32_t k = 0; k < nctx; k++) {
		const struct ctx *c = &ctxs[cord[k]];
		struct emit_to e = { blob, 0, 0 };

		if (!(keys = map_keys(&c->res, &nkeys))) {
			ret = -KW_VGPU_ENOMEM;
			goto out;
		}
		put32(blob + at, c->id);
		put32(blob + at + 4, nkeys);
		put32(blob + at + 8, cdw[cord[k]]);
		memcpy(blob + at + 12, keys, 4 * (size_t)nkeys);
		free(keys);
		at += 12 + 4 * (uint64_t)nkeys;
		e.at = at;
		e.end = at + 4 * cdw[cord[k]];
		if ((ret = replay(c, emit_copy, &e)))
			goto out;
		if (e.at != e.end) {
			fprintf(stderr, "kw_virgl: save: the journal of context %u replayed differently twice\n", c->id);
			ret = -KW_VGPU_EIO;
			goto out;
		}
		at = e.end;
	}
	// the resources, their pieces read back into the data as they come
	put32(blob + H_RESOURCES, at);
	put32(blob + H_RESOURCES + 4, nres);
	data_at = d = at + res_bytes;
	// the capset probes since kw_vgpu_host_begin() may have raised GL errors,
	// which the first readback's check would blame on its resource
	kw_vgpu_host_errors("save: before its readbacks, from the capset probes; its resources number", nres);
	for (uint32_t i = 0; i < nres; i++) {
		const res_args *a = resources.vals[map_find(&resources, res[i])];
		int kind = res_kind(a, &caps2.v2.supported_readback_formats);
		struct piece p;

		memcpy(blob + at, a, 44);
		put32(blob + at + 44, kind);
		put32(blob + at + 48, kind == KIND_CONTENT ? res_pieces(a) : 0);
		at += 4 * RES_WORDS;
		if (kind == KIND_CLEARED) {
			ncleared++;
			continue;
		}
		nsaved++;
		piece_at(a, 0, 0, &p);
		for (uint64_t j = 0; j < res_pieces(a); j++, piece_next(a, &p)) {
			uint32_t idx;
			bool fresh;
			int r = piece_transfer(a, &p, blob + d, true);

			if (r) {
				fprintf(stderr, "kw_virgl: save: reading back resource %u (%s) level %u layer %u failed: error %d\n",
					a->handle, format_name(a->format), p.level, p.layer, r);
				ret = -KW_VGPU_EIO;
				goto out;
			}
			idx = content_put(contents, &ncontents, slots, mask, blob + data_at,
					  xxh64(blob + d, p.size), d - data_at, p.size, &fresh);
			if (fresh) {
				memset(blob + d + p.size, 0, pad4(p.size) - p.size);
				d += pad4(p.size);
			}
			put32(blob + at, p.level);
			put32(blob + at + 4, p.layer);
			put32(blob + at + 8, idx);
			at += 12;
		}
		if (kw_vgpu_host_errors("save: reading back resource", a->handle) || kw_vgpu_gl_lost()) {
			fprintf(stderr, "kw_virgl: save: reading back resource %u (%s) failed%s\n", a->handle,
				format_name(a->format), kw_vgpu_gl_lost() ? ": the WebGL context is lost" : "");
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	put32(blob + H_DATA, data_at);
	put32(blob + H_DATA + 4, d - data_at);
	put32(blob + H_CONTENTS, d);
	put32(blob + H_CONTENTS + 4, ncontents);
	for (uint32_t i = 0; i < ncontents; i++) {
		put32(blob + d, (uint32_t)contents[i].hash);
		put32(blob + d + 4, (uint32_t)(contents[i].hash >> 32));
		put32(blob + d + 8, contents[i].off);
		put32(blob + d + 12, contents[i].size);
		d += CONTENT_BYTES;
	}
	saved_len = d;
	saved = blob;
	blob = realloc(saved, d); // the bound less what was stored once
	if (blob)
		saved = blob;
	blob = NULL;
	snap_stats[0] = nsaved;
	snap_stats[1] = ncleared;
	for (uint32_t i = 0; i < ncontents; i++)
		snap_stats[2] += contents[i].size;
	snap_stats[3] = journal;
out:
	free(blob);
	free(res);
	free(cord);
	free(cdw);
	free(contents);
	free(slots);
	return ret;
}

EMSCRIPTEN_KEEPALIVE const uint8_t *kw_vgpu_save_ptr(void)
{
	return saved;
}

EMSCRIPTEN_KEEPALIVE uint32_t kw_vgpu_save_len(void)
{
	return saved_len;
}

EMSCRIPTEN_KEEPALIVE void kw_vgpu_save_free(void)
{
	free(saved);
	saved = NULL;
	saved_len = 0;
}

EMSCRIPTEN_KEEPALIVE const uint32_t *kw_vgpu_snap_stats(void)
{
	return snap_stats;
}

// --- restore ---

// a context and a resource of a blob, where their words are
struct blob_ctx {
	uint32_t id, nres, ndw;
	const uint8_t *res, *dw;
};

struct blob_res {
	res_args a;
	uint32_t kind, npieces;
	const uint8_t *pieces; // level, layer, content index
};

// whether N bytes at OFF lie within LEN
static bool within(uint64_t len, uint64_t off, uint64_t n)
{
	return off <= len && n <= len - off;
}

// Check and index a blob's sections: 0 or -KW_VGPU_EINVAL (the first fault
// on stderr).
static int blob_parse(const uint8_t *b, uint32_t len, struct blob_ctx **pc, struct blob_res **pr,
		      struct content **pk)
{
	uint32_t nctxs = get32(b + H_CONTEXTS + 4), nr = get32(b + H_RESOURCES + 4);
	uint32_t nk = get32(b + H_CONTENTS + 4), data = get32(b + H_DATA), data_len = get32(b + H_DATA + 4);
	uint64_t at;
	struct blob_ctx *c = NULL;
	struct blob_res *r = NULL;
	struct content *k = NULL;
	const char *bad = NULL;
	char what[64];

#define BAD(why) do { bad = why; goto fail; } while (0)
	if (get32(b + H_SIZE) < H_END || get32(b + H_SIZE) > len)
		BAD("its header");
	if (!within(len, get32(b + H_CAPSET1), get32(b + H_CAPSET1 + 4)) ||
	    !within(len, get32(b + H_CAPSET2), get32(b + H_CAPSET2 + 4)) ||
	    !within(len, get32(b + H_RENDERER), get32(b + H_RENDERER + 4)) || !within(len, data, data_len) ||
	    !within(len, get32(b + H_CONTENTS), (uint64_t)nk * CONTENT_BYTES) ||
	    nctxs > len / 12 || nr > len / (4 * RES_WORDS))
		BAD("a section outside it");
	c = calloc((size_t)nctxs + 1, sizeof(*c));
	r = calloc((size_t)nr + 1, sizeof(*r));
	k = calloc((size_t)nk + 1, sizeof(*k));
	if (!c || !r || !k) {
		free(c);
		free(r);
		free(k);
		return -KW_VGPU_ENOMEM;
	}
	for (uint32_t i = 0; i < nk; i++) {
		const uint8_t *e = b + get32(b + H_CONTENTS) + (size_t)i * CONTENT_BYTES;

		k[i].hash = get32(e) | (uint64_t)get32(e + 4) << 32;
		k[i].off = get32(e + 8);
		k[i].size = get32(e + 12);
		if (!within(data_len, k[i].off, k[i].size))
			BAD("a content outside its data");
		// ascending and apart, as a save writes them: the hashes below read
		// at most data_len bytes
		if (i && k[i].off < (uint64_t)k[i - 1].off + k[i - 1].size) {
			snprintf(what, sizeof(what), "content %u starts before content %u ends", i, i - 1);
			BAD(what);
		}
	}
	// each content once, before anything is uploaded: damage to any kind
	for (uint32_t i = 0; i < nk; i++)
		if (xxh64(b + data + k[i].off, k[i].size) != k[i].hash)
			BAD("a content whose bytes do not match its hash");
	at = get32(b + H_CONTEXTS);
	for (uint32_t i = 0; i < nctxs; i++) {
		if (!within(len, at, 12))
			BAD("its contexts");
		c[i].id = get32(b + at);
		c[i].nres = get32(b + at + 4);
		c[i].ndw = get32(b + at + 8);
		if (!within(len, at + 12, 4 * ((uint64_t)c[i].nres + c[i].ndw)) || (i && c[i].id <= c[i - 1].id))
			BAD("its contexts");
		// only once inside the blob: on wasm32 a larger nres wraps the pointer
		c[i].res = b + at + 12;
		c[i].dw = c[i].res + 4 * (size_t)c[i].nres;
		for (uint32_t j = 1; j < c[i].nres; j++)
			if (get32(c[i].res + 4 * j) <= get32(c[i].res + 4 * (j - 1)))
				BAD("its contexts");
		at += 12 + 4 * ((uint64_t)c[i].nres + c[i].ndw);
	}
	at = get32(b + H_RESOURCES);
	for (uint32_t i = 0; i < nr; i++) {
		struct blob_res *x = &r[i];
		struct piece p;

		if (!within(len, at, 4 * RES_WORDS))
			BAD("its resources");
		memcpy(&x->a, b + at, 44);
		x->kind = get32(b + at + 44);
		x->npieces = get32(b + at + 48);
		x->pieces = b + at + 4 * RES_WORDS;
		if (!within(len, at + 4 * RES_WORDS, 12 * (uint64_t)x->npieces) || (i && x->a.handle <= r[i - 1].a.handle))
			BAD("its resources");
		at += 4 * RES_WORDS + 12 * (uint64_t)x->npieces;
		if (x->a.target != PIPE_BUFFER && !format_known(x->a.format))
			BAD("a texture of an unknown format");
		// what this build saves of such a resource, piece by piece
		if (x->kind != (res_cleared(&x->a) ? KIND_CLEARED : KIND_CONTENT))
			BAD("a resource of another kind");
		if (x->kind == KIND_CLEARED) {
			if (x->npieces)
				BAD("a cleared resource with contents");
			continue;
		}
		if (x->a.target != PIPE_BUFFER &&
		    (!is_texture(x->a.target) || x->a.last_level >= MAX_LEVELS ||
		     !util_format_get_blocksize((enum pipe_format)x->a.format) || !pixel_blocks(x->a.format)))
			BAD("a resource no save makes");
		if (x->npieces != res_pieces(&x->a))
			BAD("a resource with other pieces");
		piece_at(&x->a, 0, 0, &p);
		for (uint32_t j = 0; j < x->npieces; j++, piece_next(&x->a, &p)) {
			const uint8_t *q = x->pieces + 12 * (size_t)j;

			if (get32(q) != p.level || get32(q + 4) != p.layer || get32(q + 8) >= nk ||
			    k[get32(q + 8)].size != p.size)
				BAD("a resource with other pieces");
		}
	}
#undef BAD
	*pc = c;
	*pr = r;
	*pk = k;
	return 0;
fail:
	fprintf(stderr, "kw_virgl: restore: a malformed KWGPU1 blob: %s\n", bad);
	free(c);
	free(r);
	free(k);
	return -KW_VGPU_EINVAL;
}

EMSCRIPTEN_KEEPALIVE int kw_vgpu_restore(const uint8_t *b, uint32_t len)
{
	struct blob_ctx *bc = NULL;
	struct blob_res *br = NULL;
	struct content *bk = NULL;
	uint32_t nctxs, nr, nk, nsaved = 0, ncleared = 0, journal = 0;
	uint64_t biggest = 0;
	const uint8_t *data;
	uint8_t *scratch = NULL;
	const char *why;
	int ret;

	memset(snap_stats, 0, sizeof(snap_stats));
	if (!b || len < H_SIZE || memcmp(b, magic, sizeof(magic))) {
		fprintf(stderr, "kw_virgl: restore: not a KWGPU1 blob (%u bytes)\n", len);
		return -KW_VGPU_EINVAL;
	}
	if (memcmp(b + H_BUILD, KW_VGPU_BUILD_ID, 16)) {
		fprintf(stderr, "kw_virgl: restore: the blob is of build %.16s, this module is %s\n", b + H_BUILD,
			KW_VGPU_BUILD_ID);
		return -KW_VGPU_ESTALE;
	}
	if (len < H_END) {
		fprintf(stderr, "kw_virgl: restore: a malformed KWGPU1 blob: its header\n");
		return -KW_VGPU_EINVAL;
	}
	if ((ret = blob_parse(b, len, &bc, &br, &bk)))
		return ret;
	nctxs = get32(b + H_CONTEXTS + 4);
	nr = get32(b + H_RESOURCES + 4);
	nk = get32(b + H_CONTENTS + 4);
	data = b + get32(b + H_DATA);
	// what the guest was given: this session's profile, capsets covered
	if (get32(b + H_PROFILE) != profile || profile == KW_VGPU_PROFILE_NONE) {
		fprintf(stderr, "kw_virgl: restore: the blob was saved with capset profile %u, this session has %u\n",
			get32(b + H_PROFILE), profile);
		ret = -KW_VGPU_ENOTSUP;
		goto out;
	}
	if (!kw_vgpu_ready()) {
		ret = -KW_VGPU_ENODEV;
		goto out;
	}
	for (uint32_t id = 1; id <= 2; id++) {
		uint32_t h = id == 1 ? H_CAPSET1 : H_CAPSET2;
		int r = kw_vgpu_covers(id, b + get32(b + h), get32(b + h + 4));

		if (r != 1) {
			if (r < 0)
				fprintf(stderr, "kw_virgl: restore: capset %u cannot be compared: error %d\n", id, r);
			ret = -KW_VGPU_ENOTSUP;
			goto out;
		}
	}
	// the contexts, resources and attachments, made again and empty, and no
	// others (a guest would find an empty one where it had its own); but any
	// number of contexts never used may be there too (the device makes a
	// guest's context on first use, so the caller may hold some the blob lacks)
	if (resources.n != nr) {
		fprintf(stderr, "kw_virgl: restore: the renderer has %u resources, the blob %u\n", resources.n, nr);
		ret = -KW_VGPU_EIO;
		goto out;
	}
	for (uint32_t i = 0; i < nctx; i++) {
		const struct ctx *c = &ctxs[i];

		if ((c->res.n || c->ran) && !bsearch(&c->id, bc, nctxs, sizeof(*bc), u32_order)) {
			fprintf(stderr, "kw_virgl: restore: context %u, which the blob does not have, %s\n", c->id,
				c->ran ? "has run command buffers" : "has resources attached");
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	for (uint32_t i = 0; i < nctxs; i++) {
		const struct ctx *c = ctx_find(bc[i].id);

		if (!c || c->ran || c->res.n != bc[i].nres) {
			fprintf(stderr, "kw_virgl: restore: context %u %s\n", bc[i].id,
				!c ? "does not exist" : c->ran ? "has run command buffers already"
				: "has other resources attached than the blob says");
			ret = -KW_VGPU_EIO;
			goto out;
		}
		for (uint32_t j = 0; j < bc[i].nres; j++) {
			if (!kw_snap_res_alive(bc[i].id, get32(bc[i].res + 4 * j))) {
				fprintf(stderr, "kw_virgl: restore: resource %u is not attached to context %u\n",
					get32(bc[i].res + 4 * j), bc[i].id);
				ret = -KW_VGPU_EIO;
				goto out;
			}
		}
	}
	for (uint32_t i = 0; i < nr; i++) {
		int at = map_find(&resources, br[i].a.handle);

		if (at < 0 || memcmp(resources.vals[at], &br[i].a, 44)) {
			fprintf(stderr, "kw_virgl: restore: resource %u %s\n", br[i].a.handle,
				at < 0 ? "does not exist" : "was made with other arguments");
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	for (uint32_t i = 0; i < nk; i++)
		if (bk[i].size > biggest)
			biggest = bk[i].size;
	scratch = malloc(biggest + 1);
	if (!scratch) {
		ret = -KW_VGPU_ENOMEM;
		goto out;
	}
	kw_vgpu_host_begin(NULL, NULL);
	if (kw_vgpu_gl_lost()) {
		fprintf(stderr, "kw_virgl: restore: the WebGL context is lost\n");
		ret = -KW_VGPU_EIO;
		goto out;
	}
	// the contents
	for (uint32_t i = 0; i < nr; i++) {
		const struct blob_res *x = &br[i];
		struct piece p;

		if (x->kind == KIND_CLEARED) {
			ncleared++;
			continue;
		}
		nsaved++;
		piece_at(&x->a, 0, 0, &p);
		for (uint32_t j = 0; j < x->npieces; j++, piece_next(&x->a, &p)) {
			const struct content *k = &bk[get32(x->pieces + 12 * (size_t)j + 8)];
			int r;

			memcpy(scratch, data + k->off, k->size);
			if ((r = piece_transfer(&x->a, &p, scratch, false))) {
				fprintf(stderr, "kw_virgl: restore: uploading resource %u level %u layer %u failed: error %d\n",
					x->a.handle, p.level, p.layer, r);
				ret = -KW_VGPU_EIO;
				goto out;
			}
		}
		if (kw_vgpu_host_errors("restore: uploading resource", x->a.handle)) {
			fprintf(stderr, "kw_virgl: restore: uploading resource %u (%s) failed\n", x->a.handle,
				format_name(x->a.format));
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	// the journals, each a command buffer of its context
	for (uint32_t i = 0; i < nctxs; i++) {
		int r = bc[i].ndw ? kw_vgpu_submit(bc[i].id, bc[i].dw, bc[i].ndw) : 0;

		journal += 4 * bc[i].ndw;
		if (r < 0) {
			ret = -KW_VGPU_ENOMEM;
			goto out;
		}
		if (r || (why = kw_snap_tainted(bc[i].id))) {
			fprintf(stderr, "kw_virgl: restore: replaying context %u failed: %s\n", bc[i].id,
				r ? "the renderer refused it" : why);
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	// every content read back against its hash, buffers' and textures':
	// it checks the uploads, and makes WebGL apply them before the guest
	// writes to a texture
	for (uint32_t i = 0; i < nr; i++) {
		const struct blob_res *x = &br[i];
		struct piece p;

		if (x->kind == KIND_CLEARED)
			continue;
		piece_at(&x->a, 0, 0, &p);
		for (uint32_t j = 0; j < x->npieces; j++, piece_next(&x->a, &p)) {
			const struct content *k = &bk[get32(x->pieces + 12 * (size_t)j + 8)];
			int r = piece_transfer(&x->a, &p, scratch, true);

			if (r || xxh64(scratch, p.size) != k->hash) {
				fprintf(stderr, "kw_virgl: restore: resource %u (%s) level %u layer %u %s\n", x->a.handle,
					format_name(x->a.format), p.level, p.layer,
					r ? "cannot be read back" : "reads back other contents than were saved");
				ret = -KW_VGPU_EIO;
				goto out;
			}
		}
		if (kw_vgpu_host_errors("restore: reading back resource", x->a.handle)) {
			fprintf(stderr, "kw_virgl: restore: reading back resource %u failed\n", x->a.handle);
			ret = -KW_VGPU_EIO;
			goto out;
		}
	}
	if (kw_vgpu_gl_lost()) {
		fprintf(stderr, "kw_virgl: restore: the WebGL context is lost\n");
		ret = -KW_VGPU_EIO;
		goto out;
	}
	snap_stats[0] = nsaved;
	snap_stats[1] = ncleared;
	for (uint32_t i = 0; i < nk; i++)
		snap_stats[2] += bk[i].size;
	snap_stats[3] = journal;
out:
	free(bc);
	free(br);
	free(bk);
	free(scratch);
	return ret;
}
