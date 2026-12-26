// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kw_snap.c's save and restore on the host, no GL: vrend's transfers, its
// format table and the module's helpers are stubbed here. A round trip, the
// restore's refusals, damaged contents and uploads that go wrong, contents
// that overlap (refused at once), then hostile blobs: cut at every section
// edge, every header and table word set to extreme values, and seeded random
// flips, words and cuts, each in an allocation of exactly its length. Each
// must answer 0 or a negative code, with no sanitizer report (a read a few
// bytes past a blob included). From the top of the tree, with
// virglrenderer's source and its configured build (gl/wasm/build.sh source,
// then lib: the build's config.h and generated headers):
//
//   b=vendor/build/gl-wasm/meson s=vendor/src/virglrenderer-wasm/src
//   cc -std=gnu11 -Wall -Werror -g -fsanitize=address,undefined -fno-sanitize-recover=all
//      -DKW_VGPU_BUILD_ID='"0123456789abcdef"' -imacros $b/config.h -DHAVE_CONFIG_H=1
//      -I gl/wasm/test/host -I gl/wasm -I $b -I $b/src -I $b/src/mesa/util -I $b/src/gallium
//      -I $s -I $s/gallium/include -I $s/gallium/auxiliary -I $s/mesa -I $s/mesa/util
//      -I $s/mesa/compat -I $s/mesa/pipe -o /tmp/snap-test
//      gl/wasm/test/snap-test.c gl/wasm/kw_snap.c gl/wasm/kw_journal.c && /tmp/snap-test [ITERATIONS]

#include <assert.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#include "virglrenderer.h"
#include "virgl_hw.h"
#include "pipe/p_defines.h"
#include "util/u_format.h"

#include "kw_journal.h"
#include "kw_snap.h"
#include "kw_virgl.h"

// --- the stubs ---

void _debug_assert_fail(const char *expr, const char *file, unsigned line, const char *function)
{
	fprintf(stderr, "%s:%u: %s: assertion failed: %s\n", file, line, function, expr);
	abort();
}

bool vrend_renderer_context_in_error(uint32_t ctx)
{
	(void)ctx;
	return false;
}

const unsigned char *glGetString(unsigned name)
{
	(void)name;
	return (const unsigned char *)"Host GL";
}

// every format in every mask (the profile keeps its own lists)
int kw_vgpu_real_capset(uint32_t id, uint8_t *out, uint32_t cap, uint32_t *ver)
{
	uint32_t n = id == 1 ? KW_VGPU_CAPSET_VIRGL_SIZE : id == 2 ? KW_VGPU_CAPSET_VIRGL2_SIZE : 0;

	if (!n || cap < n)
		return n ? -ENOSPC : 0;
	memset(out, 0, n);
	for (int w = 1; w < 65; w++)
		((uint32_t *)out)[w] = 0xffffffff;
	if (id == 2)
		for (int w = 140; w < 172; w++)
			((uint32_t *)out)[w] = 0xffffffff;
	*ver = id;
	return n;
}

int kw_vgpu_capset(uint32_t id, uint8_t *out, uint32_t cap, uint32_t *ver)
{
	int n = kw_vgpu_real_capset(id, out, cap, ver);

	if (n > 0)
		kw_snap_capset(out, n);
	return n;
}

bool kw_vgpu_ready(void)
{
	return true;
}

int kw_virgl_clients(void)
{
	return 0;
}

bool kw_vgpu_gl_lost(void)
{
	return false;
}

bool kw_vgpu_host_begin(uint32_t *ctx, uint32_t *handle)
{
	if (ctx)
		*ctx = 0;
	if (handle)
		*handle = 0;
	return false;
}

int kw_vgpu_host_errors(const char *what, uint32_t a)
{
	(void)what;
	(void)a;
	return 0;
}

// a SUBMIT_3D as kw_virgl.c runs one: the journal walks it, vrend answers 0
int kw_vgpu_submit(uint32_t ctx, const void *words, uint32_t ndw)
{
	uint32_t *buf = malloc((size_t)ndw * 4 + 4);
	struct kw_journal *j;

	assert(buf);
	memcpy(buf, words, (size_t)ndw * 4);
	if ((j = kw_snap_journal(ctx)))
		kw_journal_submit(j, buf, ndw);
	kw_snap_submitted(ctx, 0);
	free(buf);
	return 0;
}

