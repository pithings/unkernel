// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The journal of one guest GL context (kw_journal.h): its virgl command
// streams are walked packet by packet before the renderer's decoder
// (src/vrend/vrend_decode.c) runs them, and what the decoder would keep is
// kept here as packets, so that a replay through the same decoder makes the
// same objects and sets the same state again.
//
// Per sub context (vrend's object tables and state are per sub context):
//
//   objects   the CREATE_OBJECT packets of each live object, by handle, in
//             creation order. A create with a handle that exists replaces
//             the object (vrend's hash table does); a long shader's
//             continuation pieces (VIRGL_OBJ_SHADER_OFFSET_CONT) are appended
//             to its first piece under vrend_create_shader's rules;
//             DESTROY_OBJECT drops every piece. Dropping an object does what
//             vrend does on destroying it: a sampler state leaves the slots
//             that held it, the bound ones above moving down.
//   slots     the last packet of each state command, per slot (BIND_OBJECT
//             per type, BIND_SHADER per stage, the constant buffer per stage,
//             a uniform buffer per stage and index, a tweak per id, and one
//             each of the rest). Kept as sent, but a binding vrend ignores
//             (no live object of that type, a shader of another stage) is
//             not kept; at replay every handle field is checked and a dead
//             one is sent as 0.
//   ranges    commands that set a range of slots, kept per slot and sent again
//             as new packets: SET_VIEWPORT_STATE and SET_SCISSOR_STATE (one
//             packet per slot set), SET_SAMPLER_VIEWS (which also drops the
//             views above its last slot) and BIND_SAMPLER_STATES (one packet
//             per stage from slot 0). A handle that names no live view or
//             sampler state when set is kept as 0, as vrend binds nothing.
//   queries   which live query objects are begun and not ended, and which
//             ended without their result asked for since; transform
//             feedback: whether stream-out targets are set (kw_journal_busy).
//
// The GLES 3.1 and 3.2 state commands (tessellation, shader buffers and
// images, atomic counters, a framebuffer without attachments) are not kept:
// one of them taints the journal (kw_journal_tainted), as nothing replays it.
// The capset profile of snapshot sessions (kw_snap.c) does not offer them.
//
// Packets that vrend_decode.c's own length and range checks refuse are not
// kept, and the walk stops where the decoder stops (an unknown command, a
// packet past the end). What the journal cannot see: a packet that fails
// further in (a missing resource, a shader that does not compile) makes the
// decoder stop with the rest of the buffer kept here, a GL_OUT_OF_MEMORY
// fails the buffer after all of it ran (any other host GL error only drops
// its call: virglrenderer patch 19), and a context error (vrend's in_error)
// leaves the decoder going. Its owner taints it then (kw_snap.c).

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "kw_journal.h"
#include "virgl_hw.h"      // VIRGL_FORMAT_MAX (gallium's PIPE_FORMAT_COUNT)
#include "virgl_protocol.h"

// vrend's limits (gallium's p_defines.h and p_state.h), checked as its decoder does
#define STAGES 6            // PIPE_SHADER_TYPES
#define STAGE_COMPUTE 5     // PIPE_SHADER_COMPUTE
#define VIEWPORTS 16        // PIPE_MAX_VIEWPORTS
#define VIEWS 128           // PIPE_MAX_SHADER_SAMPLER_VIEWS
#define SAMPLERS 32         // PIPE_MAX_SAMPLERS
#define UBOS 32             // PIPE_MAX_CONSTANT_BUFFERS
#define ATTRIBS 32          // PIPE_MAX_ATTRIBS
#define SO_OUTPUTS 64       // PIPE_MAX_SO_OUTPUTS
#define SO_TARGETS 16       // vrend_decode_set_streamout_targets
#define TEXTURE_TYPES 9     // PIPE_MAX_TEXTURE_TYPES
#define MIPFILTER_LAST 2    // PIPE_TEX_MIPFILTER_NONE (NEAREST 0, LINEAR 1)
#define COLOR_BUFS VIRGL_MAX_COLOR_BUFS

// the most dwords one object or slot keeps (1 GiB), so sizes never wrap
#define MAX_DW (1u << 28)

// the state slots, in replay order (the ranges go between FB and VBS: a
// viewport's depth range depends on the rasterizer bound when it is set)
enum {
	S_TWEAK,                                       // + tweak id
	S_SHADER = S_TWEAK + virgl_tweak_undefined,    // + stage
	S_BLEND = S_SHADER + STAGES,                   // BIND_OBJECT
	S_RASTERIZER,
	S_DSA,
	S_VE,
	S_FB,
	S_VBS,
	S_IB,
	S_CONSTS,                                      // + stage
	S_UBO = S_CONSTS + STAGES,                     // + stage * UBOS + index
	S_STENCIL_REF = S_UBO + STAGES * UBOS,
	S_BLEND_COLOR,
	S_CLIP,
	S_SAMPLE_MASK,
	S_MIN_SAMPLES,
	S_STIPPLE,
	S_STREAMOUT,
	S_RENDER_COND,
	NSLOTS
};

// the largest packet the replay builds or patches: SET_SAMPLER_VIEWS of every
// slot (the patched kinds are smaller: SET_VERTEX_BUFFERS is 1 + 3 * ATTRIBS)
#define BUILT_DW (3 + VIEWS)
_Static_assert(1 + 3 * ATTRIBS <= BUILT_DW, "SET_VERTEX_BUFFERS does not fit");

