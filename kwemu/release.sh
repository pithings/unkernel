#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the kwemu libraries a kernel links into one directory, and publishes
# that directory as a GitHub release of their own (tag kwemu-v<version>).
# The workflow .github/workflows/kwemu-release.yml runs it by hand; so can a
# developer. It needs Zig only (tools/env.sh, need_zig), and runs no tests.
#
#   kwemu/release.sh --build [OUT]      build and pack into OUT (default
#                                       $build/kwemu-release, made anew)
#   kwemu/release.sh --reproduce [OUT]  build again with empty Zig caches and
#                                       fail if a file is not OUT's
#   kwemu/release.sh --publish [OUT]    publish a packed OUT with gh
#
# OUT gets:
#   libkwemu.a            the wasm64 static library for the UP kernel, with
#                         the JIT tier and the x86 front end
#   libkwemu-smp.a        the same with atomics, for the SMP kernel
#   libkwemu-nox86.a      both without the x86 front end, for a kernel
#   libkwemu-smp-nox86.a  without CONFIG_WASM_X86
#   kw_emu.h              their contract with the kernel
#   kwemu.json            {"version", "commit", "abi", "zig", "files":
#                         [{"file", "size", "sha256", "flags"}]}: what a
#                         consumer pins. abi is kw_emu.h's KW_ABI_VERSION,
#                         zig the compiler's version, flags a library's
#                         `zig build` options
#
# The libraries are those kernel/build.sh (kwemu_obj) builds, except that
# their archives are written again: Zig names the members by their paths in
# its caches, which differ per checkout, and here they have their file names.
#
# The version is $KWEMU_VERSION, else <package.json's version>-<YYMMDD>-
# <commit> of HEAD (the commit's UTC date and short hash), the scheme of the
# kernel's releases. --publish reads version and commit from OUT/kwemu.json,
# checks every file against it, and makes the release kwemu-v<version> at that
# commit: not marked latest (the latest release is the kernel's, which the SDK
# and the page download from), and refused when the tag has a release.
# $GH_REPO or the checkout's origin names the repository.
set -euo pipefail

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, build, zig, need_zig
umask 022

die() { echo "kwemu/release.sh: $*" >&2; exit 1; }
need() { local t; for t; do command -v "$t" >/dev/null || die "$t not found"; done; }
usage() { echo "usage: kwemu/release.sh --build | --reproduce | --publish [OUT]" >&2; exit 2; }

mode="${1:-}"
case "$mode" in --build | --reproduce | --publish) ;; *) usage ;; esac
[ $# -le 2 ] || usage
out="$(realpath -m "${2:-$build/kwemu-release}")"

# Each library and its options, next to the ones all have. cpu=baseline is
# for the native programs `zig build` makes too; the libraries are wasm64.
libs=(libkwemu.a libkwemu-smp.a libkwemu-nox86.a libkwemu-smp-nox86.a)
lib_flags() {
	echo -Dkwemu-jit=true
	echo -Dcpu=baseline
	case "$1" in *-smp*) echo -Dkwemu-atomics=true ;; esac
	case "$1" in *-nox86*) echo -Dkwemu-x86=false ;; esac
}

# build_libs DIR: the libraries and the header into DIR.
build_libs() {
	local dir="$1" lib stage="$1/.stage" flags members
	for lib in "${libs[@]}"; do
		mapfile -t flags < <(lib_flags "$lib")
		echo "$lib: zig build ${flags[*]}" >&2
		rm -rf "$stage"
		mkdir -p "$stage/o"
		(cd "$root/kwemu" && "$zig" build "${flags[@]}" --prefix "$stage/prefix" >&2)
		(cd "$stage/o" && "$zig" ar x "$stage/prefix/lib/libkwemu.a")
		mapfile -t members < <("$zig" ar t "$stage/prefix/lib/libkwemu.a" | sed 's|.*/||')
		[ "${#members[@]}" -gt 0 ] && [ "$(printf '%s\n' "${members[@]}" | sort)" = "$(ls -A "$stage/o" | sort)" ] ||
			die "$lib: cannot unpack its archive's members (${members[*]})"
		(cd "$stage/o" && "$zig" ar rcsD "$dir/$lib" "${members[@]}")
		chmod 644 "$dir/$lib"
	done
	rm -rf "$stage"
	install -m 644 "$root/kwemu/include/kw_emu.h" "$dir/kw_emu.h"
}