// the renderer's resources: the bytes of each (handle, level, layer)
struct cell {
	uint32_t h, l, z;
	uint8_t *b;
	size_t n;
};
static struct cell cells[256];
static int ncells;
// an upload of this resource that goes wrong: its bytes come out as zeros
static uint32_t spoil;

static struct cell *cell(uint32_t h, uint32_t l, uint32_t z, size_t n)
{
	for (int i = 0; i < ncells; i++)
		if (cells[i].h == h && cells[i].l == l && cells[i].z == z) {
			assert(cells[i].n == n);
			return &cells[i];
		}
	assert(ncells < 256);
	cells[ncells] = (struct cell){ h, l, z, calloc(n ? n : 1, 1), n };
	return &cells[ncells++];
}

int virgl_renderer_transfer_read_iov(uint32_t handle, uint32_t ctx_id, uint32_t level, uint32_t stride,
				     uint32_t layer_stride, struct virgl_box *box, uint64_t offset, struct iovec *iov,
				     int cnt)
{
	struct cell *c;

	(void)stride;
	(void)layer_stride;
	assert(ctx_id == 0 && offset == 0 && cnt == 1 && box->d == 1 && box->x == 0 && box->y == 0);
	c = cell(handle, level, box->z, iov->iov_len);
	memcpy(iov->iov_base, c->b, c->n);
	return 0;
}

int virgl_renderer_transfer_write_iov(uint32_t handle, uint32_t ctx_id, int level, uint32_t stride,
				      uint32_t layer_stride, struct virgl_box *box, uint64_t offset,
				      struct iovec *iov, unsigned int cnt)
{
	struct cell *c;

	(void)stride;
	(void)layer_stride;
	assert(ctx_id == 0 && offset == 0 && cnt == 1 && box->d == 1);
	c = cell(handle, level, box->z, iov->iov_len);
	if (handle == spoil)
		memset(c->b, 0, c->n);
	else
		memcpy(c->b, iov->iov_base, c->n);
	return 0;
}

// formats: 64 an R8, 16 a Z16 (depth), 269 of 4x4 blocks, 73 a gap in the
// table (a zeroed entry), every other one an RGBA8
const struct util_format_description *util_format_description(enum pipe_format f)
{
	static const struct util_format_description rgba = {
		.name = "PIPE_FORMAT_TEST_RGBA8", .block = { 1, 1, 1, 32 },
		.colorspace = UTIL_FORMAT_COLORSPACE_RGB, .swizzle = { 0, 1, 2, 3 } };
	static const struct util_format_description r8 = {
		.name = "PIPE_FORMAT_TEST_R8", .block = { 1, 1, 1, 8 },
		.colorspace = UTIL_FORMAT_COLORSPACE_RGB, .swizzle = { 0, 4, 4, 5 } };
	static const struct util_format_description z16 = {
		.name = "PIPE_FORMAT_TEST_Z16", .block = { 1, 1, 1, 16 },
		.colorspace = UTIL_FORMAT_COLORSPACE_ZS, .swizzle = { 0, 4, 4, 5 } };
	static const struct util_format_description bc = {
		.name = "PIPE_FORMAT_TEST_BC", .block = { 4, 4, 1, 64 },
		.colorspace = UTIL_FORMAT_COLORSPACE_RGB, .swizzle = { 0, 1, 2, 5 } };
	static const struct util_format_description gap;

	return f == 73 ? &gap : f == 16 ? &z16 : f == 64 ? &r8 : f == 269 ? &bc : &rgba;
}

// --- the session: context 1 and these resources, each attached to it ---

static struct virgl_renderer_resource_create_args specs[] = {
	// handle, target, format, bind, width, height, depth, array_size, last_level, nr_samples, flags
	{ 10, PIPE_TEXTURE_2D, 67, 10, 8, 8, 1, 1, 1, 0, 0 },
	{ 11, PIPE_TEXTURE_2D_ARRAY, 67, 10, 4, 4, 1, 3, 0, 0, 0 },
	{ 12, PIPE_TEXTURE_CUBE, 64, 10, 4, 4, 1, 6, 1, 0, 0 },
	{ 13, PIPE_TEXTURE_3D, 67, 10, 4, 4, 4, 1, 2, 0, 0 },
	{ 14, PIPE_BUFFER, 64, 16, 101, 1, 1, 1, 0, 0, 0 },
	{ 15, PIPE_BUFFER, 64, 16, 101, 1, 1, 1, 0, 0, 0 }, // 14's bytes: stored once
	{ 16, PIPE_TEXTURE_2D, 16, 9, 8, 8, 1, 1, 0, 0, 0 }, // depth: CLEARED
	{ 17, PIPE_TEXTURE_2D, 67, 2, 8, 8, 1, 1, 0, 4, 0 }, // 4 samples: CLEARED
	{ 18, PIPE_TEXTURE_RECT, 64, 10, 3, 5, 1, 1, 0, 0, 0 },
};
#define NSPECS (sizeof(specs) / sizeof(specs[0]))