struct obj {
	uint32_t handle, type, res; // type as vrend files it; res: what it is made on, or 0
	uint32_t ndw, cap;
	uint32_t *pkts;             // its CREATE_OBJECT packets, back to back
	bool active;                // a query begun and not ended
	bool unasked;               // a query ended, its result not asked for since
	struct obj *prev, *next;    // creation order
	struct obj *hnext;          // hash chain
};

// vrend's long_shader_in_progress[stage]; it outlives its shader object
struct long_shader {
	bool on;
	uint32_t handle, cur, total; // bytes of text so far, and in all
	struct obj *obj;             // the shader while it lives, else NULL
};

struct slot {
	uint32_t *p; // a packet, or NULL
	uint32_t ndw, cap;
};

struct sub {
	uint32_t id;
	struct sub *next;
	struct obj *first, *last, **tab;
	uint32_t tabsize, nobj;
	struct slot slots[NSLOTS];
	uint32_t vp[VIEWPORTS][6], sc[VIEWPORTS][2];
	uint32_t vp_set, sc_set;    // bit per slot
	uint32_t views[STAGES][VIEWS], nviews[STAGES];
	uint32_t samplers[STAGES][SAMPLERS], nsamplers[STAGES];
	struct long_shader ls[STAGES];
	uint32_t nactive;           // active queries
	uint32_t nunasked;          // queries ended, their results not asked for
	bool xfb;
};

struct kw_journal {
	struct sub *subs, *cur; // creation order: sub context 0 first, never destroyed
	bool failed;            // a packet was lost to a failed allocation
	bool tainted;           // kw_journal_tainted: why
	char why[96];
};

// Room for NEED dwords in *P of capacity *CAP; false past MAX_DW or out of memory.
static bool grow(uint32_t **p, uint32_t *cap, uint32_t need)
{
	uint32_t c = *cap;
	uint32_t *n;

	if (need <= c)
		return true;
	if (need > MAX_DW)
		return false;
	c = c > MAX_DW / 2 ? MAX_DW : 2 * c;
	if (c < need)
		c = need;
	n = realloc(*p, (size_t)c * 4);
	if (!n)
		return false;
	*p = n;
	*cap = c;
	return true;
}

static uint32_t hash(uint32_t h, uint32_t size)
{
	return (h * 2654435761u) & (size - 1);
}

static struct obj *obj_find(const struct sub *s, uint32_t h)
{
	struct obj *o;

	if (!s->tab)
		return NULL;
	for (o = s->tab[hash(h, s->tabsize)]; o; o = o->hnext)
		if (o->handle == h)
			return o;
	return NULL;
}

// whether H names a live object of TYPE in S (vrend_object_lookup)
static bool live(const struct sub *s, uint32_t h, uint32_t type)
{
	const struct obj *o = obj_find(s, h);

	return o && o->type == type;
}

// vrend_destroy_sampler_state_object: in every stage the slots that held
// sampler state H go empty, and the ones above move down by as many.
static void samplers_drop(struct sub *s, uint32_t h)
{
	for (int st = 0; st < STAGES; st++) {
		uint32_t *t = s->samplers[st], gone = 0;

		for (uint32_t i = 0; i < SAMPLERS; i++) {
			if (t[i] == h) {
				t[i] = 0;
				gone++;
			} else if (gone) {
				t[i - gone] = t[i];
				t[i] = 0;
			}
		}
	}
}

static void obj_free(struct obj *o)
{
	free(o->pkts);
	free(o);
}

// O leaves S, with what vrend does when it destroys such an object.
static void obj_drop(struct sub *s, struct obj *o)
{
	struct obj **pp = &s->tab[hash(o->handle, s->tabsize)];

	while (*pp != o)
		pp = &(*pp)->hnext;
	*pp = o->hnext;
	if (o->prev)
		o->prev->next = o->next;
	else
		s->first = o->next;
	if (o->next)
		o->next->prev = o->prev;
	else
		s->last = o->prev;
	s->nobj--;
	if (o->active)
		s->nactive--;
	if (o->unasked)
		s->nunasked--;
	for (int i = 0; i < STAGES; i++)
		if (s->ls[i].obj == o)
			s->ls[i].obj = NULL;
	if (o->type == VIRGL_OBJECT_SAMPLER_STATE)
		samplers_drop(s, o->handle);
	obj_free(o);
}

static void set_unasked(struct sub *s, struct obj *o, bool on)
{
	if (o->unasked != on) {
		o->unasked = on;
		if (on)
			s->nunasked++;
		else
			s->nunasked--;
	}
}

static bool obj_append(struct obj *o, const uint32_t *p, uint32_t ndw)
{
	if (!grow(&o->pkts, &o->cap, o->ndw + ndw))
		return false;
	memcpy(o->pkts + o->ndw, p, ndw * 4);
	o->ndw += ndw;
	return true;
}

static bool tab_grow(struct sub *s)
{
	uint32_t size = s->tabsize ? 2 * s->tabsize : 64;
	struct obj **tab = calloc(size, sizeof(*tab));

	if (!tab)
		return false;
	for (struct obj *o = s->first; o; o = o->next) {
		uint32_t b = hash(o->handle, size);

		o->hnext = tab[b];
		tab[b] = o;
	}
	free(s->tab);
	s->tab = tab;
	s->tabsize = size;
	return true;
}

