// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kw_journal.c on the host, no GL: virgl packets in, the replay stream out.
// From the top of the tree, with virglrenderer's source (gl/wasm/build.sh
// source) for virgl_protocol.h:
//
//   cc -Wall -Werror -g -fsanitize=address,undefined -I gl/wasm
//      -I vendor/src/virglrenderer-wasm/src -o /tmp/journal-test
//      gl/wasm/test/journal-test.c gl/wasm/kw_journal.c && /tmp/journal-test

#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "kw_journal.h"
#include "virgl_hw.h"
#include "virgl_protocol.h"

// A command buffer under construction.
struct cb {
	uint32_t d[1024];
	uint32_t n;
};

// One packet: the header from CMD and OBJ, then LEN dwords; its offset in B.
static uint32_t pkt(struct cb *b, uint32_t cmd, uint32_t obj, uint32_t len, const uint32_t *dw)
{
	uint32_t at = b->n;

	assert(b->n + 1 + len <= sizeof(b->d) / 4);
	b->d[b->n++] = VIRGL_CMD0(cmd, obj, len);
	memcpy(b->d + b->n, dw, len * 4);
	b->n += len;
	return at;
}

#define PKT(b, cmd, obj, ...) \
	pkt(b, cmd, obj, sizeof((uint32_t[]){ __VA_ARGS__ }) / 4, (uint32_t[]){ __VA_ARGS__ })

static uint32_t blend(struct cb *b, uint32_t h, uint32_t s0)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_BLEND, h, s0, 0, 1, 2, 3, 4, 5, 6, 7, 8);
}

static uint32_t rasterizer(struct cb *b, uint32_t h)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_RASTERIZER, h, 0x4002, 0x3f800000, 0, 0,
		   0x3f800000, 0, 0, 0);
}

static uint32_t dsa(struct cb *b, uint32_t h, uint32_t s0)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_DSA, h, s0, 0, 0, 0);
}

static uint32_t view(struct cb *b, uint32_t h, uint32_t res)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, h, res, 67, 0, 0, 0x688);
}

static uint32_t sampler(struct cb *b, uint32_t h)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_STATE, h, 0x2200, 0, 0, 0x447a0000,
		   0, 0, 0, 0);
}

static uint32_t surface(struct cb *b, uint32_t h, uint32_t res)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SURFACE, h, res, 67, 0, 0);
}

static uint32_t destroy(struct cb *b, uint32_t h)
{
	return PKT(b, VIRGL_CCMD_DESTROY_OBJECT, 0, h);
}

static uint32_t sub(struct cb *b, uint32_t cmd, uint32_t id)
{
	return PKT(b, cmd, 0, id);
}

// The replay, recorded.
struct rec {
	uint32_t d[4096];
	uint32_t n, np;
	uint32_t at[256], len[256];
	int fail_at, calls; // EMIT fails with -5 on call FAIL_AT (1-based), 0: never
};

static int rec_emit(void *arg, const uint32_t *p, uint32_t ndw)
{
	struct rec *r = arg;

	r->calls++;
	if (r->fail_at && r->calls == r->fail_at)
		return -5;
	assert(ndw >= 1 && ndw == 1 + (p[0] >> 16));
	assert(r->np < 256 && r->n + ndw <= sizeof(r->d) / 4);
	r->at[r->np] = r->n;
	r->len[r->np++] = ndw;
	memcpy(r->d + r->n, p, ndw * 4);
	r->n += ndw;
	return 0;
}

static const uint32_t *rp(const struct rec *r, uint32_t i)
{
	return r->d + r->at[i];
}

static uint32_t cmd_of(const struct rec *r, uint32_t i)
{
	return rp(r, i)[0] & 0xff;
}

// Index of the Nth (0-based) packet of command CMD, or -1.
static int find(const struct rec *r, uint32_t cmd, int nth)
{
	for (uint32_t i = 0; i < r->np; i++)
		if (cmd_of(r, i) == cmd && nth-- == 0)
			return (int)i;
	return -1;
}

static int count(const struct rec *r, uint32_t cmd)
{
	int n = 0;

	for (uint32_t i = 0; i < r->np; i++)
		n += cmd_of(r, i) == cmd;
	return n;
}

// Index of the replayed packet equal to the one at OFF in B, or -1.
static int same(const struct rec *r, const struct cb *b, uint32_t off)
{
	uint32_t ndw = 1 + (b->d[off] >> 16);

	for (uint32_t i = 0; i < r->np; i++)
		if (r->len[i] == ndw && !memcmp(rp(r, i), b->d + off, ndw * 4))
			return (int)i;
	return -1;
}

