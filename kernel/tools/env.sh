# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Sourced by setup.sh and the kernel/ and guest/ build scripts (bash). Sets:
#   root, vendor        repository root and its vendor/ directory
#   build               where the build outputs go: $KW_BUILD (an absolute
#                       path), default vendor/build; sources, downloads and
#                       the toolchain stay in vendor/
#   zig                 the zig binary ($ZIG, else zig on PATH)
# and provides real_bin, use_real_host_tools and fetch_verified.
#
# The guest's pins are next to their builders (guest/*/pins.sh,
# guest/tools/pins.sh), the kernel's and the toolchain's in kernel/build.sh.

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
vendor="$root/vendor"
realpath_m() {
	local path="$1" current component candidate
	if realpath -m -- "$1" 2>/dev/null; then
		return 0
	fi

	case "$path" in
		/*) current=/; path="${path#/}" ;;
		*) current="$(pwd -P)" ;;
	esac
	while [ -n "$path" ]; do
		component="${path%%/*}"
		if [[ "$path" == */* ]]; then path="${path#*/}"; else path=; fi
		case "$component" in
			''|.) continue ;;
			..) current="${current%/*}"; [ -n "$current" ] || current=/; continue ;;
		esac
		candidate="${current%/}/$component"
		if [ -d "$candidate" ]; then
			current="$(cd -P "$candidate" && pwd)"
		else
			current="$candidate"
		fi
	done
	printf '%s\n' "$current"
}
build="$(realpath_m "${KW_BUILD:-$vendor/build}")"
zig="${ZIG:-$(command -v zig || true)}"

cpu_count() {
	if command -v nproc >/dev/null 2>&1; then
		nproc
	elif command -v sysctl >/dev/null 2>&1; then
		sysctl -n hw.ncpu
	else
		echo "cannot determine CPU count (need nproc or sysctl)" >&2
		return 1
	fi
}

is_host_binary() {
	local magic
	magic="$(head -c 4 "$1" 2>/dev/null | od -An -tx1 | tr -d ' \n')"
	case "$magic" in
		7f454c46|feedface|cefaedfe|feedfacf|cffaedfe|cafebabe|bebafeca|cafebabf|bfbafeca) return 0 ;;
		*) return 1 ;;
	esac
}

# real_bin NAME: the first native executable on PATH, else the first NAME on
# PATH at all (empty if none). Some hosts put wrapper scripts (for example
# auto-installing shims) ahead of the real tools; a wrapper that does not pass
# stdin through breaks steps that pipe into a tool (flex -> m4, `echo $HZ | bc`
# in the kernel build, `cc -x c -` probes).
real_bin() {
	local p
	while IFS= read -r p; do
		if [ -x "$p" ] && is_host_binary "$p"; then
			echo "$p"
			return
		fi
	done < <(type -aP "$1")
	p="$(type -P "$1" || true)"
	if [ -n "$p" ] && [ -x "$p" ]; then
		echo "$p"
	fi
	return 0
}

gnu_make() {
	local name p version major
	for name in gmake make; do
		p="$(real_bin "$name")"
		[ -n "$p" ] && is_host_binary "$p" || continue
		version="$("$p" --version 2>/dev/null | sed -n '1s/^GNU Make \([0-9][0-9.]*\).*/\1/p')"
		major="${version%%.*}"
		if [ -n "$major" ] && [ "$major" -ge 4 ]; then
			echo "$p"
			return 0
		fi
	done
	return 1
}

# use_real_host_tools: put symlinks to the real binaries of the host tools the
# builds run (see real_bin) first on PATH, in vendor/toolchain/host-bin. On a
# host without wrappers this changes nothing.
use_real_host_tools() {
	local dir="$vendor/toolchain/host-bin" t p
	mkdir -p "$dir"
	for t in m4 bc flex bison gcc g++ cc c++ clang clang++ ld.lld llvm-ar llvm-nm \
		llvm-objcopy llvm-objdump llvm-ranlib llvm-readelf llvm-strip cmake ninja perl python3; do
		p="$(real_bin "$t")"
		if [ -n "$p" ] && [ "$p" != "$dir/$t" ]; then
			ln -sfn "$p" "$dir/$t"
		fi
	done
	if ! p="$(gnu_make)"; then
		echo "need GNU Make >= 4.0 (on macOS, install GNU make; its command is gmake)" >&2
		return 1
	fi
	if [ "$p" != "$dir/make" ]; then
		ln -sfn "$p" "$dir/make"
	fi
	case ":$PATH:" in *":$dir:"*) ;; *) export PATH="$dir:$PATH" ;; esac
	export M4="${M4:-$dir/m4}"
}

# fetch_verified URL FILE SHA256: download URL to FILE unless FILE already
# exists with that checksum; fails if the download does not match.
fetch_verified() {
	local url="$1" file="$2" sum="$3" actual
	if [ -f "$file" ]; then
		actual="$(sha256sum "$file")"
		[ "${actual%% *}" = "$sum" ] && return 0
	fi
	mkdir -p "$(dirname "$file")"
	curl -fL --retry 3 -o "$file.part" "$url"
	actual="$(sha256sum "$file.part")"
	if [ "${actual%% *}" != "$sum" ]; then
		echo "checksum mismatch for $url (expected $sum, got ${actual%% *})" >&2
		rm -f "$file.part"
		return 1
	fi
	mv "$file.part" "$file"
}

need_zig() {
	if [ -z "$zig" ] || [ ! -x "$zig" ]; then
		echo "zig not found (need Zig 0.16; put it on PATH or set ZIG=/path/to/zig)" >&2
		exit 1
	fi
}
