#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the graphics layer's guest side and stages it for the guest images,
# which copy it without knowing what is in it (guest/lib/stage.sh:
# install_gx).
#
#   gx/guest/build.sh layer [OUT]   for the base's kw layer (aarch64, on top
#                                   of every distro's root;
#                                   guest/base/build.sh)
#   gx/guest/build.sh x86 [OUT]     for an image that runs x86 programs on
#                                   the kernel's x86 front end
#                                   (guest/distro/debian/build.sh)
#
# OUT (default $build/gx-guest/layer or x86) gets, made anew:
#
#   OUT/root/    files at their guest paths, with their modes. layer:
#     /etc/profile.d/kw-gl.sh, /etc/X11/kw-kms.conf   rootfs/ here (a mirror
#                           tree, guest/README.md, Conventions)
#     /usr/lib/kw/libvulkan_kw.so, /usr/share/vulkan/icd.d/kw_icd.json
#                           guest Vulkan's ICD (gx/vk/icd, .agents/vk.md):
#                           the Vulkan loader's driver for the SDK's `vk`
#                           option. Its manifest is in the loader's default
#                           search path, so a distro's loader (Debian:
#                           libvulkan1) finds it with no environment
#                           variables
#     /usr/lib/aarch64-linux-gnu/dri/kw_drv_video.so
#                           guest VA-API's driver (gx/va, .agents/va.md):
#                           libva's driver for the SDK's `va` option. libva
#                           names the driver after the DRM device's kernel
#                           driver (virtio_gpu), so virtio_gpu_drv_video.so
#                           links to it: Debian's libva2 loads it with no
#                           environment variables (LIBVA_DRIVER_NAME=kw
#                           names it directly). The link shadows
#                           mesa-va-drivers' file of that name, which the
#                           image does not carry; an installed
#                           mesa-va-drivers replaces it
#                x86:
#     /usr/lib/kw/x86_64/, i386/   the ICD for x86-64 and i386 glibc
#                           (.agents/x64.md; 32-bit Wine), for multiarch's
#                           libvulkan1 of their architecture, which cannot
#                           load the layer's aarch64 one. The manifest is
#                           not in the loader's search path (an arm64
#                           program's loader would try the library): a
#                           program names it with VK_DRIVER_FILES (the
#                           page's x86vk.sh does). Under box64 the arm64
#                           loader and ICD serve x86-64 programs
#   OUT/kwbox/   layer only: the tools kwbox carries for the graphics layer
#                (kwbox-tools.h here), as tools.h and one *.o each, for the
#                guest programs' target (cc_guest)
#
# The layer's part is in the base, not in a package of a distro, because its
# link protocols belong to the SDK shipped with the kernel. KW_VK=0 leaves
# the ICDs out, KW_VA=0 the VA-API driver. The headers the drivers need are
# pinned (gx/vk/pins.sh, gx/va/pins.sh).
set -euo pipefail

. "$(cd "$(dirname "$0")/../.." && pwd)/guest/lib/env.sh"   # root, build, zig, cc_guest, need_zig
. "$guest/lib/stage.sh"                                     # install_tree
need_zig
umask 022
gx="$root/gx"
flavour="${1:-}"
case "$flavour" in
layer | x86) ;;
*) echo "usage: gx/guest/build.sh layer | x86 [OUT]" >&2; exit 2 ;;
esac
out="$(realpath -m "${2:-$build/gx-guest/$flavour}")"
rm -rf "${out:?}/root" "${out:?}/kwbox"
mkdir -p "$out/root"

# install_icd MODE LIBDIR MANIFESTDIR: gx/vk/icd/build.sh's MODE, its output
# in $build/vk/ (guest) or $build/vk/MODE/.
install_icd() {
	local from="$build/vk"
	[ "$1" = guest ] || from="$from/$1"
	"$gx/vk/icd/build.sh" "$1" >/dev/null
	install -D -m 755 "$from/libvulkan_kw.so" "$out/root$2/libvulkan_kw.so"
	install -D -m 644 "$from/kw_icd.json" "$out/root$3/kw_icd.json"
}

if [ "$flavour" = x86 ]; then
	if [ "${KW_VK:-1}" != 0 ]; then
		for a in x86_64 i386; do install_icd "$a" "/usr/lib/kw/$a" "/usr/lib/kw/$a"; done
	fi
	exit 0
fi

install_tree "$gx/guest/rootfs" "$out/root"
if [ "${KW_VK:-1}" != 0 ]; then
	install_icd guest /usr/lib/kw /usr/share/vulkan/icd.d
fi
if [ "${KW_VA:-1}" != 0 ]; then
	"$gx/va/build.sh" guest >/dev/null
	dri="$out/root/usr/lib/aarch64-linux-gnu/dri"
	install -D -m 755 "$build/va/kw_drv_video.so" "$dri/kw_drv_video.so"
	ln -s kw_drv_video.so "$dri/virtio_gpu_drv_video.so"
fi
mkdir -p "$out/kwbox"
install -m 644 "$gx/guest/kwbox-tools.h" "$out/kwbox/tools.h"
"${cc_guest[@]}" -c -DVTEST_BRIDGE_STREAM_ONLY -Dmain=vtest_bridge_main -o "$out/kwbox/vtest-bridge.o" "$gx/gl/bridge/vtest-bridge.c"