#define CMD0(c, o, l) ((uint32_t)(c) | (uint32_t)(o) << 8 | (uint32_t)(l) << 16)

static int ok;

// context 1 made again, empty, with every resource attached: what the device
// makes before a restore (the resources stay, as the device makes them)
static void fresh_context(void)
{
	kw_snap_ctx_destroyed(1);
	kw_snap_ctx_created(1);
	for (size_t i = 0; i < NSPECS; i++)
		kw_snap_attached(1, specs[i].handle);
}

static uint32_t get(const uint8_t *b, uint32_t at)
{
	uint32_t v;

	memcpy(&v, b + at, 4);
	return v;
}

static void put(uint8_t *b, uint32_t at, uint32_t v)
{
	memcpy(b + at, &v, 4);
}

static uint8_t *blob, *m;
static uint32_t len;

// the session's state saved: BLOB, LEN
static void round_trip(void)
{
	uint32_t pkt[] = { CMD0(1, 1, 11), 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, CMD0(2, 1, 1), 1,
			   CMD0(1, 6, 6), 2, 10, 67, 0, 0, 0x688, CMD0(10, 0, 3), 1, 0, 2 };
	uint8_t *was[256];
	uint32_t st[4];

	assert(kw_vgpu_set_profile(KW_VGPU_PROFILE_WEBGL2_V1) == 0);
	kw_snap_ctx_created(1);
	for (size_t i = 0; i < NSPECS; i++) {
		kw_snap_res_created(&specs[i]);
		kw_snap_attached(1, specs[i].handle);
	}
	// contents, as a save reads them
	for (size_t i = 0; i < NSPECS; i++) {
		const struct virgl_renderer_resource_create_args *a = &specs[i];

		if (a->nr_samples > 1 || a->format == 16)
			continue;
		for (uint32_t l = 0; l <= a->last_level; l++) {
			uint32_t w = a->width >> l ? a->width >> l : 1, h = a->height >> l ? a->height >> l : 1;
			uint32_t d = a->depth >> l ? a->depth >> l : 1;
			uint32_t layers = a->target == PIPE_TEXTURE_3D ? d
				: a->target == PIPE_TEXTURE_CUBE || a->target == PIPE_TEXTURE_2D_ARRAY ? a->array_size : 1;
			size_t n = a->target == PIPE_BUFFER ? a->width : (size_t)w * h * (a->format == 64 ? 1 : 4);

			for (uint32_t z = 0; z < layers; z++) {
				struct cell *c = cell(a->handle, l, z, n);

				for (size_t k = 0; k < n; k++)
					c->b[k] = a->handle == 15 ? (uint8_t)(14 * 7 + k * 3)
						: (uint8_t)(a->handle * 7 + l * 31 + z * 11 + k * 3);
			}
		}
	}
	kw_vgpu_submit(1, pkt, sizeof(pkt) / 4);
	assert(kw_vgpu_save() == 0);
	memcpy(st, kw_vgpu_snap_stats(), sizeof(st));
	assert(st[0] == 7 && st[1] == 2 && st[3] > 0);
	len = kw_vgpu_save_len();
	blob = malloc(len);
	m = malloc(len); // exactly: ASan sees a read just past it
	assert(blob && m);
	memcpy(blob, kw_vgpu_save_ptr(), len);
	assert(!memcmp(blob, "KWGPU1\n", 8) && get(blob, 84) == 26); // 27 pieces, 14's and 15's bytes once
	// into the same resources emptied, with another context made and never used
	for (int i = 0; i < ncells; i++) {
		was[i] = malloc(cells[i].n + 1);
		assert(was[i]);
		memcpy(was[i], cells[i].b, cells[i].n);
		memset(cells[i].b, 0, cells[i].n);
	}
	fresh_context();
	kw_snap_ctx_created(2);
	assert(kw_vgpu_restore(blob, len) == 0 && !memcmp(st, kw_vgpu_snap_stats(), sizeof(st)));
	for (int i = 0; i < ncells; i++) {
		assert(!memcmp(was[i], cells[i].b, cells[i].n));
		free(was[i]);
	}
	kw_snap_ctx_destroyed(2);
	// the restored session saves the same blob
	assert(kw_vgpu_save() == 0 && kw_vgpu_save_len() == len && !memcmp(kw_vgpu_save_ptr(), blob, len));
	ok++;
}

