# kernel/

Linux 7.4 built as one wasm module (`arch/wasm`, grown from Joel Severin's
linux-wasm port), with the kwemu aarch64 CPU (`src/`, contract in
`include/kw_emu.h`) linked in to run unmodified aarch64 user space, and the
bundle that carries it with the base initramfs (the guest side is in the
top-level `guest/`, its README.md). The overview is the top-level README.md; the
reference for changing anything here is in `.agents/` (start at
[.agents/kernel.md](../.agents/kernel.md)).

| Path | What |
| --- | --- |
| `build.sh` | every kernel-side build step (below) |
| `patches/linux/` | the kernel series on Linux v7.4 (`87b69755cfd`), applied as branch `kw-arm64-user` in `vendor/src/linux-wasm-kernel` (.agents/kernel.md, Tree and patch workflow); `arch-wasm/` in it has `arch/wasm`, one patch per area |
| `patches/llvm/` | the wasm-ld patches (.agents/toolchain.md) |
| `tools/` | `bundle.mjs` (the bundle), `kwdiff.mjs` (the UP-to-SMP patch), `kwsparse.mjs`, `fake-llvm/` (Kbuild's toolchain wrapper), `env.sh` (host tools and the build helpers) |

## Build

`./setup.sh` (repository root) checks the prerequisites and runs `zig
build` and `kernel/build.sh all`. Steps, each on its own:

| Step | Output |
| --- | --- |
| `toolchain` | `wasm-ld` from LLVM 22.1.8 with `patches/llvm/` (clang 22 comes from the system; .agents/toolchain.md) |
| `binaryen` | Binaryen 134.a in `vendor/toolchain/binaryen` (`lower` fetches it if needed) |
| `kernel` | the UP kernel `vendor/build/kernel/vmlinux` (wasm64) with kwemu from `zig-out/lib/libkwemu.a`, then `lower` and the bundle; the quick loop |
| `smp` | the SMP kernel in `vendor/build/kernel-smp`, then the bundle with its patch |
| `lower` | `vmlinux32.wasm`, the 32-bit-memory build every host runs |
| `datadisk` | `vendor/build/disk/kwdata.kwsparse.gz`, the data disk template |
| `base` | the base initramfs `vendor/build/initramfs/base.cpio` and `base-test.cpio` (`guest/build.sh base`) and the bundle `vendor/build/bundle/unkernel.wasm` (kernel, base initramfs, command line, template, SMP patch), also copied to `web/kernel/`; `KW_BASE_OUT=dir` writes all three to dir and copies nothing |
| `distro [NAME...]` | the distro images `vendor/build/distro/NAME.{erofs,ext4}`, their ids `NAME.id` and the index `distros.json` (`guest/build.sh distro`) |
| `all` | all of the above |
| `stats` | `vendor/build/bundle/unkernel-stats.wasm`, kwemu with exit counters (`--stats`; not in `all`) |

`kernel`, `smp`, `lower` and `datadisk` refresh the bundle when
`base.cpio` exists, and `distros.json` (its ABI and base id) when there are
images. `KSRC`, `KOUT`, `KOUT_SMP` and `KW_BUILD` build another tree or into
another output root; the header of `build.sh` lists every variable.
Downloads are pinned (`build.sh`, `tools/env.sh`, `guest/**/pins.sh`).

## Optional UnARM CPU

An ordinary build uses this checkout's kwemu. To compare it with
[UnARM v0.2.0](https://github.com/yuanhao/unarm/releases/tag/v0.2.0),
build a separate pair of single-CPU and SMP libraries. UnARM optimizes
eligible ARM64 instruction sequences for the Wasm JIT. Its adapter
retains kwemu's decoder, interpreter, memory model and fault handling.

The adapter patches CPU internals. The helper takes its matching kwemu
revision from this repository's Git history and requires an identical
`include/kw_emu.h` (ABI 9). Changes to kwemu after that revision only
apply to the default build. The standalone UnARM SDK uses ABI 7.

From the repository root with the usual build tools and Zig 0.16.0:

```sh
(
  set -e
  export KW_BUILD="$PWD/vendor/build-unarm"
  export KW_BASE_OUT="$KW_BUILD/base" KWEMU_PAIR="$KW_BUILD/cpu"
  mkdir -p "$KW_BUILD"
  curl -fL https://github.com/yuanhao/unarm/releases/download/v0.2.0/unarm-0.2.0-source.tar.gz -o "$KW_BUILD/source.tar.gz"
  kernel/tools/unarm.sh "$KW_BUILD/source.tar.gz" "$KWEMU_PAIR"
  kernel/build.sh kernel
  kernel/build.sh smp
  KW_SMP=1 kernel/build.sh base
  for n in 1 2; do
    node js/cli.ts --kernel "$KW_BASE_OUT/unkernel.wasm" --distro none --cpus "$n" --append "console=hvc0 rdinit=/usr/bin/kwtest"
  done
)
```

The helper checks the release SHA-256 before extraction, builds both
archives and tests them against the reference interpreter. Use a fresh
output directory. A shallow clone may need to fetch the CPU revision
named by the helper. Add `--test` before the archive to run the staged
CPU suite too. Set `QEMU_AARCH64` and `WASM_OPT` for the differential
and memory32 checks.

`KWEMU_PAIR` takes a trusted directory containing `include/kw_emu.h`,
`up/lib/libkwemu.a` and `smp/lib/libkwemu.a` (with Wasm atomics).
It conflicts with `KWEMU`, `KWEMU_SMP`, stats and `KWEMU_JIT=0`.
Both archive digests enter the build ID so a change to either requires
rebuilding both kernels. Leave `KBUILD_BUILD_VERSION` unset for this
check. Run `bash test/kwemu-pair.sh` to test selection without Linux.

## Run

```sh
node js/cli.ts                                                    # Alpine on the bundle; Ctrl-] quits; --help lists options
node js/cli.ts --distro debian                                    # Debian; --distro none: the base shell
node js/cli.ts --append "console=hvc0 rdinit=/usr/bin/kwtest"     # kernel tests as /init (no distro)
node js/cli.ts --cpus 2 --append "console=hvc0 rdinit=/usr/bin/kwtest"   # the same on the SMP kernel
node js/cli.ts --kernel vendor/build/kernel/vmlinux --append "console=hvc0 rdinit=/usr/bin/kwtest"   # the wasm64 build (with base.cpio)
node js/cli.ts --data /tmp/kwdata.img                             # with the data disk at /data (changes persist)
```

Which tests to run for a change: .agents/testing.md.
