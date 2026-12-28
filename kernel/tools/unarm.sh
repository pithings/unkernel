#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
# Build the UnARM v0.2.0 CPU pair from a local release archive. No fetch,
# no edits to this checkout and no changes to the default kwemu build.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
# The adapter patches CPU internals, so pin the source as well as the ABI.
cpu=2d127d104f67c6ae2314f5c6373b79afcd90d12d
digest=1b75775725bc77336a9ecc153be6547fba5cb48e80a6536325a0e8f0d44a52aa
check=
if [ "${1:-}" = --test ]; then
	check=--test
	shift
fi
if [ "$#" != 2 ]; then
	echo "usage: $0 [--test] unarm-0.2.0-source.tar.gz NEW_DIRECTORY" >&2
	exit 2
fi
archive="$1"
out="$2"
if [ -e "$out" ] || [ -L "$out" ]; then
	echo "choose a new output directory: $out" >&2
	exit 1
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Extract exactly the bytes checked, even if a concurrent download replaces the file.
cat < "$archive" > "$tmp/source.tar.gz"
hash="$(sha256sum < "$tmp/source.tar.gz")"
if [ "${hash%% *}" != "$digest" ]; then
	echo "expected the UnARM v0.2.0 source archive (SHA-256 $digest)" >&2
	exit 1
fi
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
if ! git -C "$root" cat-file -e "$cpu^{commit}" 2>/dev/null; then
	echo "missing the UnARM CPU base in this clone. Fetch unkernel revision $cpu first." >&2
	exit 1
fi
mkdir "$tmp/kwemu"
git -C "$root" archive "$cpu" build.zig build.zig.zon src include test | tar xf - -C "$tmp/kwemu"
if ! cmp -s "$root/include/kw_emu.h" "$tmp/kwemu/include/kw_emu.h"; then
	echo "this unkernel CPU interface is incompatible with UnARM v0.2.0" >&2
	exit 1
fi
# The release script invokes zig by name. Honor the kernel build's
# explicit tool and the local toolchain before falling back to PATH.
if [ -n "${ZIG:-}" ] || [ -x "$root/vendor/toolchain/zig/zig" ]; then
	mkdir "$tmp/bin"
	ln -s "$(realpath "${ZIG:-$root/vendor/toolchain/zig/zig}")" "$tmp/bin/zig"
	export PATH="$tmp/bin:$PATH"
fi
if [ "$(zig version)" != 0.16.0 ]; then
	echo "UnARM v0.2.0 needs Zig 0.16.0" >&2
	exit 1
fi
tar xzf "$tmp/source.tar.gz" -C "$tmp"
unarm="$tmp/unarm-0.2.0"
sh "$unarm/scripts/build-abi9.sh" ${check:+"$check"} "$tmp/kwemu" "$out"
node "$unarm/compat/abi9/verify.mjs" "$out"
