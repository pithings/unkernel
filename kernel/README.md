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

### Try an external CPU compiler

By default both kernels use this checkout's kwemu. To test a different
compiler, set `KWEMU_PAIR` to a trusted local build directory with these
three files:

- `include/kw_emu.h` identical to this checkout's contract
- `up/lib/libkwemu.a` for one CPU
- `smp/lib/libkwemu.a` built with wasm atomics

The [UnoARM adapter](https://github.com/yuanhao/unoarm/tree/v0.1.0/compat/abi9)
compiles its integer optimizations into a staged copy of this checkout's
ABI 9 CPU. Check out UnoARM alongside unkernel and review its build script.
Run the following from the unkernel root after setting up its build tools.
Use a fresh directory for each experiment.

```sh
(
  export KW_BUILD="$PWD/vendor/build-unoarm"
  export KW_BASE_OUT="$KW_BUILD/base" KWEMU_PAIR="$KW_BUILD/cpu"
  sh ../unoarm/scripts/build-abi9.sh --test "$PWD" "$KWEMU_PAIR"
  kernel/build.sh kernel
  kernel/build.sh smp
  KW_SMP=1 kernel/build.sh base
  node js/cli.ts --kernel "$KW_BASE_OUT/unkernel.wasm" --distro none --append "console=hvc0 rdinit=/usr/bin/kwtest"
  node js/cli.ts --kernel "$KW_BASE_OUT/unkernel.wasm" --distro none --cpus 2 --append "console=hvc0 rdinit=/usr/bin/kwtest"
)
```

The pair contributes both archive digests to the kernel build ID. Rebuild
both kernels after changing either library so the bundle can pair their
banners. Leave `KBUILD_BUILD_VERSION` unset for this check. Header and
archive checks catch packaging mistakes. Only use code you trust and test
both kernels before using them with guest data. The boot-time ABI check
still applies.

`KWEMU_PAIR` is separate from the single-library overrides `KWEMU` and
`KWEMU_SMP`. It requires JIT-enabled builds and excludes the stats variant.
Run `bash test/kwemu-pair.sh` to check selection and build ID inputs
without a kernel build.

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