// A new object at the end of the creation order, or NULL when out of memory.
static struct obj *obj_add(struct sub *s, uint32_t h, uint32_t type, uint32_t res, const uint32_t *p,
			   uint32_t ndw)
{
	struct obj *o;
	uint32_t b;

	if (s->nobj >= s->tabsize && !tab_grow(s))
		return NULL;
	o = calloc(1, sizeof(*o));
	if (!o || !obj_append(o, p, ndw)) {
		free(o);
		return NULL;
	}
	o->handle = h;
	o->type = type;
	o->res = res;
	o->prev = s->last;
	if (s->last)
		s->last->next = o;
	else
		s->first = o;
	s->last = o;
	b = hash(h, s->tabsize);
	o->hnext = s->tab[b];
	s->tab[b] = o;
	s->nobj++;
	return o;
}

static struct sub *sub_new(uint32_t id)
{
	struct sub *s = calloc(1, sizeof(*s));

	if (s)
		s->id = id;
	return s;
}

static void sub_free(struct sub *s)
{
	while (s->first) {
		struct obj *o = s->first;

		s->first = o->next;
		obj_free(o);
	}
	free(s->tab);
	for (int k = 0; k < NSLOTS; k++)
		free(s->slots[k].p);
	free(s);
}

static struct sub *sub_find(const struct kw_journal *j, uint32_t id)
{
	for (struct sub *s = j->subs; s; s = s->next)
		if (s->id == id)
			return s;
	return NULL;
}

struct kw_journal *kw_journal_new(void)
{
	struct kw_journal *j = calloc(1, sizeof(*j));

	if (!j)
		return NULL;
	j->subs = j->cur = sub_new(0);
	if (!j->subs) {
		free(j);
		return NULL;
	}
	return j;
}

void kw_journal_free(struct kw_journal *j)
{
	if (!j)
		return;
	while (j->subs) {
		struct sub *s = j->subs;

		j->subs = s->next;
		sub_free(s);
	}
	free(j);
}

// vrend_decode_create_surface_common's checks: a format, layers first <= last
static bool surface_ok(const uint32_t *p)
{
	uint32_t layers = p[VIRGL_OBJ_SURFACE_TEXTURE_LAYERS];

	return p[VIRGL_OBJ_SURFACE_FORMAT] < VIRGL_FORMAT_MAX && (layers >> 16) >= (layers & 0xffff);
}

// Whether the decoder takes this CREATE_OBJECT's length and fields (the
// checks of vrend_decode_create_*); *TYPE becomes the type vrend files the
// object under, *RES the resource it is made on.
static bool create_ok(const uint32_t *p, uint32_t len, uint32_t *type, uint32_t *res)
{
	uint32_t v;

	*res = 0;
	switch (*type) {
	case VIRGL_OBJECT_BLEND:
		return len == VIRGL_OBJ_BLEND_SIZE;
	case VIRGL_OBJECT_DSA:
		return len == VIRGL_OBJ_DSA_SIZE;
	case VIRGL_OBJECT_RASTERIZER:
		return len == VIRGL_OBJ_RS_SIZE;
	case VIRGL_OBJECT_SHADER:
		if (len < VIRGL_OBJ_SHADER_HDR_SIZE(0) || p[VIRGL_OBJ_SHADER_TYPE] >= STAGES)
			return false;
		if (p[VIRGL_OBJ_SHADER_TYPE] == STAGE_COMPUTE)
			return true;
		return p[VIRGL_OBJ_SHADER_SO_NUM_OUTPUTS] <= SO_OUTPUTS &&
		       len >= VIRGL_OBJ_SHADER_HDR_SIZE(p[VIRGL_OBJ_SHADER_SO_NUM_OUTPUTS]);
	case VIRGL_OBJECT_VERTEX_ELEMENTS:
		if ((len - 1) % 4 || (len - 1) / 4 > ATTRIBS)
			return false;
		for (uint32_t i = 0; i < (len - 1) / 4; i++)
			if (p[VIRGL_OBJ_VERTEX_ELEMENTS_V0_VERTEX_BUFFER_INDEX(i)] >= ATTRIBS)
				return false;
		return true;
	case VIRGL_OBJECT_SAMPLER_STATE:
		return len == VIRGL_OBJ_SAMPLER_STATE_SIZE &&
		       ((p[VIRGL_OBJ_SAMPLER_STATE_S0] >> 11) & 0x3) <= MIPFILTER_LAST;
	// made on a resource: vrend refuses them without one
	case VIRGL_OBJECT_SAMPLER_VIEW:
		if (len != VIRGL_OBJ_SAMPLER_VIEW_SIZE)
			return false;
		v = p[VIRGL_OBJ_SAMPLER_VIEW_FORMAT];
		if (!(v & 0xffffff) || (v & 0xffffff) >= VIRGL_FORMAT_MAX || (v >> 24) >= TEXTURE_TYPES)
			return false;
		*res = p[VIRGL_OBJ_SAMPLER_VIEW_RES_HANDLE];
		return *res;
	case VIRGL_OBJECT_SURFACE:
		if (len != VIRGL_OBJ_SURFACE_SIZE || !surface_ok(p))
			return false;
		*res = p[VIRGL_OBJ_SURFACE_RES_HANDLE];
		return *res;
	case VIRGL_OBJECT_MSAA_SURFACE:
		*type = VIRGL_OBJECT_SURFACE; // vrend_create_surface files both kinds as surfaces
		if (len != VIRGL_OBJ_MSAA_SURFACE_SIZE || !surface_ok(p))
			return false;
		*res = p[VIRGL_OBJ_SURFACE_RES_HANDLE];
		return *res;
	case VIRGL_OBJECT_QUERY:
		*res = len == VIRGL_OBJ_QUERY_SIZE ? p[VIRGL_OBJ_QUERY_RES_HANDLE] : 0;
		return *res;
	case VIRGL_OBJECT_STREAMOUT_TARGET:
		*res = len == VIRGL_OBJ_STREAMOUT_SIZE ? p[VIRGL_OBJ_STREAMOUT_RES_HANDLE] : 0;
		return *res;
	default:
		return false;
	}
}

