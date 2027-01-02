# kwemu

The software CPU, in Zig, linked into the kernel: an AArch64 and an x86
front end on an ISA-neutral MMU, block cache and JIT core. The
repository's [AGENTS.md](../AGENTS.md) applies here too. `.agents/` has
one file per area; in them and in `test/x64-audit.md` a path is relative
to this directory (`a64/jit/emit.zig`, `test/a64-test.mjs`), and one
outside it starts with `../` (`../js/core/jit.ts`,
`../kernel/.agents/kernel.md`). The files of `.agents/` name each other relative
to it (`kwemu.md`, `a64/jit.md`).

| File | Covers |
| --- | --- |
| [.agents/kwemu.md](.agents/kwemu.md) | the ISA-neutral core: MMU and TLBs, block cache, JIT core (regions, invariants, SMP, compile window, host contract), softfloat, measuring, rejected designs |
| [.agents/a64.md](.agents/a64.md) | the AArch64 CPU (`a64/`): layout, group-file conventions, adding instructions, tests; `.agents/a64/` holds instruction semantics and the coverage tool (`isa.md`), the decoded-op tier (`tier.md`), the JIT (`jit.md`), numbers, rejected designs and levers (`performance.md`) |
| [.agents/x64.md](.agents/x64.md) | x86-64 and i386 guest binaries: the native x86 front end (`x64/`) and the kernel's x86-64 and i386 tasks, the images' x86 libraries on first use, what runs, measurements, references |

`a64/` and `x64/` are the front ends, `emu/` the core and the test
harnesses, `cpu/` shared types and the softfloat, `libkwemu.zig` the
library's root. `include/kw_emu.h` is the contract with the kernel: bump
`KW_ABI_VERSION` on any layout or semantic change (../kernel/.agents/kernel.md).
`test/` holds the test runners, the JIT's test host, the benchmark and the
guest programs (`test/guest/`); what needs a built kernel is in `../test/`.

## Building and testing

In this directory, with Zig 0.16 (../.agents/toolchain.md):

```sh
zig build             # the libraries, harnesses, tools and A64 guests, in zig-out/
zig build test        # A64 unit tests and guests against qemu-aarch64
zig build test-x64    # x86 unit tests and guests against this x86 machine's CPU
```

`../kernel/build.sh kernel` builds kwemu itself and links it into the
kernel. ../.agents/testing.md has the checks per area.
`zig build test-x64-jit` runs the Wasm x86 unit tests alone, side by side,
in the module formats of `-Dkwemu-x64-formats` (`all`, or a comma list of
`plain`, `chain`, `loop`, `v2`, `v2-notail`).
`../.github/workflows/kwemu.yml` runs `zig build test`, also with
`-Dkwemu-atomics=true` and with `-Dkwemu-x86=false`, and `zig build
test-x64` with one job per format, for a kwemu release (the formats the
SDK's hosts use, chain and loop) and by hand (all of them), not on pushes
or pull requests.

`release.sh` builds the libraries a kernel links, compares a second build,
and publishes them as the GitHub release `kwemu-v<version>` (a
kernel release links the newest one); `../.github/workflows/release.yml` runs it, by hand from main.