static bool all_alive(uint32_t h)
{
	(void)h;
	return true;
}

static uint32_t dead_res; // a resource that no longer exists

static bool alive_but_dead(uint32_t h)
{
	return h != dead_res;
}

static void replay(const struct kw_journal *j, bool (*alive)(uint32_t), struct rec *r)
{
	memset(r, 0, sizeof(*r));
	assert(kw_journal_replay(j, alive, rec_emit, r) == 0);
}

static void submit(struct kw_journal *j, struct cb *b)
{
	kw_journal_submit(j, b->d, b->n);
}

static int ok;

static void create_destroy(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	uint32_t rs;

	blend(&b, 1, 0);
	rs = rasterizer(&b, 2);
	destroy(&b, 1);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(r.np == 1);
	assert(same(&r, &b, rs) == 0);
	kw_journal_free(j);
	ok++;
}

static void last_state_wins(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	uint32_t first, second, one;

	first = PKT(&b, VIRGL_CCMD_SET_VIEWPORT_STATE, 0, 0, 1, 2, 3, 4, 5, 6);
	second = PKT(&b, VIRGL_CCMD_SET_VIEWPORT_STATE, 0, 0, 11, 12, 13, 14, 15, 16);
	one = PKT(&b, VIRGL_CCMD_SET_VIEWPORT_STATE, 0, 1, 21, 22, 23, 24, 25, 26);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(count(&r, VIRGL_CCMD_SET_VIEWPORT_STATE) == 2);
	assert(same(&r, &b, first) < 0);
	assert(same(&r, &b, second) >= 0);
	assert(same(&r, &b, one) >= 0);
	kw_journal_free(j);
	ok++;
}

static void handle_reuse(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	uint32_t again;

	dsa(&b, 5, 0x3);
	destroy(&b, 5);
	again = dsa(&b, 5, 0x7);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(r.np == 1);
	assert(same(&r, &b, again) == 0);
	kw_journal_free(j);
	ok++;
}

static void long_shader(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, d = { 0 };
	struct rec r;
	uint32_t p[3];

	// 24 bytes of text in three pieces of 8: the first says the total, the
	// others their offset with the continuation bit
	p[0] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 9, 1, 24, 40, 0, 0x41, 0x42);
	p[1] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 9, 1, 8 | VIRGL_OBJ_SHADER_OFFSET_CONT,
		   40, 0, 0x43, 0x44);
	p[2] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 9, 1, 16 | VIRGL_OBJ_SHADER_OFFSET_CONT,
		   40, 0, 0x45, 0x46);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(r.np == 3);
	for (int i = 0; i < 3; i++)
		assert(same(&r, &b, p[i]) == i);
	destroy(&d, 9);
	submit(j, &d);
	replay(j, all_alive, &r);
	assert(r.np == 0);
	kw_journal_free(j);
	ok++;
}

static void dead_binding(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	int i;

	blend(&b, 1, 0);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_BLEND, 1);
	destroy(&b, 1);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(count(&r, VIRGL_CCMD_CREATE_OBJECT) == 0);
	i = find(&r, VIRGL_CCMD_BIND_OBJECT, 0);
	assert(i >= 0 && count(&r, VIRGL_CCMD_BIND_OBJECT) == 1);
	assert(((rp(&r, i)[0] >> 8) & 0xff) == VIRGL_OBJECT_BLEND);
	assert(rp(&r, i)[VIRGL_OBJ_BIND_HANDLE] == 0);
	kw_journal_free(j);
	ok++;
}

static void dead_resource(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	int i;

	view(&b, 5, 7);
	PKT(&b, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0, 1, 0, 5);
	submit(j, &b);
	dead_res = 7;
	replay(j, alive_but_dead, &r);
	assert(count(&r, VIRGL_CCMD_CREATE_OBJECT) == 0);
	i = find(&r, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0);
	assert(i >= 0 && count(&r, VIRGL_CCMD_SET_SAMPLER_VIEWS) == 1);
	assert(rp(&r, i)[VIRGL_SET_SAMPLER_VIEWS_SHADER_TYPE] == 1);
	assert(rp(&r, i)[VIRGL_SET_SAMPLER_VIEWS_START_SLOT] == 0);
	assert(r.len[i] == 4 && rp(&r, i)[VIRGL_SET_SAMPLER_VIEWS_V0_HANDLE] == 0);
	kw_journal_free(j);
	ok++;
}