// a restore of SRC's first N bytes, copied into exactly N bytes
static int restore_cut(const uint8_t *src, uint32_t n)
{
	uint8_t *b = malloc(n);
	int r;

	assert(b || !n);
	if (n)
		memcpy(b, src, n);
	r = kw_vgpu_restore(b, n);
	free(b);
	return r;
}

static void refusals(void)
{
	uint32_t res = get(blob, 72), f;

	fresh_context();
	assert(restore_cut(blob, 16) == -KW_VGPU_EINVAL);
	assert(restore_cut(blob, 95) == -KW_VGPU_EINVAL);
	memcpy(m, blob, len);
	m[9] ^= 1;
	assert(kw_vgpu_restore(m, len) == -KW_VGPU_ESTALE);
	memcpy(m, blob, len);
	put(m, 28, 2);
	assert(kw_vgpu_restore(m, len) == -KW_VGPU_ENOTSUP);
	// resource 10, a texture: a format of a gap in the table, one past it
	for (f = 73; f; f = f == 73 ? 0xffff : 0) {
		memcpy(m, blob, len);
		put(m, res + 8, f);
		assert(kw_vgpu_restore(m, len) == -KW_VGPU_EINVAL);
	}
	// a context the blob does not have, used: an attachment
	kw_snap_ctx_created(2);
	kw_snap_attached(2, 10);
	assert(kw_vgpu_restore(blob, len) == -KW_VGPU_EIO);
	kw_snap_ctx_destroyed(2);
	ok++;
}

// a restore, its stderr kept in LOG
static int restore_logged(const uint8_t *b, uint32_t n, char *log, size_t cap)
{
	FILE *f = tmpfile();
	int fd = dup(2), r;
	size_t got;

	assert(f && fd >= 0);
	fflush(stderr);
	dup2(fileno(f), 2);
	r = kw_vgpu_restore(b, n);
	fflush(stderr);
	dup2(fd, 2);
	close(fd);
	rewind(f);
	got = fread(log, 1, cap - 1, f);
	log[got] = 0;
	fclose(f);
	return r;
}

// a byte of any content changed: refused before anything changes; an upload
// that goes wrong, a buffer's or a texture's: the read-back after it names it
static void contents(void)
{
	uint32_t tab = get(blob, 80), nk = get(blob, 84), data = get(blob, 88);
	char log[4096], want[32];

	for (uint32_t k = 0; k < nk; k++) {
		memcpy(m, blob, len);
		m[data + get(blob, tab + 16 * k + 8) + get(blob, tab + 16 * k + 12) / 2] ^= 0x10;
		fresh_context();
		assert(restore_logged(m, len, log, sizeof(log)) == -KW_VGPU_EINVAL);
		assert(strstr(log, "a content whose bytes do not match its hash"));
	}
	for (spoil = 14; spoil; spoil = spoil == 14 ? 10 : 0) {
		fresh_context();
		assert(restore_logged(blob, len, log, sizeof(log)) == -KW_VGPU_EIO);
		snprintf(want, sizeof(want), "resource %u (", spoil);
		assert(strstr(log, want) && strstr(log, "reads back other contents than were saved"));
	}
	fresh_context();
	assert(kw_vgpu_restore(blob, len) == 0);
	ok++;
}

// XXH64, seed 0, written apart from kw_snap.c's: a hash a crafted blob gets right
static uint64_t rotl(uint64_t x, int r)
{
	return x << r | x >> (64 - r);
}

static uint64_t word64(const uint8_t *p)
{
	uint64_t v;

	memcpy(&v, p, 8);
	return v;
}

static uint64_t mix(uint64_t acc, uint64_t in)
{
	return rotl(acc + in * 0xC2B2AE3D27D4EB4Full, 31) * 0x9E3779B185EBCA87ull;
}

