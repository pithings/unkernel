#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
# The external CPU selection and its build stamp need no kernel tree.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
. "$root/kernel/tools/kwemu-pair.sh"
unset KWEMU KWEMU_SMP KWEMU_STATS KWEMU_JIT
header="$root/include/kw_emu.h"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir -p a/{up/lib,smp/lib,include}
cp "$header" a/include/
ar=ar
command -v ar >/dev/null || ar=llvm-ar
echo up > up.o
echo smp > smp.o
"$ar" rcS a/up/lib/libkwemu.a up.o
"$ar" rcS a/smp/lib/libkwemu.a smp.o

stamp() (
	kwemu_pair "$1" "$header" || return 1
	[ "$KWEMU" = "$(pwd -P)/$1/up/lib/libkwemu.a" ] || return 1
	[ "$KWEMU_SMP" = "$(pwd -P)/$1/smp/lib/libkwemu.a" ] || return 1
	echo "$kwemu_pair_id"
)
reject() {
	if stamp "$1" 2>/dev/null; then
		echo "unexpectedly accepted $1" >&2
		exit 1
	fi
}

original="$(stamp a)"
cp -R a b
[ "$(stamp b)" = "$original" ]
for variant in up smp; do
	echo changed > changed.o
	"$ar" rcS "b/$variant/lib/libkwemu.a" changed.o
	[ "$(stamp b)" != "$original" ]
	cp "a/$variant/lib/libkwemu.a" "b/$variant/lib/"
done
KWEMU=none reject a
KWEMU_SMP=other reject a
KWEMU_STATS=1 reject a
KWEMU_JIT=0 reject a
cp b/up/lib/libkwemu.a b/smp/lib/
reject b
cp a/smp/lib/libkwemu.a b/smp/lib/
printf '!<thin>\n' > b/up/lib/libkwemu.a
reject b
printf '!<arch>\n' > b/up/lib/libkwemu.a
reject b
cp a/up/lib/libkwemu.a b/up/lib/
echo incompatible >> b/include/kw_emu.h
reject b
cp "$header" b/include/
echo invalid > b/up/lib/libkwemu.a
reject b
rm a/smp/lib/libkwemu.a
reject a
# Reject invalid input before opening an archive or starting the compiler.
if "$root/kernel/tools/unarm.sh" "$header" "$tmp/pair" 2>err; then
	echo "unexpectedly accepted an invalid UnARM archive" >&2
	exit 1
fi
grep -q 'expected the UnARM v0.2.0 source archive' err
[ ! -e "$tmp/pair" ]
echo 'kwemu pair checks passed'
