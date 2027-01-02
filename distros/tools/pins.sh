# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the host tools in this directory, sourced: erofs-utils
# for the distro images' mkfs.erofs (erofs-utils.sh), with lz4 (lz4hc) and
# zstd built in from their release sources; lz4 also for apt-lz4
# (distros/debian/tools/apt-lz4.sh). GitHub's archive of the tag, the same
# file as the kernel.org snapshot, which refuses automated downloads.
EROFS_UTILS_VERSION=1.9.4
EROFS_UTILS_URL="https://github.com/erofs/erofs-utils/archive/refs/tags/v$EROFS_UTILS_VERSION.tar.gz"
EROFS_UTILS_SHA256=7d135aa2550326a5acf20f53c518aea5a8900015ce50700044e40f818c31dd80
LZ4_VERSION=1.12.0
LZ4_URL="https://github.com/lz4/lz4/releases/download/v$LZ4_VERSION/lz4-$LZ4_VERSION.tar.gz"
LZ4_SHA256=90da509d3f0e5d4c6457ab1046a32c986a8e0785ab899086df1cffbcc2220954
ZSTD_VERSION=1.6.0
ZSTD_URL="https://github.com/facebook/zstd/releases/download/v$ZSTD_VERSION/zstd-$ZSTD_VERSION.tar.gz"
ZSTD_SHA256=2ba599ae2a257976278e7e71e998433a387bfd18aa7b78678229fd5d84f5e9b8
