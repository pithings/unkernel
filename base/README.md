<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->
# base/

What is linked into the kernel bundle (`unkernel.wasm`, which the npm
package carries): the base initramfs that the kernel boots, the kw layer it
puts on top of every distro's root, the guest tools and the kernel's test
programs. The distro images it mounts under an overlay root are in
[distros/](../distros/README.md). Behaviour and invariants:
`kernel/.agents/kernel/guest.md` and `.agents/data-disk.md` (the overlay root on
the data disk). `kwemu/test/guest/` is unrelated: kwemu's own test programs.

```sh
base/build.sh                        # vendor/build/initramfs/base.cpio (+ base-test.cpio)
kernel/build.sh base                 # the same, then the bundle vendor/build/bundle/unkernel.wasm
base/release.sh --build              # the bundle on the newest kernel release, packed; then --test, --publish
```

## Layout

| Path | What |
| --- | --- |
| `build.sh`, `pins.sh` | the build, and its pinned static busybox |
| `release.sh` | builds the bundle with the kernels of the newest kernel release (`KERNEL_TAG`: another), whatever is built locally, and the page's files of it, boots them, and publishes them as the GitHub release `base-v<version>` (`distros/release.sh` boots the images on it); `.github/workflows/release.yml` runs it, by hand from main |
| `initramfs/` | the cpio root: `/init`, the base shell |
| `rootfs/` | the kw layer, `/kw/layer`: on top of every distro's root; `build.sh` adds what the base carries of the graphics layer (`graphics/guest/build.sh --base`): the VA-API driver and `kwbox`'s GL forwarder; the distro images carry its other files |
| `src/` | the guest programs in the kw layer: `kwtty`, `kw9p`, `kwvsock`, `kwshm`, `kwwasi`, `kwcmd`, `kwhotplug`, linked as one program with `kwbox.c` (`/usr/bin/kwbox`: `kwbox TOOL ARGS`); `src/test/`: `kwtest`, `kwbench`, `abitest` (base-test.cpio) |
| `tools/` | `mkcpio.py` (cpio archives) |

## Conventions

- `initramfs/` and `rootfs/` (and `graphics/guest/rootfs/`, for the images)
  are mirror trees: each file at its installed path and name. `install_tree`
  (the repository's `tools/install-tree.sh`) copies one
  into a staged root without the file's leading header (an optional `#!`
  line, then the comment block with the SPDX line, ended by an empty
  line; `#` or `//` comments), so images carry none; a file without
  comment syntax keeps its header in `NAME.license`, which is not
  installed. Mode: 755 with the x bit, else 644 (umask 022); anything else
  is set by the build script. No heredocs for image content.
- What unkernel adds to a root is named `kw-*` or lives under
  `/usr/lib/kw/`, so the kw layer never shadows a distro's file. The kw
  layer is RAM-resident: keep it small. Its scripts run the base's busybox
  (`#!/run/kw-lower/bin/busybox sh`), so they work on any distro, and only
  gain features: a distro image may meet a newer base, but an image from
  before kwbox (its init runs `/usr/bin/kwtty`) gets the base shell on a
  base with it, which says why (kernel/.agents/kernel/guest.md, Guest tools).
- Pins live next to their owner (`kernel/build.sh` keeps the kernel's and
  the toolchain's).
- Builds are reproducible: an identical rebuild gives byte-identical
  cpio archives, with the same base id.

## Environment

`KW_BUILD` (output root, default `vendor/build`), `KW_BASE_OUT` (the
cpio files and, with `kernel/build.sh base`, `unkernel.wasm`; not
copied to `web/kernel/`), `KW_RELEASE=1` (base.cpio without the test
programs). A build beside the main outputs, with images for it:
[distros/README.md](../distros/README.md), Environment.