static void sub_contexts(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, d = { 0 };
	struct rec r;
	uint32_t o1, o2;
	int c1, s1, c2, s2, i1, i2;

	sub(&b, VIRGL_CCMD_CREATE_SUB_CTX, 1);
	sub(&b, VIRGL_CCMD_SET_SUB_CTX, 1);
	o1 = blend(&b, 1, 0);
	sub(&b, VIRGL_CCMD_CREATE_SUB_CTX, 2);
	sub(&b, VIRGL_CCMD_SET_SUB_CTX, 2);
	o2 = rasterizer(&b, 1); // the same handle: objects are per sub context
	sub(&b, VIRGL_CCMD_SET_SUB_CTX, 1);
	submit(j, &b);
	replay(j, all_alive, &r);
	c1 = find(&r, VIRGL_CCMD_CREATE_SUB_CTX, 0);
	s1 = find(&r, VIRGL_CCMD_SET_SUB_CTX, 0);
	c2 = find(&r, VIRGL_CCMD_CREATE_SUB_CTX, 1);
	s2 = find(&r, VIRGL_CCMD_SET_SUB_CTX, 1);
	i1 = same(&r, &b, o1);
	i2 = same(&r, &b, o2);
	assert(c1 >= 0 && rp(&r, c1)[1] == 1 && s1 >= 0 && rp(&r, s1)[1] == 1);
	assert(c2 >= 0 && rp(&r, c2)[1] == 2 && s2 >= 0 && rp(&r, s2)[1] == 2);
	assert(c1 < s1 && s1 < i1 && i1 < c2);
	assert(c2 < s2 && s2 < i2);
	assert(cmd_of(&r, r.np - 1) == VIRGL_CCMD_SET_SUB_CTX && rp(&r, r.np - 1)[1] == 1);

	sub(&d, VIRGL_CCMD_DESTROY_SUB_CTX, 2);
	submit(j, &d);
	replay(j, all_alive, &r);
	assert(same(&r, &b, o1) >= 0 && same(&r, &b, o2) < 0);
	assert(count(&r, VIRGL_CCMD_CREATE_SUB_CTX) == 1);
	for (uint32_t i = 0; i < r.np; i++)
		assert(cmd_of(&r, i) == VIRGL_CCMD_CREATE_OBJECT || rp(&r, i)[1] == 1);
	kw_journal_free(j);
	ok++;
}

static void busy_query(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, e = { 0 }, g = { 0 };

	assert(kw_journal_busy(j) == 0);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 3, 0, 0, 7); // only live queries count
	PKT(&b, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	submit(j, &b);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_QUERY);
	PKT(&e, VIRGL_CCMD_END_QUERY, 0, 3);
	submit(j, &e);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_RESULT);
	PKT(&g, VIRGL_CCMD_GET_QUERY_RESULT, 0, 3, 0);
	submit(j, &g);
	assert(kw_journal_busy(j) == 0);
	kw_journal_free(j);
	ok++;
}

// An ended query is busy until its result is asked for (GET_QUERY_RESULT or
// its QBO form) or it is destroyed: a save in between would restore a query
// that the guest then asks about with no GL query run. END_QUERY and
// GET_QUERY_RESULT in one buffer, as Mesa sends them, leave nothing; a
// GET_QUERY_RESULT of another length or of no query changes nothing; a
// BEGIN_QUERY makes the query active again.
static void busy_result(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb a = { 0 }, b = { 0 }, c = { 0 }, d = { 0 }, e = { 0 };

	PKT(&a, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 3, 0, 0, 7);
	PKT(&a, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 4, 0, 0, 7);
	PKT(&a, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	PKT(&a, VIRGL_CCMD_END_QUERY, 0, 3);
	PKT(&a, VIRGL_CCMD_GET_QUERY_RESULT, 0, 3, 0);
	submit(j, &a);
	assert(kw_journal_busy(j) == 0);
	PKT(&b, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	PKT(&b, VIRGL_CCMD_END_QUERY, 0, 3);
	PKT(&b, VIRGL_CCMD_GET_QUERY_RESULT, 0, 3);
	PKT(&b, VIRGL_CCMD_GET_QUERY_RESULT, 0, 99, 0);
	submit(j, &b);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_RESULT);
	PKT(&c, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	submit(j, &c);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_QUERY);
	PKT(&d, VIRGL_CCMD_END_QUERY, 0, 3);
	PKT(&d, VIRGL_CCMD_BEGIN_QUERY, 0, 4);
	PKT(&d, VIRGL_CCMD_END_QUERY, 0, 4);
	PKT(&d, VIRGL_CCMD_GET_QUERY_RESULT_QBO, 0, 3, 0, 0, 0, 0, 0);
	submit(j, &d);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_RESULT); // 4's
	destroy(&e, 4);
	submit(j, &e);
	assert(kw_journal_busy(j) == 0);
	kw_journal_free(j);
	ok++;
}