static uint64_t xxh64(const uint8_t *p, size_t n)
{
	const uint64_t p1 = 0x9E3779B185EBCA87ull, p2 = 0xC2B2AE3D27D4EB4Full, p3 = 0x165667B19E3779F9ull;
	const uint64_t p4 = 0x85EBCA77C2B2AE63ull, p5 = 0x27D4EB2F165667C5ull;
	const uint8_t *end = p + n;
	uint64_t h = p5, v[4] = { p1 + p2, p2, 0, 0 - p1 };

	if (n >= 32) {
		for (; end - p >= 32; p += 32)
			for (int i = 0; i < 4; i++)
				v[i] = mix(v[i], word64(p + 8 * i));
		h = rotl(v[0], 1) + rotl(v[1], 7) + rotl(v[2], 12) + rotl(v[3], 18);
		for (int i = 0; i < 4; i++)
			h = (h ^ mix(0, v[i])) * p1 + p4;
	}
	h += n;
	for (; end - p >= 8; p += 8)
		h = rotl(h ^ mix(0, word64(p)), 27) * p1 + p4;
	if (end - p >= 4) {
		h = rotl(h ^ (uint64_t)get(p, 0) * p1, 23) * p2 + p3;
		p += 4;
	}
	for (; p < end; p++)
		h = rotl(h ^ *p * p5, 11) * p1;
	h = (h ^ h >> 33) * p2;
	h = (h ^ h >> 29) * p3;
	return h ^ h >> 32;
}

static void too_slow(int sig)
{
	static const char why[] = "snap-test: a restore still runs after 5 s\n";

	(void)sig;
	(void)!write(1, why, sizeof(why) - 1);
	_exit(1);
}

// a 16 MiB blob, half data, half a contents' table whose every entry is the
// whole data with its right hash: refused at the second entry, before any hash
static void overlapping_contents(void)
{
	uint32_t data = get(blob, 88), tab = get(blob, 80), n = 16u << 20, dlen = n / 2 - data, nk = n / 2 / 16;
	uint8_t *big = malloc(n);
	struct timespec t0, t1;
	char log[4096];
	uint64_t h;
	double s;
	int r;

	assert(big);
	// this xxh64 agrees with the save's
	for (uint32_t i = 0, at = tab; i < get(blob, 84); i++, at += 16)
		assert(xxh64(blob + data + get(blob, at + 8), get(blob, at + 12)) ==
		       (get(blob, at) | (uint64_t)get(blob, at + 4) << 32));
	memcpy(big, blob, data);
	for (uint32_t i = 0; i < dlen; i++)
		big[data + i] = (uint8_t)(i * 2654435761u >> 24);
	h = xxh64(big + data, dlen);
	put(big, 80, data + dlen);
	put(big, 84, nk);
	put(big, 92, dlen);
	for (uint32_t i = 0; i < nk; i++) {
		uint8_t *e = big + data + dlen + 16 * i;

		put(e, 0, (uint32_t)h);
		put(e, 4, (uint32_t)(h >> 32));
		put(e, 8, 0);
		put(e, 12, dlen);
	}
	fresh_context();
	signal(SIGALRM, too_slow);
	alarm(5);
	clock_gettime(CLOCK_MONOTONIC, &t0);
	r = restore_logged(big, n, log, sizeof(log));
	clock_gettime(CLOCK_MONOTONIC, &t1);
	alarm(0);
	s = (double)(t1.tv_sec - t0.tv_sec) + (t1.tv_nsec - t0.tv_nsec) / 1e9;
	printf("overlapping contents: %u entries of %u bytes, %d after %.3f ms\n", nk, dlen, r, s * 1e3);
	assert(r == -KW_VGPU_EINVAL && s < 1);
	assert(strstr(log, "content 1 starts before content 0 ends"));
	free(big);
	ok++;
}

static int codes[256], zeros;

// M's first N bytes, mutated, on a fresh context: 0 or a negative code
static int try(uint32_t n)
{
	int r;

	fresh_context();
	r = restore_cut(m, n);
	assert(r <= 0 && r > -256);
	codes[-r]++;
	zeros += !r;
	return r;
}

// the blob's section edges: the header's offsets and ends, every context's
// and resource's record, the end
static uint32_t edges(uint32_t *e)
{
	uint32_t n = 0, at;

	e[n++] = 96;
	e[n++] = len;
	for (uint32_t h = 32; h <= 88; h += h == 56 || h >= 64 ? 8 : 12) {
		uint32_t size = h == 80 ? 16 * get(blob, h + 4) : h >= 64 && h <= 72 ? 0 : get(blob, h + 4);

		e[n++] = get(blob, h);
		e[n++] = get(blob, h) + size;
	}
	at = get(blob, 64);
	for (uint32_t i = 0; i < get(blob, 68); i++) {
		at += 12 + 4 * (get(blob, at + 4) + get(blob, at + 8));
		e[n++] = at;
	}
	at = get(blob, 72);
	for (uint32_t i = 0; i < get(blob, 76); i++) {
		at += 52 + 12 * get(blob, at + 48);
		e[n++] = at;
	}
	return n;
}

