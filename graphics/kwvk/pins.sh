# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of guest Vulkan (graphics/kwvk/build.sh), sourced. The Vulkan headers
# the ICD and its test programs build against: Khronos' release tag, so the
# build needs no headers on the host (Debian trixie's loader, libvulkan1, is
# 1.4.309).
VULKAN_HEADERS_VERSION=1.4.372
VULKAN_HEADERS_URL="https://github.com/KhronosGroup/Vulkan-Headers/archive/refs/tags/v$VULKAN_HEADERS_VERSION.tar.gz"
VULKAN_HEADERS_SHA256=836b7b577972bbc7b263a0f42471dae3763f73b1c9936c07995abf53daaaa182
# glslc, a host tool for graphics/test/kwvk/guest/build-llama.sh (ggml-vulkan's
# shaders), built by graphics/kwvk/glslc.sh: shaderc's release tag and the glslang,
# SPIRV-Tools and SPIRV-Headers commits of its DEPS file (glslang 16.7.0,
# SPIRV-Tools v2026.5). The SPIR-V headers also serve ggml-vulkan's
# find_package(SPIRV-Headers).
SHADERC_VERSION=2026.5
SHADERC_URL="https://github.com/google/shaderc/archive/refs/tags/v$SHADERC_VERSION.tar.gz"
SHADERC_SHA256=3fc77a44b18ab866009575675fb0cfd0c2953677d78d78e99b787f898c8b0d4b
GLSLANG_COMMIT=d1af4663be4afac702c852479b233a93272165b9
GLSLANG_URL="https://github.com/KhronosGroup/glslang/archive/$GLSLANG_COMMIT.tar.gz"
GLSLANG_SHA256=74806a9792383a064bff66be49fa205aaef241a13b4fb517ccb3a41b0a089413
SPIRV_TOOLS_COMMIT=bae21b0eccf2959ae63addd37723403a30eb1070
SPIRV_TOOLS_URL="https://github.com/KhronosGroup/SPIRV-Tools/archive/$SPIRV_TOOLS_COMMIT.tar.gz"
SPIRV_TOOLS_SHA256=a8dc95612d2d8f75b3b5a71030043f3bfb72e5038c446d6ca49a997b50482521
SPIRV_HEADERS_COMMIT=fb1379425b16e58dcbdda7be0f8604a7f5cdce78
SPIRV_HEADERS_URL="https://github.com/KhronosGroup/SPIRV-Headers/archive/$SPIRV_HEADERS_COMMIT.tar.gz"
SPIRV_HEADERS_SHA256=392a1bdee677e72186fa1bebca50231bc66a3c266ea3288a8aec5f2ff61e0074