static void busy_xfb(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, e = { 0 };

	PKT(&b, VIRGL_CCMD_SET_STREAMOUT_TARGETS, 0, 0, 4);
	submit(j, &b);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_XFB);
	PKT(&e, VIRGL_CCMD_SET_STREAMOUT_TARGETS, 0, 0);
	submit(j, &e);
	assert(kw_journal_busy(j) == 0);
	kw_journal_free(j);
	ok++;
}

static void garbage(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb a = { 0 }, b = { 0 };
	struct rec r;
	uint32_t o1, o2;

	// a rasterizer header that claims 9 dwords with 2 left in the buffer
	o1 = blend(&a, 1, 0);
	a.d[a.n++] = VIRGL_CMD0(VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_RASTERIZER, 9);
	a.d[a.n++] = 2;
	a.d[a.n++] = 0;
	submit(j, &a);
	// a command number past the protocol's last
	o2 = dsa(&b, 3, 0x1);
	b.d[b.n++] = VIRGL_CMD0(VIRGL_MAX_COMMANDS + 9, 0, 1);
	b.d[b.n++] = 0xdeadbeef;
	submit(j, &b);
	kw_journal_submit(j, b.d, 0);
	replay(j, all_alive, &r);
	assert(r.np == 2);
	assert(same(&r, &a, o1) >= 0 && same(&r, &b, o2) >= 0);
	kw_journal_free(j);
	ok++;
}

// SET_SAMPLER_VIEWS drops the views above its last slot (vrend_set_num_sampler_views);
// BIND_SAMPLER_STATES sets only its own slots.
static void sampler_ranges(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	int i;

	for (uint32_t h = 1; h <= 4; h++)
		view(&b, h, 7);
	for (uint32_t h = 11; h <= 13; h++)
		sampler(&b, h);
	PKT(&b, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0, 0, 0, 1, 2, 3);
	PKT(&b, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0, 0, 1, 4); // drops slot 2
	PKT(&b, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0, 0, 3, 2); // slot 3 only
	PKT(&b, VIRGL_CCMD_BIND_SAMPLER_STATES, 0, 0, 0, 11, 12, 13);
	PKT(&b, VIRGL_CCMD_BIND_SAMPLER_STATES, 0, 0, 1, 11); // slot 1 only
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(count(&r, VIRGL_CCMD_CREATE_OBJECT) == 7);
	assert(count(&r, VIRGL_CCMD_SET_SAMPLER_VIEWS) == 1);
	i = find(&r, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0);
	assert(r.len[i] == 7 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 0, 0, 1, 4, 0, 2 }, 24));
	assert(count(&r, VIRGL_CCMD_BIND_SAMPLER_STATES) == 1);
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 0);
	assert(r.len[i] == 6 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 0, 0, 11, 11, 13 }, 20));
	kw_journal_free(j);
	ok++;
}