// a fixed seed: a failure repeats
static uint32_t rng = 12345;

static uint32_t rnd(void)
{
	rng = rng * 1664525 + 1013904223;
	return rng >> 8;
}

static const uint32_t extremes[] = { 0, 1, 3, 4, 0x7fffffff, 0x80000000, 0xfffffffc, 0xffffffff };

static void hostile(int iterations)
{
	uint32_t e[128], ne = edges(e), vals[sizeof(extremes) / 4 + 3], nv = 0, cuts = 0, words = 0;

	// cut at every edge, a byte before and after: never restores
	for (uint32_t i = 0; i < ne; i++) {
		for (int d = -1; d <= 1; d++) {
			uint32_t n = e[i] + d;

			if (e[i] > len || n >= len || (d < 0 && !e[i]))
				continue;
			memcpy(m, blob, n);
			assert(try(n) < 0);
			cuts++;
		}
	}
	// every header word after the build id, every word of the contexts',
	// resources' and contents' tables (not the replay streams' packets, nor
	// the data), each set to extreme values and to the blob's length and
	// just past it
	memcpy(vals, extremes, sizeof(extremes));
	nv = sizeof(extremes) / 4;
	vals[nv++] = len - 4;
	vals[nv++] = len;
	vals[nv++] = len + 4;
	for (uint32_t at = 24; at < len; at += 4) {
		bool table = at < 96 || (at >= get(blob, 72) && at < get(blob, 88)) || at >= get(blob, 80);

		if (!table) {
			// a context's id, counts and attachments, not its stream
			uint32_t c = get(blob, 64);

			for (uint32_t i = 0; i < get(blob, 68) && !table; i++) {
				table = at >= c && at < c + 12 + 4 * get(blob, c + 4);
				c += 12 + 4 * (get(blob, c + 4) + get(blob, c + 8));
			}
		}
		if (!table)
			continue;
		for (uint32_t v = 0; v < nv; v++) {
			memcpy(m, blob, len);
			put(m, at, vals[v]);
			try(len);
			words++;
		}
	}
	// seeded random flips, words, header offsets and cuts
	for (int it = 0; it < iterations; it++) {
		uint32_t n = len, at, v;

		memcpy(m, blob, len);
		switch (rnd() % 4) {
		case 0:
			for (int k = 1 + rnd() % 8; k--;) {
				at = rnd() % len;
				m[at] ^= 1 << rnd() % 8;
			}
			break;
		case 1:
			at = (rnd() % (len / 4)) * 4;
			v = rnd() % 3 ? rnd() : rnd() % 2 ? 0xffffffffu : rnd() % 64;
			put(m, at, v);
			break;
		case 2:
			at = 24 + (rnd() % 18) * 4;
			v = rnd() % 2 ? rnd() : len - rnd() % 64;
			put(m, at, v);
			break;
		default:
			n = rnd() % (len + 1);
		}
		try(n);
	}
	printf("hostile: %u cuts, %u words, %d random; 0 %d, EINVAL %d, ESTALE %d, ENOTSUP %d, EIO %d, ENOMEM %d\n",
	       cuts, words, iterations, zeros, codes[KW_VGPU_EINVAL], codes[KW_VGPU_ESTALE], codes[KW_VGPU_ENOTSUP],
	       codes[KW_VGPU_EIO], codes[KW_VGPU_ENOMEM]);
	ok++;
}

int main(int argc, char **argv)
{
	setvbuf(stdout, NULL, _IONBF, 0);
	round_trip();
	refusals();
	contents();
	overlapping_contents();
	hostile(argc > 1 ? atoi(argv[1]) : 20000);
	kw_vgpu_save_free();
	kw_snap_ctx_destroyed(1);
	for (size_t i = 0; i < NSPECS; i++)
		kw_snap_res_unref(specs[i].handle);
	for (int i = 0; i < ncells; i++)
		free(cells[i].b);
	free(blob);
	free(m);
	printf("ok %d\n", ok);
	return 0;
}
