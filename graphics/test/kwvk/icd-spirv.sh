#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cc -O2 -Wall -Wextra -Werror -I graphics/kwvk/icd -o "$work/test-spirv" graphics/test/kwvk/icd-spirv.c graphics/kwvk/icd/spirv.c
"$work/test-spirv"