// A shader's pieces, by vrend_create_shader's rules: one long shader in
// transfer per stage; its first piece says the length in all, each next one
// (VIRGL_OBJ_SHADER_OFFSET_CONT) its offset, which must be where the text so
// far ends; a piece that does not fit ends the transfer and the shader.
static void create_shader(struct kw_journal *j, struct sub *s, const uint32_t *p, uint32_t len)
{
	uint32_t h = p[VIRGL_OBJ_CREATE_HANDLE], stage = p[VIRGL_OBJ_SHADER_TYPE];
	uint32_t offlen = p[VIRGL_OBJ_SHADER_OFFSET];
	uint32_t nso = stage == STAGE_COMPUTE ? 0 : p[VIRGL_OBJ_SHADER_SO_NUM_OUTPUTS];
	uint32_t bytes = 4 * (len - VIRGL_OBJ_SHADER_HDR_SIZE(nso)); // its text (create_ok checked len)
	struct long_shader *ls = &s->ls[stage];
	struct obj *o;

	if (!(offlen & VIRGL_OBJ_SHADER_OFFSET_CONT)) {
		uint32_t total = (offlen + 3) / 4 * 4;

		// vrend refuses a new shader while one of its stage is in transfer,
		// and a first piece longer than the length it gives
		if (ls->on || total < bytes)
			return;
		if ((o = obj_find(s, h)))
			obj_drop(s, o);
		if (!(o = obj_add(s, h, VIRGL_OBJECT_SHADER, 0, p, len + 1))) {
			j->failed = true;
			return;
		}
		if (total > bytes)
			*ls = (struct long_shader){ .on = true, .handle = h, .cur = bytes, .total = total, .obj = o };
		return;
	}
	if (ls->on && h != ls->handle) // refused, nothing changes
		return;
	if (!ls->on || (offlen & ~VIRGL_OBJ_SHADER_OFFSET_CONT) != ls->cur || ls->total - ls->cur < bytes) {
		// vrend ends the transfer and destroys the object with that handle
		*ls = (struct long_shader){ 0 };
		if ((o = obj_find(s, h)))
			obj_drop(s, o);
		return;
	}
	// a shader destroyed during its transfer still takes its pieces in vrend
	if (ls->obj && !obj_append(ls->obj, p, len + 1))
		j->failed = true;
	ls->cur += bytes;
	if (ls->cur == ls->total)
		*ls = (struct long_shader){ 0 };
}

static void create_object(struct kw_journal *j, struct sub *s, const uint32_t *p, uint32_t len)
{
	uint32_t type = (p[0] >> 8) & 0xff, h, res;
	struct obj *o;

	if (len < 1 || !(h = p[VIRGL_OBJ_CREATE_HANDLE]) || !create_ok(p, len, &type, &res))
		return;
	if (type == VIRGL_OBJECT_SHADER) {
		create_shader(j, s, p, len);
		return;
	}
	if ((o = obj_find(s, h)))
		obj_drop(s, o);
	if (!obj_add(s, h, type, res, p, len + 1))
		j->failed = true;
}

static void put(struct kw_journal *j, struct sub *s, int k, const uint32_t *p, uint32_t len)
{
	struct slot *sl = &s->slots[k];

	if (!grow(&sl->p, &sl->cap, len + 1)) {
		j->failed = true;
		return;
	}
	memcpy(sl->p, p, (len + 1) * 4);
	sl->ndw = len + 1;
}

// the stage of live shader H in S, or STAGES if there is none
static uint32_t shader_stage(const struct sub *s, uint32_t h)
{
	const struct obj *o = obj_find(s, h);

	return o && o->type == VIRGL_OBJECT_SHADER ? o->pkts[VIRGL_OBJ_SHADER_TYPE] : STAGES;
}

static void sub_cmd(struct kw_journal *j, uint32_t cmd, uint32_t id)
{
	struct sub *s = sub_find(j, id), **pp;

	switch (cmd) {
	case VIRGL_CCMD_CREATE_SUB_CTX: // a new one becomes current, an existing one stays as it is
		if (s)
			return;
		if (!(s = sub_new(id))) {
			j->failed = true;
			return;
		}
		for (pp = &j->subs; *pp; pp = &(*pp)->next)
			;
		*pp = j->cur = s;
		return;
	case VIRGL_CCMD_SET_SUB_CTX:
		if (s)
			j->cur = s;
		return;
	case VIRGL_CCMD_DESTROY_SUB_CTX:
		if (!s || !id)
			return;
		if (j->cur == s)
			j->cur = j->subs;
		for (pp = &j->subs; *pp != s; pp = &(*pp)->next)
			;
		*pp = s->next;
		sub_free(s);
		return;
	}
}

void kw_journal_taint(struct kw_journal *j, const char *why)
{
	if (!j || j->tainted)
		return;
	j->tainted = true;
	snprintf(j->why, sizeof(j->why), "%s", why);
}

const char *kw_journal_tainted(const struct kw_journal *j)
{
	return j && j->tainted ? j->why : NULL;
}

