<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->
# distros/

The distro images that the base (`unkernel.wasm`, [base/](../base/README.md))
mounts under an overlay root, with their index `distros.json`. They are
release assets that the SDK's `fetchDistro()` and the CLI download
(.agents/js.md). Behaviour and invariants: `kernel/.agents/kernel/guest.md` (the
images) and `.agents/data-disk.md` (the overlay root on the data disk).

```sh
distros/build.sh distro [NAME...]    # vendor/build/distro/NAME.{erofs,ext4,id}; default: all; then index
distros/build.sh index               # vendor/build/distro/distros.json for the images there
distros/build.sh list                # the distros and their versions
distros/build.sh graphics [--check]  # list the graphics guest tree the images take files from; --check: is the pin the newest?
kernel/build.sh distro [NAME...]     # the same, with the graphics files built from this checkout
distros/release.sh --build           # both images on the pinned release, checked and packed; then --test, --reproduce, --publish
```

The builds boot the images, on a base bundle and with an SDK. Both are
inputs, which `need_base` (`lib/env.sh`) picks:

- the bundle: `KW_KERNEL=file`, else `$KW_BASE_OUT/unkernel.wasm`, else
  `vendor/build/bundle/unkernel.wasm` (`kernel/build.sh base`) if it
  exists, else the pinned release's (`base.pin`), downloaded;
- the SDK: `KW_SDK=file`, a module (`dist/node.mjs` of an unpacked npm
  package), else this checkout's `js/node.ts`; the pinned release's bundle
  always runs with that release's own. For another released bundle in
  `KW_KERNEL`, give its SDK too.

The images also carry files of the graphics layer's guest tree
(`graphics/guest/build.sh`), which `install_graphics` (`lib/stage.sh`)
names: both `kw-gl.sh` and `kw-kms.conf`, Debian the Vulkan ICDs too (they
link glibc). `need_graphics` (`lib/env.sh`) picks the tree as `need_base`
does the bundle: `KW_GRAPHICS` (a staged directory, a
`graphics-guest.tar.gz`, or `latest`, the newest `graphics-v*` release),
else `vendor/build/graphics-guest` if it exists, else the pinned release's
(`graphics.pin`), downloaded and checked. `kernel/build.sh distro` stages
that directory from this checkout first, so a kernel release's images match
its source; `distros/build.sh distro` does not build it again after a change
in `graphics/`. `distros/build.sh graphics --check` exits 1 when the pin is
not the newest release and prints the lines to put there. A file that the
tree lacks is left out with a warning, an error with `KW_RELEASE=1`.

An image may meet a newer base than the one it was built on, never an older
one. The base's kw layer is above the image: where it has one of the
graphics files too, the image's is hidden, and an image without them on a
base without them has no guest Vulkan until it is updated. Apart from these
inputs and pinned downloads the builds use nothing of the repository but
`tools/`.

Without node, or without a bundle in `KW_BASE_OUT`, an image lacks what its
own programs install, with a warning: Alpine doas, sudo and the user, Debian
apt's cache, its packages and the user. With `KW_RELEASE=1` that is an
error.

## Layout

