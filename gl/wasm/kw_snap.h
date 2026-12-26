// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Between kw_virgl.c and kw_snap.c, not exported: the hooks through which
// the virtio-gpu entry (kw_vgpu_command, kw_vgpu_capset) keeps the tables of
// a snapshot session (kw_vgpu_set_profile), what a save and a restore read of
// them, and what they use of kw_virgl.c. Context ids here are the guest's
// (virtio-gpu's), resource ids the guest's too. With the profile none, the
// default, every hook returns at once: no journal, no table.

#ifndef KW_SNAP_H
#define KW_SNAP_H

#include <stdbool.h>
#include <stdint.h>

struct kw_journal;
struct virgl_renderer_resource_create_args;

// the renderer's id of the guest's context N is N + KW_VGPU_CTX_BASE (vtest
// numbers its own from 1)
#define KW_VGPU_CTX_BASE 0x40000000u

// kw_virgl.c: capset ID as the guest gets it without a profile (its size, 0
// for none, or a negative errno); what kw_vgpu_covers compares with.
int kw_vgpu_real_capset(uint32_t id, uint8_t *out, uint32_t cap, uint32_t *max_version);

// kw_virgl.c, for a save and a restore (kw_snap.c): whether the renderer is
// up; how many vtest clients are open; whether the WebGL context is lost.
bool kw_vgpu_ready(void);
int kw_virgl_clients(void);
bool kw_vgpu_gl_lost(void);
// Before the host's own work on the renderer: the WebGL context current,
// finished queries written (as before every command, and those the guest
// waits for: vrend patch 23), GL errors pending cleared and logged, and the
// GL context given up by whichever guest context had it (vrend's blitter
// entry). Whether a query result the guest waits for is still to come (WebGL
// gives them only between tasks), and then the renderer's id of the first
// such query's context and its handle in *WAIT_CTX, *WAIT_HANDLE (either
// may be NULL).
bool kw_vgpu_host_begin(uint32_t *wait_ctx, uint32_t *wait_handle);
// Clear the GL errors pending after the host's own calls, logging them (WHAT
// and A name the work): how many there were.
int kw_vgpu_host_errors(const char *what, uint32_t a);
// SUBMIT_3D's command buffer (NDW dwords at WORDS, any alignment) in the
// guest's context CTX: the context's journal walks it, the renderer runs it,
// the taint rule follows. 0, the renderer's error (> 0), or -ENOMEM.
int kw_vgpu_submit(uint32_t ctx, const void *words, uint32_t ndw);

// The hooks. kw_snap_capset applies the profile to a capset the guest gets
// (SIZE bytes: struct virgl_caps_v1 or v2). The others follow the renderer,
// after its call: a create only when it succeeded; the rest, which cannot
// fail, do as vrend does with an id it does not have: nothing.
void kw_snap_capset(uint8_t *caps, uint32_t size);
void kw_snap_ctx_created(uint32_t ctx);
void kw_snap_ctx_destroyed(uint32_t ctx);
void kw_snap_res_created(const struct virgl_renderer_resource_create_args *args);
void kw_snap_res_unref(uint32_t res);
void kw_snap_attached(uint32_t ctx, uint32_t res);
void kw_snap_detached(uint32_t ctx, uint32_t res);
// The context's journal, to walk a SUBMIT_3D buffer before the renderer runs
// it; NULL when the profile is none (or there is no such context).
struct kw_journal *kw_snap_journal(uint32_t ctx);
// After a SUBMIT_3D the renderer answered RET: the taint rule (kw_snap.c).
void kw_snap_submitted(uint32_t ctx, int ret);

// For a save: NULL, or why no snapshot can be trusted (a table lost a record
// to a failed allocation).
const char *kw_snap_lost(void);
// NULL, or why the context's state cannot be saved: its journal is tainted
// (a refused command buffer, a context error, state the journal does not
// keep) or the renderer has it in error now. Permanent until it is destroyed.
const char *kw_snap_tainted(uint32_t ctx);
// Whether resource RES exists and is attached to CTX (what the context's
// command streams can name), for kw_journal_replay's RES_ALIVE.
bool kw_snap_res_alive(uint32_t ctx, uint32_t res);

#endif