// One packet: CMD with LEN dwords after its header P[0].
static void record(struct kw_journal *j, const uint32_t *p, uint32_t cmd, uint32_t len)
{
	struct sub *s = j->cur;
	uint32_t n, start, stage, type;
	struct obj *o;
	int k;

	switch (cmd) {
	case VIRGL_CCMD_CREATE_OBJECT:
		create_object(j, s, p, len);
		return;
	case VIRGL_CCMD_DESTROY_OBJECT:
		if (len == 1 && (o = obj_find(s, p[VIRGL_OBJ_DESTROY_HANDLE])))
			obj_drop(s, o);
		return;
	case VIRGL_CCMD_BIND_OBJECT:
		type = (p[0] >> 8) & 0xff;
		k = type == VIRGL_OBJECT_BLEND ? S_BLEND :
		    type == VIRGL_OBJECT_RASTERIZER ? S_RASTERIZER :
		    type == VIRGL_OBJECT_DSA ? S_DSA :
		    type == VIRGL_OBJECT_VERTEX_ELEMENTS ? S_VE : -1;
		// vrend ignores a handle that names no live object of the type
		if (len == 1 && k >= 0 && (!p[VIRGL_OBJ_BIND_HANDLE] || live(s, p[VIRGL_OBJ_BIND_HANDLE], type)))
			put(j, s, k, p, len);
		return;
	case VIRGL_CCMD_BIND_SHADER:
		// vrend ignores a stage past compute and a handle that names no
		// live shader of that stage (0 unbinds)
		if (len != VIRGL_BIND_SHADER_SIZE || (stage = p[VIRGL_BIND_SHADER_TYPE]) >= STAGES)
			return;
		if (!p[VIRGL_BIND_SHADER_HANDLE] || shader_stage(s, p[VIRGL_BIND_SHADER_HANDLE]) == stage)
			put(j, s, S_SHADER + stage, p, len);
		return;
	case VIRGL_CCMD_SET_FRAMEBUFFER_STATE:
		if (len >= 2 && p[VIRGL_SET_FRAMEBUFFER_STATE_NR_CBUFS] <= COLOR_BUFS &&
		    len == 2 + p[VIRGL_SET_FRAMEBUFFER_STATE_NR_CBUFS])
			put(j, s, S_FB, p, len);
		return;
	case VIRGL_CCMD_SET_VIEWPORT_STATE:
		if (len < 1 || (len - 1) % 6)
			return;
		n = (len - 1) / 6;
		start = p[VIRGL_SET_VIEWPORT_START_SLOT];
		if (n > VIEWPORTS || start > VIEWPORTS - n)
			return;
		for (uint32_t i = 0; i < n; i++) {
			memcpy(s->vp[start + i], p + VIRGL_SET_VIEWPORT_STATE_SCALE_0(i), 6 * 4);
			s->vp_set |= 1u << (start + i);
		}
		return;
	case VIRGL_CCMD_SET_SCISSOR_STATE:
		if (len < 1 || (len - 1) % 2)
			return;
		n = (len - 1) / 2;
		start = p[VIRGL_SET_SCISSOR_START_SLOT];
		if (n > VIEWPORTS || start >= VIEWPORTS || start + n > VIEWPORTS)
			return;
		for (uint32_t i = 0; i < n; i++) {
			s->sc[start + i][0] = p[VIRGL_SET_SCISSOR_MINX_MINY(i)];
			s->sc[start + i][1] = p[VIRGL_SET_SCISSOR_MAXX_MAXY(i)];
			s->sc_set |= 1u << (start + i);
		}
		return;
	case VIRGL_CCMD_SET_SAMPLER_VIEWS:
		if (len < 2)
			return;
		n = len - 2;
		stage = p[VIRGL_SET_SAMPLER_VIEWS_SHADER_TYPE];
		start = p[VIRGL_SET_SAMPLER_VIEWS_START_SLOT];
		if (stage >= STAGES || n > VIEWS || start > VIEWS - n)
			return;
		for (uint32_t i = 0; i < n; i++) {
			uint32_t h = p[VIRGL_SET_SAMPLER_VIEWS_V0_HANDLE + i];

			s->views[stage][start + i] = live(s, h, VIRGL_OBJECT_SAMPLER_VIEW) ? h : 0;
		}
		// vrend_set_num_sampler_views: the views above the last slot go
		for (uint32_t i = start + n; i < s->nviews[stage]; i++)
			s->views[stage][i] = 0;
		s->nviews[stage] = start + n;
		return;
	case VIRGL_CCMD_BIND_SAMPLER_STATES:
		if (len < 2)
			return;
		n = len - 2;
		stage = p[VIRGL_BIND_SAMPLER_STATES_SHADER_TYPE];
		start = p[VIRGL_BIND_SAMPLER_STATES_START_SLOT];
		if (stage >= STAGES || n > SAMPLERS || start > SAMPLERS - n)
			return;
		for (uint32_t i = 0; i < n; i++) {
			uint32_t h = p[VIRGL_BIND_SAMPLER_STATES_S0_HANDLE + i];

			s->samplers[stage][start + i] = live(s, h, VIRGL_OBJECT_SAMPLER_STATE) ? h : 0;
		}
		if (n && start + n > s->nsamplers[stage])
			s->nsamplers[stage] = start + n;
		return;
	case VIRGL_CCMD_SET_VERTEX_BUFFERS:
		if (len % 3 == 0 && len / 3 <= ATTRIBS)
			put(j, s, S_VBS, p, len);
		return;
	case VIRGL_CCMD_SET_INDEX_BUFFER:
		if (len == 1 || len == 3)
			put(j, s, S_IB, p, len);
		return;
	case VIRGL_CCMD_SET_CONSTANT_BUFFER: // vrend ignores the index: one buffer per stage
		if (len >= 2 && p[VIRGL_SET_CONSTANT_BUFFER_SHADER_TYPE] < STAGES)
			put(j, s, S_CONSTS + p[VIRGL_SET_CONSTANT_BUFFER_SHADER_TYPE], p, len);
		return;
	case VIRGL_CCMD_SET_UNIFORM_BUFFER:
		stage = len == VIRGL_SET_UNIFORM_BUFFER_SIZE ? p[VIRGL_SET_UNIFORM_BUFFER_SHADER_TYPE] : STAGES;
		if (stage < STAGES && p[VIRGL_SET_UNIFORM_BUFFER_INDEX] < UBOS)
			put(j, s, S_UBO + stage * UBOS + p[VIRGL_SET_UNIFORM_BUFFER_INDEX], p, len);
		return;
	case VIRGL_CCMD_SET_STENCIL_REF:
		if (len == VIRGL_SET_STENCIL_REF_SIZE)
			put(j, s, S_STENCIL_REF, p, len);
		return;
	case VIRGL_CCMD_SET_BLEND_COLOR:
		if (len == VIRGL_SET_BLEND_COLOR_SIZE)
			put(j, s, S_BLEND_COLOR, p, len);
		return;
	case VIRGL_CCMD_SET_CLIP_STATE:
		if (len == VIRGL_SET_CLIP_STATE_SIZE)
			put(j, s, S_CLIP, p, len);
		return;
	case VIRGL_CCMD_SET_SAMPLE_MASK:
		if (len == VIRGL_SET_SAMPLE_MASK_SIZE)
			put(j, s, S_SAMPLE_MASK, p, len);
		return;
	case VIRGL_CCMD_SET_MIN_SAMPLES:
		if (len == VIRGL_SET_MIN_SAMPLES_SIZE)
			put(j, s, S_MIN_SAMPLES, p, len);
		return;
	case VIRGL_CCMD_SET_POLYGON_STIPPLE:
		if (len == VIRGL_POLYGON_STIPPLE_SIZE)
			put(j, s, S_STIPPLE, p, len);
		return;
	case VIRGL_CCMD_SET_STREAMOUT_TARGETS:
		if (len < 1 || len - 1 > SO_TARGETS)
			return;
		put(j, s, S_STREAMOUT, p, len);
		s->xfb = false;
		for (uint32_t i = 0; i < len - 1; i++)
			s->xfb |= p[VIRGL_SET_STREAMOUT_TARGETS_H0 + i] != 0;
		return;
	case VIRGL_CCMD_SET_RENDER_CONDITION:
		if (len == VIRGL_RENDER_CONDITION_SIZE)
			put(j, s, S_RENDER_COND, p, len);
		return;
	case VIRGL_CCMD_SET_TWEAKS: // ids past the known ones change nothing
		if (len >= VIRGL_SET_TWEAKS_SIZE && p[VIRGL_SET_TWEAKS_ID] < virgl_tweak_undefined)
			put(j, s, S_TWEAK + p[VIRGL_SET_TWEAKS_ID], p, len);
		return;
	case VIRGL_CCMD_BEGIN_QUERY:
	case VIRGL_CCMD_END_QUERY: {
		bool begin = cmd == VIRGL_CCMD_BEGIN_QUERY;

		// vrend refuses a handle that names no live query
		o = len == 1 ? obj_find(s, p[VIRGL_QUERY_BEGIN_HANDLE]) : NULL;
		if (o && o->type == VIRGL_OBJECT_QUERY && o->active != begin) {
			o->active = begin;
			if (begin)
				s->nactive++;
			else
				s->nactive--;
			set_unasked(s, o, !begin);
		}
		return;
	}
	case VIRGL_CCMD_GET_QUERY_RESULT:
	case VIRGL_CCMD_GET_QUERY_RESULT_QBO:
		// vrend writes the result now, or once the GL has it
		o = len == (cmd == VIRGL_CCMD_GET_QUERY_RESULT ? VIRGL_QUERY_RESULT_SIZE : VIRGL_QUERY_RESULT_QBO_SIZE)
			    ? obj_find(s, p[VIRGL_QUERY_RESULT_HANDLE]) : NULL;
		if (o && o->type == VIRGL_OBJECT_QUERY)
			set_unasked(s, o, false);
		return;
	case VIRGL_CCMD_CREATE_SUB_CTX:
	case VIRGL_CCMD_SET_SUB_CTX:
	case VIRGL_CCMD_DESTROY_SUB_CTX:
		if (len == 1)
			sub_cmd(j, cmd, p[1]);
		return;
	// state that is not kept, so a replay would lose it
	case VIRGL_CCMD_SET_TESS_STATE:
		kw_journal_taint(j, "SET_TESS_STATE, which the journal does not keep");
		return;
	case VIRGL_CCMD_SET_SHADER_BUFFERS:
		kw_journal_taint(j, "SET_SHADER_BUFFERS, which the journal does not keep");
		return;
	case VIRGL_CCMD_SET_SHADER_IMAGES:
		kw_journal_taint(j, "SET_SHADER_IMAGES, which the journal does not keep");
		return;
	case VIRGL_CCMD_SET_ATOMIC_BUFFERS:
		kw_journal_taint(j, "SET_ATOMIC_BUFFERS, which the journal does not keep");
		return;
	case VIRGL_CCMD_SET_FRAMEBUFFER_STATE_NO_ATTACH:
		kw_journal_taint(j, "SET_FRAMEBUFFER_STATE_NO_ATTACH, which the journal does not keep");
		return;
	}
	// the rest leave nothing to keep: draws, clears, blits, copies, transfers,
	// inline writes, query results, barriers, markers (gl.md, Snapshots with
	// live GL state, for the state commands not kept)
}

