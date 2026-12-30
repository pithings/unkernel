// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The files the graphics layer's builds make for its host side (graphics/js), and
// how a host's build gets them: the npm package (build.config.ts) copies them
// next to its web entry, and the page (web/scripts/) serves them. Both loop
// over GX_ARTIFACTS, so neither names a file. An artifact with more than one
// file is served as one directory, since its first file finds the others next
// to itself; one with a single file is served as that file.
//
// What a new artifact still needs by hand: an export in package.json, a
// `new URL("./<file>", import.meta.url)` of each file in the web entry
// (build.config.ts checks it), and its page export in web/src/env.d.ts.

/** An artifact's key: its name in the page's page.json, /_<key>/ on the page's dev server, and kernelPlugin()'s option. */
export type GxKey = "gl" | "vk";

export interface GxArtifact {
	key: GxKey;
	/** What it is, for messages. */
	what: string;
	/** Its files, by the names they are served and published under. The first is the one a host is given the URL of. */
	files: readonly [string, ...string[]];
	/** Where its build leaves them, from the repository's root. */
	dir: string;
	/** The script that builds it, from the repository's root. */
	build: string;
	/** What does not work in a package without it; absent: the package must have it. */
	optional?: string;
	/** The variable that gives the package another build: a directory, or the file of a single-file artifact. */
	packageEnv: string;
	/** The variable that gives the page another build: a directory, or 0 for none. */
	pageEnv: string;
	/** The export of the page's virtual module that holds its URL. */
	pageExport: string;
	/** A page build's name for it, before the content hash. */
	assetName: string;
}

export const GX_ARTIFACTS: readonly GxArtifact[] = [
	{
		// The guest GL renderer: virglrenderer on WebGL2.
		key: "gl",
		what: "GL renderer",
		files: ["virgl.mjs", "virgl.wasm"],
		dir: "vendor/build/gl-wasm",
		build: "graphics/virgl/wasm/build.sh",
		packageEnv: "UNKERNEL_GL",
		pageEnv: "KW_GL",
		pageExport: "glUrl",
		assetName: "virgl",
	},
	{
		// The guest Vulkan renderer's SPIR-V to WGSL translator.
		key: "vk",
		what: "Vulkan translator",
		files: ["kwvk-naga.wasm"],
		dir: "vendor/build/vk",
		build: "graphics/kwvk/naga/build.sh",
		optional: "createKernel({ vk }) fails at the guest's first Vulkan instance",
		packageEnv: "UNKERNEL_VK",
		pageEnv: "KW_VK",
		pageExport: "vkShaderUrl",
		assetName: "kwvk-naga",
	},
];

/**
 * The host modules that run beside the page's canvas and devices, from the
 * repository's root: a kernel worker's bundle must hold none of them.
 */
export const GX_OWNER_MODULES: readonly string[] = ["graphics/js/gx.ts", "graphics/js/gl.ts", "graphics/js/vk.ts", "graphics/js/va.ts"];

/** Why `bytes` cannot be file `name` of `a`, or null: a .wasm is a wasm module, a .mjs finds the artifact's other files next to itself. */
export function gxFileProblem(a: GxArtifact, name: string, bytes: Uint8Array): string | null {
	if (name.endsWith(".wasm")) return bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d ? null : "not a wasm module";
	const code = new TextDecoder().decode(bytes);
	const lost = a.files.find((f) => f !== name && !code.includes(`new URL("${f}",import.meta.url)`));
	return lost ? `not the ES module build of the ${a.what} (it does not locate ${lost} next to itself; ${a.build})` : null;
}