// Every handle field of a kept binding is checked at replay: objects (live in
// this sub context, of the type named, on a live resource) and resources.
static void dead_handles(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	uint32_t vs;
	int i;

	surface(&b, 20, 7);  // on the dead resource
	surface(&b, 21, 8);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 30, 0, 0, 7);
	vs = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 40, 0, 8, 2, 0, 0x41, 0x42);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 41, 1, 8, 2, 0, 0x41, 0x42);
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 40, 0);
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 41, 1);
	destroy(&b, 41);
	dsa(&b, 22, 0x1);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_DSA, 22);
	destroy(&b, 22);
	surface(&b, 22, 8); // the handle now names a surface, not a DSA
	PKT(&b, VIRGL_CCMD_SET_FRAMEBUFFER_STATE, 0, 1, 21, 20);
	PKT(&b, VIRGL_CCMD_SET_VERTEX_BUFFERS, 0, 16, 0, 7, 32, 64, 8);
	PKT(&b, VIRGL_CCMD_SET_INDEX_BUFFER, 0, 7, 2, 0);
	PKT(&b, VIRGL_CCMD_SET_UNIFORM_BUFFER, 0, 1, 2, 0, 256, 8);
	PKT(&b, VIRGL_CCMD_SET_RENDER_CONDITION, 0, 30, 0, 0);
	submit(j, &b);
	dead_res = 7;
	replay(j, alive_but_dead, &r);
	// the surface and the query on resource 7, shader 41 and DSA 22 are not made
	assert(count(&r, VIRGL_CCMD_CREATE_OBJECT) == 3 && same(&r, &b, vs) >= 0);
	i = find(&r, VIRGL_CCMD_BIND_SHADER, 0);
	assert(rp(&r, i)[1] == 40 && rp(&r, i)[2] == 0);
	i = find(&r, VIRGL_CCMD_BIND_SHADER, 1);
	assert(rp(&r, i)[1] == 0 && rp(&r, i)[2] == 1);
	i = find(&r, VIRGL_CCMD_BIND_OBJECT, 0);
	assert(rp(&r, i)[1] == 0);
	// its only colour buffer dead: no colour buffers (vrend refuses 1 buffer, handle 0)
	i = find(&r, VIRGL_CCMD_SET_FRAMEBUFFER_STATE, 0);
	assert(r.len[i] == 3 && rp(&r, i)[1] == 0 && rp(&r, i)[2] == 21);
	i = find(&r, VIRGL_CCMD_SET_VERTEX_BUFFERS, 0);
	assert(r.len[i] == 7 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 16, 0, 0, 32, 64, 8 }, 24));
	i = find(&r, VIRGL_CCMD_SET_INDEX_BUFFER, 0);
	assert(r.len[i] == 4 && rp(&r, i)[1] == 0 && rp(&r, i)[2] == 2);
	i = find(&r, VIRGL_CCMD_SET_UNIFORM_BUFFER, 0);
	assert(r.len[i] == 6 && rp(&r, i)[VIRGL_SET_UNIFORM_BUFFER_RES_HANDLE] == 8);
	i = find(&r, VIRGL_CCMD_SET_RENDER_CONDITION, 0);
	assert(rp(&r, i)[1] == 0);
	kw_journal_free(j);
	ok++;
}

// The journal follows the decoder: it stops at an unknown command; packets the
// decoder refuses for their length or range are not kept; a create with a
// handle that exists replaces the object (vrend's hash table does).
static void decoder_rules(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, c = { 0 };
	struct rec r;
	uint32_t old, o;

	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_BLEND, 1, 0, 0); // a blend is 11 dwords
	PKT(&b, VIRGL_CCMD_SET_VIEWPORT_STATE, 0, 16, 1, 2, 3, 4, 5, 6); // slot 16 of 16
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_SHADER, 1);         // BIND_SHADER's job
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, 2, 0, 67, 0, 0, 0); // no resource
	old = dsa(&b, 3, 0x1);
	o = dsa(&b, 3, 0x5);
	submit(j, &b);
	c.d[c.n++] = VIRGL_CMD0(VIRGL_MAX_COMMANDS, 0, 0);
	dsa(&c, 4, 0x1);
	submit(j, &c);
	replay(j, all_alive, &r);
	assert(r.np == 1 && same(&r, &b, o) == 0 && same(&r, &b, old) < 0);
	kw_journal_free(j);
	ok++;
}

// CREATE_SUB_CTX makes a new sub context current (vrend_renderer_create_sub_ctx),
// not an existing one; objects are per sub context; DESTROY_SUB_CTX of the
// current one goes back to 0, and 0 is never destroyed.
static void sub_ctx_rules(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, d = { 0 };
	struct rec r;
	uint32_t o3, o0;

	sub(&b, VIRGL_CCMD_CREATE_SUB_CTX, 3);
	o3 = blend(&b, 1, 0x3);       // in 3, with no SET_SUB_CTX
	sub(&b, VIRGL_CCMD_SET_SUB_CTX, 0);
	sub(&b, VIRGL_CCMD_CREATE_SUB_CTX, 3);  // exists: stays on 0
	o0 = dsa(&b, 2, 0x1);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_BLEND, 1); // live in 3 only: vrend ignores it
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(same(&r, &b, o0) == 0); // sub context 0 first, current at the start
	assert(count(&r, VIRGL_CCMD_BIND_OBJECT) == 0);
	assert(same(&r, &b, o3) > find(&r, VIRGL_CCMD_SET_SUB_CTX, 0));
	assert(cmd_of(&r, r.np - 1) == VIRGL_CCMD_SET_SUB_CTX && rp(&r, r.np - 1)[1] == 0);

	sub(&d, VIRGL_CCMD_SET_SUB_CTX, 3);
	sub(&d, VIRGL_CCMD_DESTROY_SUB_CTX, 3);
	sub(&d, VIRGL_CCMD_DESTROY_SUB_CTX, 0);
	dsa(&d, 5, 0x1);              // back on 0
	submit(j, &d);
	replay(j, all_alive, &r);
	assert(count(&r, VIRGL_CCMD_CREATE_SUB_CTX) == 0 && count(&r, VIRGL_CCMD_SET_SUB_CTX) == 0);
	assert(count(&r, VIRGL_CCMD_CREATE_OBJECT) == 2 && same(&r, &b, o0) == 0);
	kw_journal_free(j);
	ok++;
}