void kw_journal_submit(struct kw_journal *j, const uint32_t *buf, uint32_t ndw)
{
	uint32_t off = 0;

	if (!j || !buf)
		return;
	while (off < ndw) {
		const uint32_t *p = buf + off;
		uint32_t len = p[0] >> 16, cmd = p[0] & 0xff;

		// as vrend_decode_ctx_submit_cmd: it stops at both
		if (cmd >= VIRGL_MAX_COMMANDS || len >= ndw - off)
			return;
		off += len + 1;
		record(j, p, cmd, len);
	}
}

int kw_journal_busy(const struct kw_journal *j)
{
	int busy = 0;

	if (!j)
		return 0;
	for (const struct sub *s = j->subs; s; s = s->next) {
		if (s->nactive)
			busy |= KW_JOURNAL_BUSY_QUERY;
		if (s->nunasked)
			busy |= KW_JOURNAL_BUSY_RESULT;
		if (s->xfb)
			busy |= KW_JOURNAL_BUSY_XFB;
	}
	return busy;
}

struct replay {
	bool (*res_alive)(uint32_t handle);
	int (*emit)(void *arg, const uint32_t *pkt, uint32_t ndw);
	void *arg;
};

static int out(const struct replay *r, const uint32_t *p, uint32_t ndw)
{
	int ret = r->emit(r->arg, p, ndw);

	return ret < 0 ? ret : 0;
}

