# graphics

The graphics layer: guest GL, Vulkan and VA-API, each a guest driver, a
link and a host renderer. The repository's [AGENTS.md](../AGENTS.md)
applies here too. `.agents/` has one file per API; in them a path is
relative to this directory (`vk/icd`, `js/gl.ts`), and one outside it
starts with `../` (`../js/core/gx.ts`, `../.agents/js.md`).

| File | Covers |
| --- | --- |
| [.agents/gl.md](.agents/gl.md) | guest GL through virgl on WebGL2 (`gl/`): plan, measurements, headless tests |
| [.agents/vk.md](.agents/vk.md) | guest Vulkan on WebGPU (kwvk, `vk/`): the ICD, the host renderer, the SPIR-V translator, the relay and headless tests |
| [.agents/va.md](.agents/va.md) | guest VA-API on WebCodecs (kwva, `va/`): the libva driver, the host decoder and its codecs, zero-copy output, the relay and headless tests |

`js/` is the host side behind one entry (`js/index.ts`) and a contract
with its embedder (`js/host.ts`), `guest/` stages the guest's files,
`artifacts.ts` lists the host artifacts, `release.sh` packs and publishes
them, `test/` holds the checks.