// Destroying a sampler state empties its slots and moves the bound ones above
// down, in every stage (vrend_destroy_sampler_state_object); a create that
// replaces it does the same. A handle that names no live sampler state (or
// view) when bound binds nothing, even once such an object is made.
static void sampler_shift(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, d = { 0 };
	struct rec r;
	int i;

	for (uint32_t h = 11; h <= 13; h++)
		sampler(&b, h);
	PKT(&b, VIRGL_CCMD_BIND_SAMPLER_STATES, 0, 1, 0, 11, 12, 13);
	PKT(&b, VIRGL_CCMD_BIND_SAMPLER_STATES, 0, 0, 0, 12, 13);
	PKT(&b, VIRGL_CCMD_BIND_SAMPLER_STATES, 0, 2, 0, 55); // no such object yet
	sampler(&b, 55);
	PKT(&b, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0, 3, 0, 60);   // no such object yet
	view(&b, 60, 7);
	destroy(&b, 12);
	submit(j, &b);
	replay(j, all_alive, &r);
	i = find(&r, VIRGL_CCMD_SET_SAMPLER_VIEWS, 0);
	assert(r.len[i] == 4 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 3, 0, 0 }, 12));
	assert(count(&r, VIRGL_CCMD_BIND_SAMPLER_STATES) == 3); // stages 0, 1, 2 in order
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 0);
	assert(r.len[i] == 5 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 0, 0, 13, 0 }, 16));
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 1);
	assert(r.len[i] == 6 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 1, 0, 11, 13, 0 }, 20));
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 2);
	assert(r.len[i] == 4 && !memcmp(rp(&r, i) + 1, (uint32_t[]){ 2, 0, 0 }, 12));

	sampler(&d, 13); // replaces the bound 13
	submit(j, &d);
	replay(j, all_alive, &r);
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 0);
	assert(!memcmp(rp(&r, i) + 1, (uint32_t[]){ 0, 0, 0, 0 }, 16));
	i = find(&r, VIRGL_CCMD_BIND_SAMPLER_STATES, 1);
	assert(!memcmp(rp(&r, i) + 1, (uint32_t[]){ 1, 0, 11, 0, 0 }, 20));
	kw_journal_free(j);
	ok++;
}

// vrend ignores BIND_SHADER of no live shader or of a shader of another
// stage, and BIND_OBJECT of no live object of that type: the binding before
// stays. BIND_SHADER of handle 0 unbinds.
static void ignored_binds(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	int i;

	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 40, 0, 8, 2, 0, 0x41, 0x42); // vertex
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 41, 1, 8, 2, 0, 0x41, 0x42); // fragment
	blend(&b, 1, 0);
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 41, 1);
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 40, 1); // a vertex shader at the fragment stage
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 99, 0); // no such shader
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 40, 6); // no such stage
	PKT(&b, VIRGL_CCMD_BIND_SHADER, 0, 0, 2);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_BLEND, 1);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_BLEND, 77);
	PKT(&b, VIRGL_CCMD_BIND_OBJECT, VIRGL_OBJECT_RASTERIZER, 1); // 1 is a blend
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(count(&r, VIRGL_CCMD_BIND_SHADER) == 2);
	i = find(&r, VIRGL_CCMD_BIND_SHADER, 0);
	assert(rp(&r, i)[1] == 41 && rp(&r, i)[2] == 1);
	i = find(&r, VIRGL_CCMD_BIND_SHADER, 1);
	assert(rp(&r, i)[1] == 0 && rp(&r, i)[2] == 2);
	assert(count(&r, VIRGL_CCMD_BIND_OBJECT) == 1);
	i = find(&r, VIRGL_CCMD_BIND_OBJECT, 0);
	assert(((rp(&r, i)[0] >> 8) & 0xff) == VIRGL_OBJECT_BLEND && rp(&r, i)[1] == 1);
	kw_journal_free(j);
	ok++;
}