static bool res_ok(const struct replay *r, uint32_t res)
{
	return !r->res_alive || r->res_alive(res);
}

// H if it names a live object of TYPE in S whose resource (if any) lives, else 0
static uint32_t live_obj(const struct replay *r, const struct sub *s, uint32_t h, uint32_t type)
{
	const struct obj *o = h ? obj_find(s, h) : NULL;

	return o && o->type == type && (!o->res || res_ok(r, o->res)) ? h : 0;
}

static uint32_t live_res(const struct replay *r, uint32_t h)
{
	return h && res_ok(r, h) ? h : 0;
}

// A kept packet, its handle fields checked; B has BUILT_DW dwords.
static int replay_slot(const struct replay *r, const struct sub *s, int k, uint32_t *b)
{
	const struct slot *sl = &s->slots[k];
	uint32_t ndw = sl->ndw, n;

	if (!ndw)
		return 0;
	if (k < S_SHADER || (k >= S_CONSTS && k < S_UBO) || (k >= S_STENCIL_REF && k < S_STREAMOUT))
		return out(r, sl->p, ndw); // no handles
	memcpy(b, sl->p, ndw * 4); // the patched kinds are at most BUILT_DW (record checks them)
	if (k < S_BLEND) {
		b[VIRGL_BIND_SHADER_HANDLE] = live_obj(r, s, b[VIRGL_BIND_SHADER_HANDLE], VIRGL_OBJECT_SHADER);
	} else if (k < S_FB) {
		b[VIRGL_OBJ_BIND_HANDLE] = live_obj(r, s, b[VIRGL_OBJ_BIND_HANDLE], (b[0] >> 8) & 0xff);
	} else if (k == S_FB) {
		bool any = false;

		n = b[VIRGL_SET_FRAMEBUFFER_STATE_NR_CBUFS];
		b[VIRGL_SET_FRAMEBUFFER_STATE_NR_ZSURF_HANDLE] =
			live_obj(r, s, b[VIRGL_SET_FRAMEBUFFER_STATE_NR_ZSURF_HANDLE], VIRGL_OBJECT_SURFACE);
		for (uint32_t i = 0; i < n; i++) {
			uint32_t *h = &b[VIRGL_SET_FRAMEBUFFER_STATE_CBUF_HANDLE(i)];

			*h = live_obj(r, s, *h, VIRGL_OBJECT_SURFACE);
			any |= *h != 0;
		}
		// colour buffers that are all 0 are an error to vrend: none instead
		if (n && !any) {
			b[0] = VIRGL_CMD0(VIRGL_CCMD_SET_FRAMEBUFFER_STATE, 0, VIRGL_SET_FRAMEBUFFER_STATE_SIZE(0));
			b[VIRGL_SET_FRAMEBUFFER_STATE_NR_CBUFS] = 0;
			ndw = 1 + VIRGL_SET_FRAMEBUFFER_STATE_SIZE(0);
		}
	} else if (k == S_VBS) {
		for (uint32_t i = 0; i < (ndw - 1) / 3; i++)
			b[VIRGL_SET_VERTEX_BUFFER_HANDLE(i)] = live_res(r, b[VIRGL_SET_VERTEX_BUFFER_HANDLE(i)]);
	} else if (k == S_IB) {
		b[VIRGL_SET_INDEX_BUFFER_HANDLE] = live_res(r, b[VIRGL_SET_INDEX_BUFFER_HANDLE]);
	} else if (k < S_STENCIL_REF) {
		b[VIRGL_SET_UNIFORM_BUFFER_RES_HANDLE] = live_res(r, b[VIRGL_SET_UNIFORM_BUFFER_RES_HANDLE]);
	} else if (k == S_STREAMOUT) {
		for (uint32_t i = 0; i < ndw - 2; i++)
			b[VIRGL_SET_STREAMOUT_TARGETS_H0 + i] = live_obj(r, s, b[VIRGL_SET_STREAMOUT_TARGETS_H0 + i],
									 VIRGL_OBJECT_STREAMOUT_TARGET);
	} else { // S_RENDER_COND
		b[VIRGL_RENDER_CONDITION_HANDLE] = live_obj(r, s, b[VIRGL_RENDER_CONDITION_HANDLE], VIRGL_OBJECT_QUERY);
	}
	return out(r, b, ndw);
}

