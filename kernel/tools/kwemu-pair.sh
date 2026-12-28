# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Yuanhao Li
# Sourced by build.sh. Select both variants together so UP and SMP get
# the same banner for one pair, and another banner if either one changes.
kwemu_pair() {
	local dir="$1" header="$2" up smp lib entries a b ar=ar
	if [ -n "${KWEMU:-}${KWEMU_SMP:-}" ] || [ "${KWEMU_STATS:-0}" != 0 ] || [ "${KWEMU_JIT:-1}" != 1 ]; then
		echo "KWEMU_PAIR cannot be combined with KWEMU, KWEMU_SMP, stats or KWEMU_JIT=0" >&2
		return 1
	fi
	dir="$(CDPATH= cd -- "$dir" && pwd -P)" || return 1
	if ! cmp -s "$header" "$dir/include/kw_emu.h"; then
		echo "KWEMU_PAIR needs this checkout's include/kw_emu.h in $dir/include" >&2
		return 1
	fi
	up="$dir/up/lib/libkwemu.a"
	smp="$dir/smp/lib/libkwemu.a"
	command -v ar >/dev/null || ar=llvm-ar
	for lib in "$up" "$smp"; do
		# Thin archives can change underneath an unchanged archive digest.
		if [ ! -f "$lib" ] || [ "$(head -c 8 "$lib")" != '!<arch>' ] ||
			! entries="$("$ar" t "$lib" 2>/dev/null)" || [ -z "$entries" ]; then
			echo "KWEMU_PAIR needs a static archive at $lib" >&2
			return 1
		fi
	done
	# Hash contents in a fixed order, without the location of the build.
	a="$(sha256sum < "$up")" || return 1
	b="$(sha256sum < "$smp")" || return 1
	if [ "$a" = "$b" ]; then
		echo "KWEMU_PAIR needs distinct UP and SMP archives" >&2
		return 1
	fi
	kwemu_pair_id="up ${a%% *} smp ${b%% *}"
	KWEMU="$up"
	KWEMU_SMP="$smp"
}
