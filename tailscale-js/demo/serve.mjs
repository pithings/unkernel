// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
//
// Zero-dependency static server for demo/dist, for local dev.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.env.PORT || 8788);
const types = {
	".html": "text/html",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".map": "application/json",
	".css": "text/css",
	".wasm": "application/wasm",
	".diff": "text/plain; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

/** Does `header` list `coding` with a non-zero q-value? */
function accepts(header, coding) {
	let best = -1;
	for (const part of header.split(",")) {
		const [name, ...params] = part.trim().toLowerCase().split(";");
		if (name !== coding) continue;
		let q = 1;
		for (const param of params) {
			const [key, value] = param.trim().split("=");
			if (key === "q") q = Number(value);
		}
		best = Number.isFinite(q) ? q : 0;
	}
	return best > 0;
}

const server = createServer(async (req, res) => {
	if (req.method !== "GET" && req.method !== "HEAD") {
		res.writeHead(405, { allow: "GET, HEAD" }); res.end("method not allowed"); return;
	}
	let url;
	try {
		url = decodeURIComponent((req.url || "/").split("?")[0]);
	} catch {
		res.writeHead(400); res.end("bad request"); return;
	}
	const path = resolve(root, "." + (url === "/" ? "/index.html" : url));
	if (path !== root && !path.startsWith(root + sep)) {
		res.writeHead(404); res.end("not found"); return;
	}
	// The ssh-rs build script pre-compresses the wasm; pick the best encoding
	// the client accepts.
	const encodingHeader = String(req.headers["accept-encoding"] || "");
	const candidates = [];
	if (accepts(encodingHeader, "br")) candidates.push([path + ".br", "br"]);
	if (accepts(encodingHeader, "gzip")) candidates.push([path + ".gz", "gzip"]);
	candidates.push([path, null]);
	let selected = null;
	for (const [candidate, candidateEncoding] of candidates) {
		try {
			const info = await stat(candidate);
			if (!info.isFile()) continue;
			selected = [candidate, candidateEncoding];
			break;
		} catch {
			// try the next encoding (or the raw file)
		}
	}
	if (!selected) {
		res.writeHead(404); res.end("not found"); return;
	}
	const [file, encoding] = selected;
	const headers = { "content-type": types[extname(path)] || "application/octet-stream", "cache-control": "no-store" };
	if (encoding) {
		headers["content-encoding"] = encoding;
	}
	headers.vary = "accept-encoding";
	res.writeHead(200, headers);
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	const stream = createReadStream(file);
	stream.on("error", () => res.destroy());
	stream.pipe(res);
});

server.on("error", (error) => {
	console.error(`demo server: ${error.message}`);
	process.exitCode = 1;
});
server.listen(port, () => console.log(`demo on http://localhost:${port}/`));