// Only a live query object can be active: BEGIN_QUERY of no query (or of
// another kind of object) changes nothing, and destroying an active query
// ends it.
static void query_handles(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, c = { 0 }, d = { 0 }, e = { 0 }, f = { 0 };

	blend(&b, 5, 0);
	PKT(&b, VIRGL_CCMD_BEGIN_QUERY, 0, 5);
	PKT(&b, VIRGL_CCMD_BEGIN_QUERY, 0, 99);
	submit(j, &b);
	assert(kw_journal_busy(j) == 0);
	PKT(&c, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 3, 0, 0, 7);
	PKT(&c, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_QUERY, 4, 0, 0, 7);
	PKT(&c, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	PKT(&c, VIRGL_CCMD_BEGIN_QUERY, 0, 3);
	PKT(&c, VIRGL_CCMD_END_QUERY, 0, 4); // not begun
	submit(j, &c);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_QUERY);
	destroy(&d, 3);
	submit(j, &d);
	assert(kw_journal_busy(j) == 0);
	PKT(&e, VIRGL_CCMD_BEGIN_QUERY, 0, 4);
	PKT(&e, VIRGL_CCMD_END_QUERY, 0, 4);
	submit(j, &e);
	assert(kw_journal_busy(j) == KW_JOURNAL_BUSY_RESULT);
	destroy(&f, 4);
	submit(j, &f);
	assert(kw_journal_busy(j) == 0);
	kw_journal_free(j);
	ok++;
}

static uint32_t piece(struct cb *b, uint32_t h, uint32_t stage, uint32_t offlen, uint32_t t)
{
	return PKT(b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, h, stage, offlen, 40, 0, t, t + 1);
}

#define CONT VIRGL_OBJ_SHADER_OFFSET_CONT

// vrend_create_shader's rules for long shaders: a continuation must start
// where the text so far ends and fit the length the first piece gave, or
// vrend drops the shader and ends the transfer; while one is in transfer a
// new shader of its stage and a continuation of another handle are refused; a
// continuation with no transfer destroys the object with its handle; a first
// piece longer than the length it gives is refused.
static void long_shader_checks(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 }, c = { 0 }, d = { 0 };
	struct rec r;
	uint32_t p0, p1, p2, other, after;

	piece(&b, 9, 1, 24, 1);
	piece(&b, 9, 1, 16 | CONT, 3);          // the text so far ends at 8
	after = piece(&b, 10, 1, 8, 5);         // the transfer ended: a new one is taken
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(r.np == 1 && same(&r, &b, after) == 0);
	kw_journal_free(j);

	j = kw_journal_new();
	piece(&c, 9, 1, 16, 1);
	PKT(&c, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SHADER, 9, 1, 8 | CONT, 40, 0, 1, 2, 3, 4); // 16 > 8 left
	piece(&c, 20, 0, 8, 7);
	piece(&c, 20, 0, 8 | CONT, 7);          // no transfer: shader 20 goes
	piece(&c, 21, 0, 4, 7);                 // 8 bytes, says 4
	submit(j, &c);
	replay(j, all_alive, &r);
	assert(r.np == 0);
	kw_journal_free(j);

	j = kw_journal_new();
	p0 = piece(&d, 9, 1, 24, 1);
	piece(&d, 10, 1, 8, 5);                 // a new fragment shader during the transfer
	piece(&d, 12, 1, 8 | CONT, 5);          // another handle's continuation
	other = piece(&d, 11, 0, 8, 5);         // another stage is free
	p1 = piece(&d, 9, 1, 8 | CONT, 3);
	p2 = piece(&d, 9, 1, 16 | CONT, 5);
	submit(j, &d);
	replay(j, all_alive, &r);
	assert(r.np == 4);
	assert(same(&r, &d, p0) == 0 && same(&r, &d, p1) == 1 && same(&r, &d, p2) == 2);
	assert(same(&r, &d, other) == 3);
	kw_journal_free(j);
	ok++;
}

