#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the UP and SMP kernels on their own (no base bundle, distro image,
# graphics artifact, npm package or page) with the libraries of the pinned
# kwemu release (kwemu.pin), tests them, and publishes them as a GitHub
# release of their own (tag kernel-v<version>). The workflow
# .github/workflows/kernel-release.yml runs each step by hand; so can a
# developer. --build needs what kernel/build.sh's `kernel` needs but Zig,
# --test Node, python3 and Zig (no npm packages).
#
#   kernel/release.sh --build [OUT]     build both kernels and pack them into
#                                       OUT (default $build/kernel-release,
#                                       made anew)
#   kernel/release.sh --test [OUT]      boot OUT's kernels with the test
#                                       initramfs: kwtest and abitest, arm64
#                                       and x86-64, UP and SMP
#   kernel/release.sh --publish [OUT]   publish a packed OUT with gh
#   kernel/release.sh --check           whether kwemu.pin is the newest kwemu
#                                       release: exit 0; 1 if not, printing
#                                       the lines for that one; 2 if it
#                                       cannot tell. Needs gh
#
# OUT gets:
#   vmlinux-up.wasm    the UP kernel, the 32-bit-memory build every host runs
#                      (kernel/build.sh's vmlinux32.wasm), kwemu linked in
#   vmlinux-smp.wasm   the SMP kernel of the same tree
#   config-up          their .config
#   config-smp
#   kernel.json        {"version", "commit", "abi", "linux", "banner", "clang",
#                      "binaryen", "kwemu": {"tag", "lib_sha256",
#                      "smp_lib_sha256"}, "files": [{"file", "size",
#                      "sha256"}]}: what a consumer pins. abi is kw_emu.h's
#                      KW_ABI_VERSION, linux the kernel release (`uname -r`),
#                      banner the UP kernel's, clang and binaryen the tools'
#                      versions, and kwemu the release linked in with the
#                      checksums of its libkwemu.a and libkwemu-smp.a
#
# kwemu is the pinned release's, not this checkout's (release.yml links that
# one), so the build id in the banner hashes the release's tag and checksums
# instead of the sources (kernel/build.sh, KWEMU_ID). The release's kw_emu.h,
# this checkout's and the kernel tree's must be the same: after a change to it
# a new kwemu release has to be pinned first. Only the default configuration
# is built, with the x86 front end.
#
# None of the caller's KW_*, KWEMU* and KBUILD_BUILD_* variables count but
# KW_BUILD; KSRC, KOUT, KOUT_SMP and JOBS are kernel/build.sh's. Objects in
# KOUT and KOUT_SMP are reused, their .config is made again. A kernel tree
# that is not exactly what kernel/patches/linux makes is refused; one that
# does not exist yet is made.
#
# The version is $KERNEL_VERSION, else <package.json's version>-<YYMMDD>-
# <commit> of HEAD (the commit's UTC date and short hash), the scheme of
# release.yml. --publish reads version and commit from OUT/kernel.json, checks
# every file against it, and makes the release kernel-v<version> at that
# commit: not marked latest (the latest release is release.yml's, which the
# SDK and the page download from), and refused when the tag has a release.
# $GH_REPO or the checkout's origin names the repository.
set -euo pipefail

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, vendor, build, fetch_verified
umask 022

die() { echo "kernel/release.sh: $*" >&2; exit 1; }
need() { local t; for t; do command -v "$t" >/dev/null || die "$t not found"; done; }
usage() { echo "usage: kernel/release.sh --build | --test | --publish [OUT] | --check" >&2; exit 2; }

