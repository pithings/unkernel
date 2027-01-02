# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the wasm build of virglrenderer (build.sh), sourced.
#
# Emscripten is not packaged for the host, and emsdk would download it
# unverified: build.sh fetches the release archive emsdk itself installs
# for this version (the build id is from emsdk's
# emscripten-releases-tags.json) and checks it against this hash.
EMSCRIPTEN_VERSION=7.0.5
EMSCRIPTEN_BUILD=0c579737e35d4ae5609d3984dbda51ac113f7dff
EMSCRIPTEN_URL="https://storage.googleapis.com/webassembly/emscripten-releases-builds/linux/$EMSCRIPTEN_BUILD/wasm-binaries.tar.xz"
EMSCRIPTEN_SHA256=7f9040402eddaa48a673ba1d4268a83b3271222fe6534d7d579f8607e715ebd0
# virglrenderer 1.3.0: the tag and the commit it must resolve to; the
# series in graphics/virgl/patches/virglrenderer/ goes on top (branch kw-wasm).
VIRGLRENDERER_REPO=https://gitlab.freedesktop.org/virgl/virglrenderer.git
VIRGLRENDERER_TAG=1.3.0
VIRGLRENDERER_COMMIT=ca50e008863837e094747a69974dde3ae148aeaa
