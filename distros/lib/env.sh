# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Sourced by the distros/ build scripts (bash). Sources tools/env.sh (root,
# vendor, build, zig, cc_guest, fetch_verified, need_zig, ...) and sets:
#   distros     this directory's parent (distros/)
#   dl          vendor/downloads
#   base_bundle the base bundle (unkernel.wasm) the images boot on at build
#               time: $KW_KERNEL if set, else $KW_BASE_OUT/unkernel.wasm if
#               that is set, else $build/bundle/unkernel.wasm if it exists
#               (kernel/build.sh base), else that of a base release:
#               $KW_BASE_TAG's, default the newest base-v* one
#   sdk         the SDK that boots it, a module for Node: $KW_SDK if set, else
#               this checkout's js/node.ts
# A release's bundle is there, and base_bundle set, only after need_base. It
# provides:
#   need_base LACK...
#               makes base_bundle usable (fetches the release's, checked
#               against its base.json)
#               and sets have_base=1. Without a bundle in KW_BASE_OUT, or
#               without node, it sets have_base= and warns that the image has
#               LACK, which is an error with KW_RELEASE=1; a KW_KERNEL or
#               KW_SDK that is not there always is
#   vm_run IMAGE ARG...
#               tools/vm-run.ts on base_bundle with sdk
#   need_graphics
#               the graphics layer's guest tree (graphics/guest/build.sh:
#               root/, files at their guest paths, and kwbox/): sets
#               graphics_tree, its directory, and graphics_source, the release
#               tag or the path it came from. $KW_GRAPHICS picks it: a staged
#               tree, a graphics-guest.tar.gz, a release's tag (graphics-v*),
#               or "latest", the newest graphics-v* release; else
#               $build/graphics-guest if it exists (kernel/build.sh distro
#               stages it), else the newest release. A release's archive is
#               checked against its graphics.json. lib/stage.sh
#               install_graphics puts a distro's part of it into an image
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/tools/env.sh"
distros="$root/distros"
dl="$vendor/downloads"
base_release=
have_base=
if [ -n "${KW_KERNEL:-}" ]; then
	base_bundle="$(realpath -m "$KW_KERNEL")"
elif [ -n "${KW_BASE_OUT:-}" ]; then
	base_bundle="$(realpath -m "$KW_BASE_OUT")/unkernel.wasm"
elif [ -f "$build/bundle/unkernel.wasm" ]; then
	base_bundle="$build/bundle/unkernel.wasm"
else
	base_release=1
	base_bundle=
fi
if [ -n "${KW_SDK:-}" ]; then
	sdk="$(realpath -m "$KW_SDK")"
else
	sdk="$root/js/node.ts"
fi

need_base() {
	local why=
	if [ -n "$base_release" ]; then
		use_release base "${KW_BASE_TAG:-}" && release_file unkernel.wasm ||
			{ echo "distros: no base release to boot the images on (kernel/build.sh base builds a bundle)" >&2; exit 1; }
		base_bundle="$dl/$release_tag/unkernel.wasm"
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

vm_run() { KW_SDK="$sdk" node "$distros/tools/vm-run.ts" "$base_bundle" "$@"; }

need_graphics() {
	local archive dir sum pick="${KW_GRAPHICS:-}"
	[ -n "$pick" ] || [ ! -d "$build/graphics-guest" ] || pick="$build/graphics-guest"
	case "$pick" in
	"" | latest | graphics-v*)
		[[ $pick = graphics-v* ]] || pick=
		use_release graphics "$pick" && release_file graphics-guest.tar.gz ||
			{ echo "distros: no graphics release to take the guest tree of (KW_GRAPHICS names a local one)" >&2; exit 1; }
		graphics_source="$release_tag"
		archive="$dl/$release_tag/graphics-guest.tar.gz" sum="$(release_sum graphics-guest.tar.gz)"
		dir="$build/release/$release_tag"
		;;
	*)
		graphics_source="$(realpath -m "$pick")"
		if [ -d "$graphics_source" ]; then
			archive='' dir="$graphics_source"
		elif [ -f "$graphics_source" ]; then
			archive="$graphics_source" dir="$build/release/graphics-local"
			sum="$(sha256sum < "$archive" | cut -d' ' -f1)"
		else
			echo "distros: KW_GRAPHICS: no $graphics_source" >&2
			exit 1
		fi
		;;
	esac
	if [ -n "$archive" ] && [ "$(cat "$dir/sha256" 2>/dev/null)" != "$sum" ]; then
		rm -rf "$dir"
		mkdir -p "$dir"
		python3 -I "$distros/tools/graphics-release.py" unpack "$archive" "$dir" || exit 1
		echo "$sum" > "$dir/sha256"
	fi
	[ -d "$dir/root" ] && [ -d "$dir/kwbox" ] ||
		{ echo "distros: $graphics_source is no graphics guest tree (root/ and kwbox/)" >&2; exit 1; }
	graphics_tree="$dir"
	echo "distros: graphics guest tree $graphics_source" >&2
}
