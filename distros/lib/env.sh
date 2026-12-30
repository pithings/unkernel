# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Sourced by the distros/ build scripts (bash). Sources tools/env.sh (root,
# vendor, build, zig, cc_guest, fetch_verified, need_zig, ...) and sets:
#   distros     this directory's parent (distros/)
#   dl          vendor/downloads
#   base_bundle the base bundle (unkernel.wasm) the images boot on at build
#               time: $KW_KERNEL if set, else $KW_BASE_OUT/unkernel.wasm if
#               that is set, else $build/bundle/unkernel.wasm if it exists
#               (kernel/build.sh base), else the pinned release's (base.pin)
#   sdk         the SDK that boots it, a module for Node: $KW_SDK if set, else
#               this checkout's js/node.ts; with the pinned release its own,
#               always (a bundle and an SDK of two releases may not fit)
# The pinned release's files are there only after need_base. It provides:
#   need_base LACK...
#               makes base_bundle and sdk usable (fetches the pinned release)
#               and sets have_base=1. Without a bundle in KW_BASE_OUT, or
#               without node, it sets have_base= and warns that the image has
#               LACK, which is an error with KW_RELEASE=1; a KW_KERNEL or
#               KW_SDK that is not there always is
#   vm_run IMAGE ARG...
#               tools/vm-run.ts on base_bundle with sdk
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/tools/env.sh"
distros="$root/distros"
dl="$vendor/downloads"
. "$distros/base.pin"   # UNKERNEL_*
base_pinned=
have_base=
if [ -n "${KW_KERNEL:-}" ]; then
	base_bundle="$(realpath -m "$KW_KERNEL")"
elif [ -n "${KW_BASE_OUT:-}" ]; then
	base_bundle="$(realpath -m "$KW_BASE_OUT")/unkernel.wasm"
elif [ -f "$build/bundle/unkernel.wasm" ]; then
	base_bundle="$build/bundle/unkernel.wasm"
else
	base_pinned=1
	base_bundle="$dl/unkernel-$UNKERNEL_TAG/unkernel.wasm"
fi
if [ -n "$base_pinned" ]; then
	sdk="$build/release/$UNKERNEL_TAG/package/dist/node.mjs"
elif [ -n "${KW_SDK:-}" ]; then
	sdk="$(realpath -m "$KW_SDK")"
else
	sdk="$root/js/node.ts"
fi

need_base() {
	local why=
	if [ -n "$base_pinned" ]; then
		fetch_base
	elif [ ! -f "$base_bundle" ]; then
		[ -z "${KW_KERNEL:-}" ] || { echo "distros: KW_KERNEL: no $base_bundle" >&2; exit 1; }
		why="no $base_bundle (kernel/build.sh base)"
	fi
	[ -f "$sdk" ] || { echo "distros: no SDK $sdk (KW_SDK=file)" >&2; exit 1; }
	command -v node >/dev/null || why="${why:+$why, }no node"
	if [ -z "$why" ]; then
		have_base=1
		echo "distros: base bundle $base_bundle, SDK $sdk" >&2
		return
	fi
	[ "${KW_RELEASE:-}" != 1 ] || { echo "distros: $why: the image would have $*, which a release (KW_RELEASE=1) must not" >&2; exit 1; }
	echo "distros: WARNING: $why: the image has $*" >&2
}

# fetch_base: the pinned release's bundle and npm package, unpacked for its
# SDK (dist/ imports nothing but Node's own modules).
fetch_base() {
	[ -z "${KW_SDK:-}" ] || { echo "distros: KW_SDK without a bundle: the pinned release $UNKERNEL_TAG comes with its own SDK (set KW_KERNEL too)" >&2; exit 1; }
	local dir="$build/release/$UNKERNEL_TAG" tgz="$dl/unkernel-$UNKERNEL_TAG/unkernel.tgz"
	fetch_verified "$UNKERNEL_URL/unkernel.wasm" "$base_bundle" "$UNKERNEL_WASM_SHA256" || exit 1
	fetch_verified "$UNKERNEL_URL/unkernel.tgz" "$tgz" "$UNKERNEL_TGZ_SHA256" || exit 1
	[ "$(cat "$dir/sha256" 2>/dev/null)" != "$UNKERNEL_TGZ_SHA256" ] || return 0
	rm -rf "$dir"
	mkdir -p "$dir"
	tar -xzf "$tgz" -C "$dir" --no-same-owner || exit 1
	echo "$UNKERNEL_TGZ_SHA256" > "$dir/sha256"
}

vm_run() { KW_SDK="$sdk" node "$distros/tools/vm-run.ts" "$base_bundle" "$@"; }