// The decoder's range checks of object creates: a vertex element's buffer
// index, a sampler view's format and target, a surface's format and layers,
// a sampler state's mip filter.
static void create_ranges(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r;
	uint32_t keep[4];

	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_VERTEX_ELEMENTS, 1, 0, 0, 32, 1);
	keep[0] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_VERTEX_ELEMENTS, 2, 0, 0, 31, 1);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, 3, 7, 0, 0, 0, 0x688);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, 4, 7, VIRGL_FORMAT_MAX, 0, 0, 0x688);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, 5, 7, 67 | 9u << 24, 0, 0, 0x688);
	keep[1] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_VIEW, 6, 7, 67 | 2u << 24, 0, 0, 0x688);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SURFACE, 7, 7, VIRGL_FORMAT_MAX, 0, 0);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SURFACE, 8, 7, 67, 0, 0x00010002); // layers 2..1
	keep[2] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SURFACE, 9, 7, 67, 0, 0x00010001);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_MSAA_SURFACE, 10, 7, VIRGL_FORMAT_MAX, 0, 0, 4);
	PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_STATE, 11, 3u << 11, 0, 0, 0, 0, 0, 0, 0);
	keep[3] = PKT(&b, VIRGL_CCMD_CREATE_OBJECT, VIRGL_OBJECT_SAMPLER_STATE, 12, 2u << 11, 0, 0, 0, 0, 0, 0,
		      0);
	submit(j, &b);
	replay(j, all_alive, &r);
	assert(r.np == 4);
	for (int i = 0; i < 4; i++)
		assert(same(&r, &b, keep[i]) == i);
	kw_journal_free(j);
	ok++;
}

static void emit_error(void)
{
	struct kw_journal *j = kw_journal_new();
	struct cb b = { 0 };
	struct rec r = { .fail_at = 2 };

	blend(&b, 1, 0);
	rasterizer(&b, 2);
	dsa(&b, 3, 0);
	submit(j, &b);
	assert(kw_journal_replay(j, all_alive, rec_emit, &r) == -5);
	assert(r.calls == 2 && r.np == 1);
	kw_journal_free(j);
	ok++;
}

// The GLES 3.1 and 3.2 state commands (not kept) taint the journal, which
// keeps the rest; kw_journal_taint taints it too, and the first reason stays.
static void taint(void)
{
	static const struct {
		uint32_t cmd;
		const char *name;
	} unkept[] = {
		{ VIRGL_CCMD_SET_TESS_STATE, "SET_TESS_STATE" },
		{ VIRGL_CCMD_SET_SHADER_BUFFERS, "SET_SHADER_BUFFERS" },
		{ VIRGL_CCMD_SET_SHADER_IMAGES, "SET_SHADER_IMAGES" },
		{ VIRGL_CCMD_SET_ATOMIC_BUFFERS, "SET_ATOMIC_BUFFERS" },
		{ VIRGL_CCMD_SET_FRAMEBUFFER_STATE_NO_ATTACH, "SET_FRAMEBUFFER_STATE_NO_ATTACH" },
	};
	struct kw_journal *j;
	struct rec r;

	for (unsigned i = 0; i < sizeof(unkept) / sizeof(unkept[0]); i++) {
		struct cb b = { 0 };
		const char *why;

		j = kw_journal_new();
		assert(!kw_journal_tainted(j));
		blend(&b, 1, 0);
		PKT(&b, unkept[i].cmd, 0, 0, 0, 0);
		rasterizer(&b, 2);
		submit(j, &b);
		why = kw_journal_tainted(j);
		assert(why && strstr(why, unkept[i].name));
		replay(j, all_alive, &r);
		assert(r.np == 2);
		kw_journal_free(j);
	}
	j = kw_journal_new();
	kw_journal_taint(j, "a command buffer failed");
	kw_journal_taint(j, "another reason");
	assert(!strcmp(kw_journal_tainted(j), "a command buffer failed"));
	kw_journal_free(j);
	ok++;
}

int main(void)
{
	create_destroy();
	last_state_wins();
	handle_reuse();
	long_shader();
	dead_binding();
	dead_resource();
	sub_contexts();
	busy_query();
	busy_result();
	busy_xfb();
	garbage();
	sampler_ranges();
	dead_handles();
	decoder_rules();
	sub_ctx_rules();
	emit_error();
	sampler_shift();
	ignored_binds();
	query_handles();
	long_shader_checks();
	create_ranges();
	taint();
	printf("ok %d\n", ok);
	return 0;
}
