// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kw_snap.c on the host (gl/wasm/test/snap-test.c): the one GL call it
// makes, which the test answers.
#define GL_RENDERER 0x1F01
const unsigned char *glGetString(unsigned name);