| Path | What |
| --- | --- |
| `build.sh` | the driver; it finds the distros as `*/build.sh` |
| `release.sh` | builds the images on the pinned releases whatever is built locally, boots them, compares a second build, and publishes them as the GitHub release `distros-v<version>` (nothing downloads it yet); `.github/workflows/distros.yml` runs it, by hand from main, publishing only when asked |
| `base.pin` | the unkernel release to build on without a local bundle: its tag and the checksums of its `unkernel.wasm` and `unkernel.tgz` |
| `graphics.pin` | the graphics release whose guest tree `need_graphics` fetches: its tag and the checksum of its `graphics-guest.tar.gz` |
| `lib/` | bash, sourced only: `env.sh` (the paths, the base bundle and the SDK: `need_base`, `vm_run`; the graphics guest tree: `need_graphics`; sources the repository's `tools/env.sh`: `cc_guest`, `need_zig`), `stage.sh` (`distro_unpack`, `install_common`, `install_graphics`, `install_x86_ld`, `install_user`, `install_readme`; sources `tools/install-tree.sh`: `install_tree`), `image.sh` (`distro_images`: the erofs and ext4 images) |
| `common/` | what every distro image has from a source of its own: `README` (the user's `/home/user/README`, rendered per distro by `install_readme`: `@KEY@` values, `@if DISTRO` ... `@end` blocks) |
| `src/` | programs compiled into the images (`lib/stage.sh`): `glimmer` (`install_common`), which every image gets, and `kw-x86-ld`, the stand-in x86 loaders (`install_x86_ld`) |
| `tools/` | host tools: `mktree.py` (an image's tar stream and id), `erofs-utils.sh` (pinned mkfs.erofs, with `erofs-utils-patches/`), `erofs-trace.py` (the files a traced boot read), `distros-json.mjs` (the index), `distros-check.mjs` (checks the index and the images before a release), `vm-run.ts` (run a command in an image at build time), `graphics-release.py` (picks and unpacks a graphics release); `pins.sh` (erofs-utils, lz4, zstd) |
| `NAME/` | `build.sh`, `pins.sh`, `rootfs/` (files added to the image); Debian: `tools/` (apt-lz4) |

`distros.json` (written by `distros/build.sh distro` and `index`) indexes
the images of the output directory; a release publishes it with them:

```json
{ "distros": [{ "name": "alpine", "file": "alpine.erofs", "size": 4317184, "sha256": "<hex>", "image": "alpine-3.24.4-<hash>" }] }
```

One entry per distro: `NAME.erofs`, or `NAME.ext4` without one; Alpine
first, then by name. `image` is the image id from `NAME.id`. It names no
base bundle, since an image also runs on a newer one (Conventions); an
older release's has the fields `abi` and `base`, which readers ignore.

## Conventions

- `*/rootfs/` are mirror trees: each file at its installed path and name.
  `install_tree` copies one into a staged root without the file's leading
  header (tools/install-tree.sh; [base/README.md](../base/README.md),
  Conventions). Mode: 755 with the x bit, else 644 (umask 022); anything
  else is set by the build script. No heredocs for image content.
- What unkernel adds to an image is named `kw-*` or lives under
  `/usr/lib/kw/`. A distro image may meet a newer base.
- Build scripts are `build.sh`, pins `pins.sh`; pins live next to their
  owner.
- Builds are reproducible: an identical rebuild gives byte-identical
  images, with the same ids.
- An erofs image starts with the distro header (`lib/image.sh`
  `distro_hint`), 128 or 136 bytes at offset 0, before the superblock at
  1024: `KWDISTRO`, version 1, header length, then u64 image size and u64
  `prefetch` (bytes from the start a boot reads; the image size: fetch it
  whole; 0: no hint), the distro name (32 bytes) and the image id (64),
  NUL-padded, little-endian, and in a 136-byte header u64 `background`
  (the end of the warm set; js/core/distro.ts). The SDK fetches
  `[0, prefetch)` ahead when it reads the image over HTTP, and
  `[prefetch, background)` once the guest first reads in it. The image is
  laid out so that a boot's reads are one piece at its front: all inodes
  and directories, then the data of the files a boot to the prompt and a
  first exec reads (found by booting an uncompressed image of the same
  tree as the page boots it, with kwshm and `kw.wayland=1`, `tools/vm-run.ts
  --trace`, the same set in every boot so far),
  then those of the distro's warm set (what the first commands after the
  prompt read, `KW_WARM_SCRIPT` in its build.sh: Debian's apt; the list
  `NAME/warm-files`), both without fragments, then the rest
  (`lib/image.sh`, the patched mkfs.erofs's `--sort=tar --nofrag-first
  --MZ-front`). An image of at most `KW_PREFETCH_WHOLE_MAX` bytes (16 MiB)
  is fetched whole; for a larger one `prefetch` is what a boot of the
  final image reads of that piece, rounded up to 1 MiB, and `background`
  the end of the warm set's data, rounded up to 1 MiB. Recording the lists
  (`KW_DISTRO_TRACE=1`) needs the base bundle and node; without a list the
  image is not ordered, and a larger one gets `prefetch` 0.

## Environment

`KW_BUILD` (output root, default `vendor/build`), `KW_KERNEL`,
`KW_BASE_OUT` and `KW_SDK` (the base bundle and the SDK, above),
`KW_GRAPHICS` (the graphics guest tree, above),
`KW_RELEASE=1` (no lesser image, above),
`KW_DISTRO_OUT` (images and staging trees), `KW_DISTRO_FORMATS` (`erofs
ext4`), `KW_EROFS_COMPRESS`, `KW_EROFS_OPTS`, `KW_EXT4_SLACK`,
`KW_WLANDR=file` (a local wland relay in Debian's image, refused with
`KW_RELEASE=1`), `NAME_TARBALL=file` (another upstream tarball), `KW_DEBIAN_APT_CACHE=0`
(no apt cache in Debian's image, refused with `KW_RELEASE=1`),
`KW_DISTRO_HINT=0` (no distro header, no boot layout), `KW_DISTRO_TRACE=1`
(boot the image here and record `NAME/boot-files` again: what a
boot reads, laid out first in the erofs image; and `warm-files`, where the
distro has a warm set), `KW_PREFETCH_WHOLE_MAX`. A build beside the
main outputs:

```sh
KW_BASE_OUT=/tmp/b kernel/build.sh base
KW_BASE_OUT=/tmp/b KW_DISTRO_OUT=/tmp/d kernel/build.sh distro
node js/cli.ts --kernel /tmp/b/unkernel.wasm --distro /tmp/d/alpine.erofs
UNKERNEL_TEST_BASE_KERNEL=/tmp/b/unkernel.wasm UNKERNEL_TEST_DISTRO_DIR=/tmp/d pnpm test:distro
UNKERNEL_TEST_KERNEL=/tmp/b/unkernel.wasm UNKERNEL_TEST_DISTRO_DIR=/tmp/d pnpm test:api
```

## Adding a distro

1. `NAME/pins.sh`: `NAME_VERSION`, `NAME_URL`, `NAME_SHA256`,
   `NAME_TARBALL_NAME` (NAME upper-case), the upstream root file system
   tarball for arm64 (`[a-z0-9]+` for the name).
2. `NAME/build.sh` (executable): source `lib/env.sh`, `lib/stage.sh`,
   `lib/image.sh` and the pins; `need_base` and `need_graphics`;
   `distro_unpack NAME VAR` (the tree in
   `$stage`, `/usr/lib/kw-distro` written); `install_tree
   "$distros/NAME/rootfs" "$stage"`; `install_graphics "$stage" profile`
   (and `icd` on glibc); end with `distro_images NAME
   "$stage" "$NAME_TARBALL" "NAME-$NAME_VERSION"`, which writes
   `/usr/lib/kw-image` and prints the image id last. It gets `KW_DISTRO`
   and `KW_DISTRO_DIR` from the driver.
3. `NAME/rootfs/`: at least an executable `/sbin/init` (or what it
   links to), or `/usr/local/sbin/kw-init`, which the base execs first
   (where a package manager may replace `/sbin/init`: Debian). The base has mounted `/dev`, `/proc`, `/sys`, `/run`, `/tmp`
   and `/data`; init runs `/usr/lib/kw/rc`, `/usr/lib/kw/welcome` and
   `/usr/lib/kw/net`, keeps `/usr/bin/kwbox tty login` on hvc0 (the console's
   shell, as the image's user) and `/usr/bin/kwbox tty serve` running, and at
   poweroff stops every process and runs `/usr/lib/kw/shutdown` before
   reboot(2) (Debian's `kw-init` is a small example; `poweroff` must work
   for the user, through `sudo -n`). The build gives the image sudo (or a
   `sudo` command) without a password for the user, `install_user` (the
   account, in the distro's audio, video and input groups) and
   `install_readme` (its values for `common/README`), passes
   `"${user_owner[@]}"` to `distro_images`, and makes the distro's
   interactive non-login shells source `/usr/lib/kw/shrc`. The image must
   not carry the kw layer's files.
4. `distros/build.sh distro NAME`, then boot it with `node js/cli.ts --distro
   NAME`; `test/distro.test.ts` lists the distros it runs, and
   `tools/distros-check.mjs` those a release must carry. Once a release
   carries it (distros.json lists every image built), `fetchDistro("NAME")`
   and `npx unkernel --distro NAME` find it.