mode="${1:-}"
case "$mode" in --build | --test | --publish) ;; --check) [ $# = 1 ] || usage ;; *) usage ;; esac
[ $# -le 2 ] || usage
out="$(realpath -m "${2:-$build/kernel-release}")"

# Nothing of the caller's that changes what is built (see the top).
unset "${!KW_@}" "${!KWEMU@}" "${!KBUILD_BUILD_@}"
export KW_BUILD="$build"
. "$root/kernel/kwemu.pin"   # KWEMU_TAG, KWEMU_URL, KWEMU_*_SHA256
kwemu="$vendor/downloads/$KWEMU_TAG"
ksrc="${KSRC:-$vendor/src/linux-wasm-kernel}"
kout="${KOUT:-$build/kernel}"
kout_smp="${KOUT_SMP:-$build/kernel-smp}"

pin() { sed -n "s/^$1=//p" "$root/kernel/build.sh"; }

# fetch_kwemu: the pinned release's libraries and header into $kwemu. The
# header must be this checkout's (and so the kernel tree's, check_tree).
fetch_kwemu() {
	fetch_verified "$KWEMU_URL/libkwemu.a" "$kwemu/libkwemu.a" "$KWEMU_LIB_SHA256"
	fetch_verified "$KWEMU_URL/libkwemu-smp.a" "$kwemu/libkwemu-smp.a" "$KWEMU_SMP_LIB_SHA256"
	fetch_verified "$KWEMU_URL/kw_emu.h" "$kwemu/kw_emu.h" "$KWEMU_H_SHA256"
	cmp -s "$kwemu/kw_emu.h" "$root/kwemu/include/kw_emu.h" ||
		die "the kw_emu.h of $KWEMU_TAG (kernel/kwemu.pin) is not kwemu/include/kw_emu.h: pin a kwemu release that has this one (kernel/release.sh --check)"
}

# check_tree: the kernel tree is what kernel/patches/linux makes, and has this
# checkout's kw_emu.h (build.sh would copy that over another one).
check_tree() {
	local header=arch/wasm/include/asm/kw_emu.h
	git -C "$ksrc" show "HEAD:$header" | cmp -s - "$root/kwemu/include/kw_emu.h" ||
		die "$ksrc: $header is not kwemu/include/kw_emu.h: commit it there and run kernel/build.sh patches"
	"$root/kernel/tools/export-patches.sh" --check "$ksrc" "$(pin LINUX_BASE)..HEAD" "$root/kernel/patches/linux" ||
		die "$ksrc is not the tree kernel/patches/linux makes"
	[ -z "$(git -C "$ksrc" --no-optional-locks status --porcelain)" ] ||
		die "$ksrc has uncommitted or untracked changes (git -C $ksrc status)"
}

# check_packed: OUT has the files kernel.json describes; sets files to their names.
check_packed() {
	local f size sum
	[ -f "$out/kernel.json" ] || die "$out/kernel.json is missing: build first (kernel/release.sh --build $out)"
	files=()
	while IFS=$'\t' read -r f size sum; do
		[ -f "$out/$f" ] || die "$out/$f is missing (kernel.json names it)"
		[ "$(stat -c %s "$out/$f")" = "$size" ] && [ "$(sha256sum "$out/$f" | cut -d' ' -f1)" = "$sum" ] ||
			die "$out/$f is not the file kernel.json describes"
		files+=("$f")
	done < <(jq -r '.files[] | [.file, .size, .sha256] | @tsv' "$out/kernel.json")
	[ "${#files[@]}" -gt 0 ] || die "$out/kernel.json names no file"
}

# boot KERNEL PROGRAM TIMEOUT LINE [OPTION...]: PROGRAM of the test initramfs
# as PID 1 of OUT's KERNEL. It must power off (exit 0) after printing LINE.
boot() {
	local kernel="$1" program="$2" timeout="$3" line="$4"
	shift 4
	echo "== $program on $kernel $*"
	node "$root/js/cli.ts" --timeout "$timeout" "$@" --kernel "$out/$kernel" --initrd "$initrd" \
		--append "console=hvc0 rdinit=/usr/bin/$program" </dev/null | tee "$work/boot.log" ||
		die "$program on $kernel $*: failed"
	grep -q -- "$line" "$work/boot.log" || die "$program on $kernel $*: no '$line'"
}

case "$mode" in
--build)
	need jq sha256sum git node clang make curl
	commit="$(git -C "$root" rev-parse HEAD)"
	if [ -z "${KERNEL_VERSION:-}" ]; then
		KERNEL_VERSION="$(jq -er .version "$root/package.json")-$(TZ=UTC git -C "$root" show -s --date=format-local:%y%m%d --format=%cd "$commit")-${commit::7}"
	fi
	[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || echo "kernel/release.sh: warning: the tree has uncommitted changes; kernel.json names $commit" >&2
	fetch_kwemu
	abi="$(sed -nE 's/^#define KW_ABI_VERSION ([0-9]+)$/\1/p' "$kwemu/kw_emu.h")"
	[ -n "$abi" ] || die "no KW_ABI_VERSION in $kwemu/kw_emu.h"
	# An existing tree is checked as it is, before build.sh can touch it.
	git -C "$ksrc" rev-parse -q --verify kw-arm64-user >/dev/null 2>&1 && [ -e "$ksrc/.git" ] ||
		"$root/kernel/build.sh" tree
	check_tree

	# The pinned Binaryen, whatever wasm-opt the host has.
	"$root/kernel/build.sh" binaryen
	# The build id does not cover .config, so an edited one must not stay.
	rm -f "$kout/.config" "$kout_smp/.config"
	# A KW_BASE_OUT without a base.cpio: build.sh then leaves the bundle (and
	# web/kernel/) alone.
	for step in kernel smp; do
		KW_BASE_OUT="$build/kernel-release-no-base" KWEMU="$kwemu/libkwemu.a" KWEMU_SMP="$kwemu/libkwemu-smp.a" \
			KWEMU_ID="$KWEMU_TAG $KWEMU_LIB_SHA256 $KWEMU_SMP_LIB_SHA256" \
			WASM_OPT="$vendor/toolchain/binaryen/bin/wasm-opt" "$root/kernel/build.sh" "$step"
	done
	check_tree   # nothing changed it meanwhile
	for f in "$kout/.config" "$kout_smp/.config"; do
		grep -q '^CONFIG_WASM_X86=y' "$f" || die "$f has no CONFIG_WASM_X86, which the kwemu libraries linked here are for"
	done

	linux="$(cat "$kout/include/config/kernel.release")"
	[ "$linux" = "$(cat "$kout_smp/include/config/kernel.release")" ] || die "the kernels differ in their release ($kout, $kout_smp)"
	# shellcheck disable=SC2016 # JavaScript, not shell
	banner="$(node --input-type=module -e '
		import fs from "node:fs";
		import { pathToFileURL } from "node:url";
		const [abi, lib, upFile, smpFile] = process.argv.slice(1); // not lib first: bundle.mjs would run its CLI
		const { kernelInfo, smpPairError } = await import(pathToFileURL(lib));
		const up = fs.readFileSync(upFile), info = kernelInfo(up);
		let error = smpPairError(up, fs.readFileSync(smpFile));
		if (!error && info.memory64) error = "the kernels have a 64-bit memory";
		if (!error && info.abi !== Number(abi)) error = `the kernels have kwemu ABI ${info.abi}, the kw_emu.h of its release ${abi}`;
		if (error) { console.error(error); process.exit(1); }
		console.log(info.banner.trim());
	' "$abi" "$root/kernel/tools/bundle.mjs" "$kout/vmlinux32.wasm" "$kout_smp/vmlinux32.wasm")" || die "the kernels are not a pair to release"

	rm -rf "$out"
	mkdir -p "$out"
	install -m 644 "$kout/vmlinux32.wasm" "$out/vmlinux-up.wasm"
	install -m 644 "$kout_smp/vmlinux32.wasm" "$out/vmlinux-smp.wasm"
	install -m 644 "$kout/.config" "$out/config-up"
	install -m 644 "$kout_smp/.config" "$out/config-smp"
	for f in vmlinux-up.wasm vmlinux-smp.wasm config-up config-smp; do
		jq -n --arg file "$f" --argjson size "$(stat -c %s "$out/$f")" --arg sha256 "$(sha256sum "$out/$f" | cut -d' ' -f1)" \
			'{file: $file, size: $size, sha256: $sha256}'
	done | jq -s --arg version "$KERNEL_VERSION" --arg commit "$commit" --argjson abi "$abi" --arg linux "$linux" --arg banner "$banner" \
		--arg clang "$("$vendor/toolchain/bin/clang" --version | sed -n 's/.*clang version \([^ ]*\).*/\1/p')" \
		--arg binaryen "$(pin BINARYEN_VERSION)" --arg tag "$KWEMU_TAG" --arg lib "$KWEMU_LIB_SHA256" --arg smplib "$KWEMU_SMP_LIB_SHA256" \
		'{version: $version, commit: $commit, abi: $abi, linux: $linux, banner: $banner, clang: $clang, binaryen: $binaryen,
		kwemu: {tag: $tag, lib_sha256: $lib, smp_lib_sha256: $smplib}, files: .}' > "$out/kernel.json"
	echo "kernel $KERNEL_VERSION ($commit), Linux $linux, ABI $abi, with $KWEMU_TAG in $out:"
	jq -r '.files[] | "  \(.file)\t\(.size)\t\(.sha256)"' "$out/kernel.json"
	;;

# What release.yml runs on the bundle's kernels, with the same test programs.
--test)
	need jq sha256sum node python3
	check_packed
	work="$build/kernel-release-test"
	mkdir -p "$work"
	# Without the VA-API driver, which no test here uses (and its headers'
	# download).
	KW_BASE_OUT="$work/initramfs" KW_VA=0 "$root/base/build.sh"
	initrd="$work/initramfs/base-test.cpio"
	ok='kwtest: 0 failure(s)'
	boot vmlinux-up.wasm kwtest 600 "$ok"
	boot vmlinux-up.wasm kwtest 900 "$ok" --no-jit
	boot vmlinux-smp.wasm kwtest 900 "$ok" --cpus 2
	ok='abitest: 0 failure(s)'
	boot vmlinux-up.wasm abitest 300 "$ok"
	boot vmlinux-smp.wasm abitest 300 "$ok" --cpus 2
	ok='kwtest: 0 failure(s)'
	boot vmlinux-up.wasm kwtest-x86_64 600 "$ok"
	boot vmlinux-up.wasm kwtest-x86_64 600 "$ok" --no-jit
	boot vmlinux-smp.wasm kwtest-x86_64 600 "$ok" --cpus 2
	# It also execs abitest32, the i386 checks.
	ok='abitest x86_64: 0x0000000000000000 failure(s)' ok32='abitest32 i386: 0x00000000 failure(s)'
	boot vmlinux-up.wasm abitest-x86_64 300 "$ok"
	grep -q "$ok32" "$work/boot.log" || die "abitest32 on vmlinux-up.wasm: no '$ok32'"
	boot vmlinux-smp.wasm abitest-x86_64 300 "$ok" --cpus 2
	grep -q "$ok32" "$work/boot.log" || die "abitest32 on vmlinux-smp.wasm: no '$ok32'"
	echo "ok: the kernels of $out pass kwtest and abitest"
	;;

