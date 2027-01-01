# kernel

Linux built as one wasm module: the patch series on the kernel tree, the
build of both kernels and the bundle, and the kernel's own release. The
repository's [AGENTS.md](../AGENTS.md) applies here too. `.agents/` has
the kernel's files; in them a path is relative to this directory
(`patches/linux/`, `tools/bundle.mjs`), and one outside it starts with
`../` (`../js/core/kernel.ts`, `../.agents/js.md`). A path of the Linux
tree is relative to that tree (`arch/wasm/mm/tlb.c`, `kernel/signal.c`).
The files of `.agents/` name each other relative to it (`kernel.md`,
`kernel/smp.md`). Their commands are run in this directory, `zig build`
in `../kwemu/`.

| File | Covers |
| --- | --- |
| [.agents/kernel.md](.agents/kernel.md) | kernel tree and patch workflow, `kw_emu.h` contract, memory model, JSPI, host imports, IRQs, arm64 user ABI, the two builds and two kernels |
| [.agents/kernel/smp.md](.agents/kernel/smp.md) | the SMP build: model, moving tasks, IPIs, MM, waiting for another CPU, devices, costs |
| [.agents/kernel/parking.md](.agents/kernel/parking.md) | parking every task, snapshots and restore, on UP and on SMP |
| [.agents/kernel/devices.md](.agents/kernel/devices.md) | console, kwblk, kwnet, kwfb, kwinput, kwsnd, kwcam, kwvsock, kwshm, kwvirtio and virtio-gpu, kwserial, kwbt, kwusb, 9p |
| [.agents/kernel/config.md](.agents/kernel/config.md) | `kw_defconfig` rules, what is on and off, measured options |
| [.agents/kernel/tests.md](.agents/kernel/tests.md) | kwtest and abitest coverage, other checks, debugging |
| [.agents/kernel/guest.md](.agents/kernel/guest.md) | the base initramfs and its shell, the kw layer, the Alpine and Debian images, guest tools and shims |

`build.sh` has every kernel-side build step, `release.sh` builds, tests
and publishes the kernels on their own with the kwemu release pinned in
`kwemu.pin`, `patches/` holds the kernel series (`patches/linux/`) and the
wasm-ld patches (`patches/llvm/`), `tools/` the bundle and patch tools and
Kbuild's toolchain wrapper. The kernel tree itself is
`../vendor/src/linux-wasm-kernel`: change it there and export with
`./build.sh patches`, never by editing `patches/linux/`
(.agents/kernel.md, Tree and patch workflow).

## Building and testing

In this directory:

```sh
./build.sh kernel     # the UP kernel, refreshes the bundle: the quick loop
./build.sh smp        # the SMP kernel, adds its patch to the bundle
./build.sh patches    # export the kernel tree's commits to patches/linux/
```

README.md lists the build steps and how to run a kernel;
../.agents/testing.md has the checks per area.