# check_packed: OUT has the files kwemu.json describes; sets files to their names.
check_packed() {
	local f size sum
	[ -f "$out/kwemu.json" ] || die "$out/kwemu.json is missing: build first (kwemu/release.sh --build $out)"
	files=()
	while IFS=$'\t' read -r f size sum; do
		[ -f "$out/$f" ] || die "$out/$f is missing (kwemu.json names it)"
		[ "$(stat -c %s "$out/$f")" = "$size" ] && [ "$(sha256sum "$out/$f" | cut -d' ' -f1)" = "$sum" ] ||
			die "$out/$f is not the file kwemu.json describes"
		files+=("$f")
	done < <(jq -r '.files[] | [.file, .size, .sha256] | @tsv' "$out/kwemu.json")
	[ "${#files[@]}" -gt 0 ] || die "$out/kwemu.json names no file"
}

case "$mode" in
--build)
	need jq sha256sum git
	need_zig
	commit="$(git -C "$root" rev-parse HEAD)"
	if [ -z "${KWEMU_VERSION:-}" ]; then
		KWEMU_VERSION="$(jq -er .version "$root/package.json")-$(TZ=UTC git -C "$root" show -s --date=format-local:%y%m%d --format=%cd "$commit")-${commit::7}"
	fi
	abi="$(sed -nE 's/^#define KW_ABI_VERSION ([0-9]+)$/\1/p' "$root/kwemu/include/kw_emu.h")"
	[ -n "$abi" ] || die "no KW_ABI_VERSION in kwemu/include/kw_emu.h"
	[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || echo "kwemu/release.sh: warning: the tree has uncommitted changes; kwemu.json names $commit" >&2
	rm -rf "$out"
	mkdir -p "$out"
	build_libs "$out"
	for f in "${libs[@]}" kw_emu.h; do
		flags=()
		case "$f" in *.a) mapfile -t flags < <(lib_flags "$f") ;; esac
		jq -n --arg file "$f" --argjson size "$(stat -c %s "$out/$f")" --arg sha256 "$(sha256sum "$out/$f" | cut -d' ' -f1)" \
			'{file: $file, size: $size, sha256: $sha256} + if $ARGS.positional == [] then {} else {flags: $ARGS.positional} end' --args -- "${flags[@]}"
	done | jq -s --arg version "$KWEMU_VERSION" --arg commit "$commit" --argjson abi "$abi" --arg zig "$("$zig" version)" \
		'{version: $version, commit: $commit, abi: $abi, zig: $zig, files: .}' > "$out/kwemu.json"
	echo "kwemu $KWEMU_VERSION ($commit), ABI $abi, in $out:"
	jq -r '.files[] | "  \(.file)\t\(.size)\t\(.sha256)"' "$out/kwemu.json"
	;;

--reproduce)
	need jq sha256sum
	need_zig
	check_packed
	mkdir -p "$build"
	again="$(mktemp -d "$build/kwemu-again.XXXXXX")"
	trap 'rm -rf "$again"' EXIT
	mkdir "$again/out"
	export ZIG_LOCAL_CACHE_DIR="$again/cache" ZIG_GLOBAL_CACHE_DIR="$again/global-cache"
	build_libs "$again/out"
	for f in "${files[@]}"; do
		cmp "$out/$f" "$again/out/$f" || die "$f of a second build differs from $out's: the build is not reproducible"
	done
	echo "ok: a second build made the same files"
	;;

--publish)
	need gh jq sha256sum
	check_packed
	version="$(jq -er .version "$out/kwemu.json")" commit="$(jq -er .commit "$out/kwemu.json")" abi="$(jq -er .abi "$out/kwemu.json")"
	tag="kwemu-v$version"
	! gh release view "$tag" >/dev/null 2>&1 || die "release $tag exists"
	gh release create "$tag" "${files[@]/#/$out/}" "$out/kwemu.json" --target "$commit" --latest=false --title "$tag" \
		--notes "The kwemu libraries (ABI $abi), built from $commit. \`kwemu.json\` lists each file's size, sha256 and build options."
	;;
esac
