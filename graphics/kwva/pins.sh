# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of guest VA-API (graphics/kwva/build.sh), sourced. The libva headers the
# driver builds against, so the build needs none on the host. They are newer
# than Debian trixie's libva2 (2.22.0, VA-API 1.22), which loads the driver:
# its init function keeps that version (graphics/kwva/driver/kwva.c).
LIBVA_VERSION=2.24.1
LIBVA_API_VERSION=1.24.0
LIBVA_URL="https://github.com/intel/libva/archive/refs/tags/$LIBVA_VERSION.tar.gz"
LIBVA_SHA256=0b4a3649ee8d683b9cce2ef094df4fb039d276c0cef7e49337c43d3b297b9f42