--publish)
	need gh jq sha256sum
	check_packed
	version="$(jq -er .version "$out/kernel.json")" commit="$(jq -er .commit "$out/kernel.json")" abi="$(jq -er .abi "$out/kernel.json")" linux="$(jq -er .linux "$out/kernel.json")" kwemu_tag="$(jq -er .kwemu.tag "$out/kernel.json")"
	tag="kernel-v$version"
	! gh release view "$tag" >/dev/null 2>&1 || die "release $tag exists"
	gh release create "$tag" "${files[@]/#/$out/}" "$out/kernel.json" --target "$commit" --latest=false --title "$tag" \
		--notes "The UP and SMP kernels (Linux $linux, kwemu ABI $abi), built from $commit with the libraries of $kwemu_tag. \`kernel.json\` lists each file's size and sha256, the kernel's banner, the tools' versions and the kwemu release with its checksums."
	;;

# These releases are not marked latest, so go through the list.
--check)
	for t in gh jq curl; do command -v "$t" >/dev/null || { echo "kernel/release.sh: $t not found" >&2; exit 2; }; done
	releases="${KWEMU_URL%/*}" repo="${KWEMU_URL#https://github.com/}"
	list="$(gh api --paginate "repos/${repo%%/releases/*}/releases?per_page=100" \
		--jq '.[] | select((.draft | not) and (.tag_name | startswith("kwemu-v"))) | [.published_at, .tag_name] | @tsv')" || exit 2
	latest="$(sort <<< "$list" | tail -1 | cut -f2)"
	[ -n "$latest" ] || { echo "kernel/release.sh: no kwemu-v* release" >&2; exit 2; }
	if [ "$latest" = "$KWEMU_TAG" ]; then
		echo "kernel/kwemu.pin is the newest kwemu release, $latest" >&2
		exit 0
	fi
	index="$(curl -fsSL --retry 3 "$releases/$latest/kwemu.json")" || exit 2
	lines="$(jq -er --arg tag "$latest" '
		def sum($f): [.files[] | select(.file == $f) | .sha256 | select(test("^[0-9a-f]{64}$"))] | if length == 1 then .[0] else error("no \($f)") end;
		if "kwemu-v" + .version != $tag then error("version \(.version)") else . end |
		"KWEMU_TAG=\($tag)", "KWEMU_LIB_SHA256=\(sum("libkwemu.a"))", "KWEMU_SMP_LIB_SHA256=\(sum("libkwemu-smp.a"))", "KWEMU_H_SHA256=\(sum("kw_emu.h"))"' <<< "$index")" || exit 2
	echo "kernel/kwemu.pin has $KWEMU_TAG, the newest kwemu release is $latest; its lines:" >&2
	echo "$lines"
	exit 1
	;;
esac
