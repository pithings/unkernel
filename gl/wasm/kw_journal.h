// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A journal of one guest GL context: what its virgl command streams
// (SUBMIT_3D) made and set that still holds, per sub context, so that a
// snapshot can make the context again by replaying it through the renderer's
// own decoder. Kept: the sub contexts; the CREATE_OBJECT packets of the live
// objects in creation order (every piece of a long shader); the last value of
// each state slot (bindings, framebuffer, viewports, buffers, constants, ...);
// the queries begun and not ended. Draws, clears, blits, copies, transfers and
// inline writes are not kept: their effects are in the resources' contents.
// Packet bookkeeping only: no GL.

#ifndef KW_JOURNAL_H
#define KW_JOURNAL_H

#include <stdbool.h>
#include <stdint.h>

struct kw_journal; // one per guest context

// NULL when out of memory.
struct kw_journal *kw_journal_new(void);
void kw_journal_free(struct kw_journal *j);

// Walk one SUBMIT_3D buffer (NDW dwords; a packet is 1 + (hdr >> 16) dwords)
// before the decoder runs it. The walk stops where the decoder stops: at a
// command number it does not know and at a packet that runs past the end.
void kw_journal_submit(struct kw_journal *j, const uint32_t *buf, uint32_t ndw);

// A journal that no longer says what the renderer did, and so must not be
// replayed: a state command it does not keep came in (SET_TESS_STATE,
// SET_SHADER_BUFFERS, SET_SHADER_IMAGES, SET_ATOMIC_BUFFERS,
// SET_FRAMEBUFFER_STATE_NO_ATTACH: GLES 3.1 and 3.2 state), or its owner
// marked it (kw_journal_taint: the renderer refused a command buffer, or put
// the context in error). NULL, or the first reason; it stays tainted.
const char *kw_journal_tainted(const struct kw_journal *j);
void kw_journal_taint(struct kw_journal *j, const char *why); // WHY is copied

#define KW_JOURNAL_BUSY_QUERY 1  // a BEGIN_QUERY without its END_QUERY
#define KW_JOURNAL_BUSY_XFB 2    // stream-out targets are set
#define KW_JOURNAL_BUSY_RESULT 4 // an END_QUERY without a GET_QUERY_RESULT since
                                 // (Mesa sends both at once; a full command
                                 // buffer can go out between them)
// 0 or the flags, over every sub context.
int kw_journal_busy(const struct kw_journal *j);

// The replay stream: packets that make the live objects and set the last state
// again, per sub context, ending on the current sub context. RES_ALIVE says
// whether a resource still exists (NULL: all do); objects on a dead resource
// and bindings of dead objects are left out (handle 0).
// Calls EMIT once per packet (PKT is valid only during the call); 0, or EMIT's
// first negative result, or -ENOMEM (nothing emitted) if the journal lost a
// packet to a failed allocation.
int kw_journal_replay(const struct kw_journal *j, bool (*res_alive)(uint32_t handle),
		      int (*emit)(void *arg, const uint32_t *pkt, uint32_t ndw), void *arg);

#endif
