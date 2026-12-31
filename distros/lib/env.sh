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
#   need_graphics
#               the graphics layer's guest tree (graphics/guest/build.sh:
#               root/, files at their guest paths, and kwbox/): sets
#               graphics_tree, its directory, and graphics_source, the release
#               tag or the path it came from. $KW_GRAPHICS picks it: a staged
#               tree or a graphics-guest.tar.gz, or "latest", the newest
#               graphics-v* release; else $build/graphics-guest if it exists
#               (kernel/build.sh distro stages it), else the pinned release
#               (graphics.pin). lib/stage.sh install_graphics puts a distro's
#               part of it into an image
#   graphics_latest
#               sets latest_tag, latest_size and latest_sha256: the newest
#               graphics-v* release and its graphics-guest.tar.gz
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/tools/env.sh"
distros="$root/distros"
dl="$vendor/downloads"
. "$distros/base.pin"       # UNKERNEL_*
. "$distros/graphics.pin"   # GRAPHICS_*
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

need_graphics() {
	local archive dir sum pick="${KW_GRAPHICS:-}"
	[ -n "$pick" ] || [ ! -d "$build/graphics-guest" ] || pick="$build/graphics-guest"
	case "$pick" in
	"")
		graphics_source="$GRAPHICS_TAG"
		archive="$dl/$GRAPHICS_TAG/graphics-guest.tar.gz" sum="$GRAPHICS_GUEST_SHA256"
		fetch_verified "$GRAPHICS_URL/graphics-guest.tar.gz" "$archive" "$sum" || exit 1
		dir="$build/release/$GRAPHICS_TAG"
		;;
	latest)
		graphics_latest || exit 1
		graphics_source="$latest_tag"
		archive="$dl/$latest_tag/graphics-guest.tar.gz" sum="$latest_sha256"
		fetch_verified "${GRAPHICS_URL%/*}/$latest_tag/graphics-guest.tar.gz" "$archive" "$sum" || exit 1
		[ "$(stat -c %s "$archive")" = "$latest_size" ] ||
			{ echo "distros: $archive is not the $latest_size bytes graphics.json gives" >&2; exit 1; }
		dir="$build/release/$latest_tag"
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

# These releases are not marked latest (that is the kernel's), so GitHub's
# "latest release" is never one: go through the list.
graphics_latest() {
	local releases="${GRAPHICS_URL%/*}" repo list='' page n index
	repo="${releases#https://github.com/}" repo="${repo%/releases/download}"
	for ((n = 1; ; n++)); do
		page="$(github_api "repos/$repo/releases?per_page=100&page=$n")" ||
			{ echo "distros: cannot list the releases of $repo" >&2; return 1; }
		# An empty page: gh prints it compact, the API with line breaks.
		[[ ! $page =~ ^\[[[:space:]]*\]$ ]] || break
		list+="$page"$'\n'
	done
	latest_tag="$(python3 -I "$distros/tools/graphics-release.py" latest <<< "$list")" || return 1
	index="$(curl -fsSL --retry 3 "$releases/$latest_tag/graphics.json")" ||
		{ echo "distros: no graphics.json in $latest_tag" >&2; return 1; }
	index="$(python3 -I "$distros/tools/graphics-release.py" guest "$latest_tag" <<< "$index")" || return 1
	read -r latest_size latest_sha256 <<< "$index"
}

# github_api PATH: GET it from GitHub's REST API, with gh, else (no gh, or it
# fails: not signed in) curl, with $GH_TOKEN or $GITHUB_TOKEN if set.
github_api() {
	local token="${GH_TOKEN:-${GITHUB_TOKEN:-}}" out
	if command -v gh >/dev/null && out="$(gh api "$1")"; then
		printf '%s\n' "$out"
		return
	fi
	# The header in a file: not in the process list.
	curl -fsSL --retry 3 -H "Accept: application/vnd.github+json" \
		-H @<([ -z "$token" ] || printf 'Authorization: Bearer %s\n' "$token") "https://api.github.com/$1"
}
