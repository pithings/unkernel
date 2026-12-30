# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Sourced by the distros/ build scripts (bash). Sources tools/env.sh (root,
# vendor, build, zig, cc_guest, fetch_verified, need_zig, ...) and sets:
#   distros     this directory's parent (distros/)
#   dl          vendor/downloads
#   base_bundle the distroless bundle the base build ends in (kernel/build.sh
#               base): $KW_BASE_OUT/unkernel.wasm if set, else
#               $build/bundle/unkernel.wasm
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/tools/env.sh"
distros="$root/distros"
dl="$vendor/downloads"
if [ -n "${KW_BASE_OUT:-}" ]; then
	base_bundle="$(realpath -m "$KW_BASE_OUT")/unkernel.wasm"
else
	base_bundle="$build/bundle/unkernel.wasm"
fi