// A range kept per slot, sent from slot 0 with dead handles as 0.
static int replay_range(const struct replay *r, const struct sub *s, uint32_t cmd, uint32_t stage,
			const uint32_t *h, uint32_t n, uint32_t type, uint32_t *b)
{
	if (!n)
		return 0;
	b[0] = VIRGL_CMD0(cmd, 0, 2 + n);
	b[1] = stage;
	b[2] = 0;
	for (uint32_t i = 0; i < n; i++)
		b[3 + i] = live_obj(r, s, h[i], type);
	return out(r, b, 3 + n);
}

static int replay_sub(const struct replay *r, const struct sub *s)
{
	uint32_t b[BUILT_DW];
	int ret, k;

	for (const struct obj *o = s->first; o; o = o->next) {
		if (o->res && !res_ok(r, o->res))
			continue;
		for (uint32_t off = 0; off < o->ndw; off += 1 + (o->pkts[off] >> 16))
			if ((ret = out(r, o->pkts + off, 1 + (o->pkts[off] >> 16))))
				return ret;
	}
	for (k = 0; k < S_VBS; k++)
		if ((ret = replay_slot(r, s, k, b)))
			return ret;
	for (uint32_t i = 0; i < VIEWPORTS; i++) {
		if (s->vp_set & (1u << i)) {
			b[0] = VIRGL_CMD0(VIRGL_CCMD_SET_VIEWPORT_STATE, 0, VIRGL_SET_VIEWPORT_STATE_SIZE(1));
			b[VIRGL_SET_VIEWPORT_START_SLOT] = i;
			memcpy(b + VIRGL_SET_VIEWPORT_STATE_SCALE_0(0), s->vp[i], 6 * 4);
			if ((ret = out(r, b, 1 + VIRGL_SET_VIEWPORT_STATE_SIZE(1))))
				return ret;
		}
	}
	for (uint32_t i = 0; i < VIEWPORTS; i++) {
		if (s->sc_set & (1u << i)) {
			b[0] = VIRGL_CMD0(VIRGL_CCMD_SET_SCISSOR_STATE, 0, VIRGL_SET_SCISSOR_STATE_SIZE(1));
			b[VIRGL_SET_SCISSOR_START_SLOT] = i;
			b[VIRGL_SET_SCISSOR_MINX_MINY(0)] = s->sc[i][0];
			b[VIRGL_SET_SCISSOR_MAXX_MAXY(0)] = s->sc[i][1];
			if ((ret = out(r, b, 1 + VIRGL_SET_SCISSOR_STATE_SIZE(1))))
				return ret;
		}
	}
	for (uint32_t i = 0; i < STAGES; i++)
		if ((ret = replay_range(r, s, VIRGL_CCMD_SET_SAMPLER_VIEWS, i, s->views[i], s->nviews[i],
					VIRGL_OBJECT_SAMPLER_VIEW, b)))
			return ret;
	for (uint32_t i = 0; i < STAGES; i++)
		if ((ret = replay_range(r, s, VIRGL_CCMD_BIND_SAMPLER_STATES, i, s->samplers[i], s->nsamplers[i],
					VIRGL_OBJECT_SAMPLER_STATE, b)))
			return ret;
	for (k = S_VBS; k < NSLOTS; k++)
		if ((ret = replay_slot(r, s, k, b)))
			return ret;
	return 0;
}

int kw_journal_replay(const struct kw_journal *j, bool (*res_alive)(uint32_t handle),
		      int (*emit)(void *arg, const uint32_t *pkt, uint32_t ndw), void *arg)
{
	const struct replay r = { res_alive, emit, arg };
	uint32_t on = 0, b[2];
	int ret;

	if (!j || !emit)
		return -EINVAL;
	if (j->failed)
		return -ENOMEM;
	// a new context starts on sub context 0, which always exists
	for (const struct sub *s = j->subs; s; s = s->next) {
		if (s->id) {
			b[0] = VIRGL_CMD0(VIRGL_CCMD_CREATE_SUB_CTX, 0, 1);
			b[1] = s->id;
			if ((ret = out(&r, b, 2)))
				return ret;
		}
		if (s->id != on) {
			b[0] = VIRGL_CMD0(VIRGL_CCMD_SET_SUB_CTX, 0, 1);
			b[1] = on = s->id;
			if ((ret = out(&r, b, 2)))
				return ret;
		}
		if ((ret = replay_sub(&r, s)))
			return ret;
	}
	if (j->cur->id != on) {
		b[0] = VIRGL_CMD0(VIRGL_CCMD_SET_SUB_CTX, 0, 1);
		b[1] = j->cur->id;
		return out(&r, b, 2);
	}
	return 0;
}
