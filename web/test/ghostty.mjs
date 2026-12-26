// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
// Browser scenarios for the terminal integration, run by headless.mjs.
import assert from "node:assert/strict";
import { PROMPT } from "./lib.mjs";

function shell(page, n, command) {
	return page.evaluate(`KW.windows.send(${n}, ${JSON.stringify(command + "\r")})`);
}

// Read from the pty as a script so the shell's interactive line editor cannot consume test input.
async function openShell(page) {
	await page.evaluate(`KW.windows.open({ file: "/bin/sh", args: ["-c", "echo tty-ready; exec sh /dev/stdin"] })`);
	await page.waitFor("/^tty-ready$/m.test(KW.windows.text(1))", "second shell ready");
}

const copyCommand = (text) => `printf '\\033]52;c;${Buffer.from(text).toString("base64")}\\007'`;
const copyOffer = "document.querySelector('#toast[data-show] #toast-action')?.textContent === 'Copy'";

// Keep the test independent of the system clipboard. The page and the guest still
// use the normal OSC 52 path, including the browser's Copy button.
async function watchCopies(page) {
	await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `
		window.copies = [];
		navigator.clipboard.writeText = async text => {
			if (window.refuseCopy) {
				window.refusedText = text;
				throw new DOMException('User activation required', 'NotAllowedError');
			}
			copies.push(text);
		};
		window.copyOffers = new Set();
		new MutationObserver(() => {
			if (${copyOffer}) copyOffers.add(document.querySelector('#toast span').textContent);
		}).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-show'] });
	` });
}

export function ghosttyScenarios(base) {
	const url = base + "?distro=alpine&data=0&wisp=0&gl=0&mem=256";
	async function boot(page) {
		await page.emulate({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		await page.goto(url);
		await page.waitScreen(PROMPT, "Alpine shell");
	}

	return {
		async "term-copy"(page) {
			await watchCopies(page);
			await boot(page);
			await page.click("#term");
			await shell(page, 0, copyCommand("console"));
			await page.waitFor("copies.includes('console')", "focused console copied after a click");
			await openShell(page);
			await page.click("#term-tab-0");
			await shell(page, 1, copyCommand("second shell"));
			await page.waitFor(copyOffer, "background terminal offered Copy");
			assert.deepEqual(await page.evaluate("copies"), ["console"]);
			await page.click("#toast-action");
			assert.deepEqual(await page.evaluate("copies"), ["console", "second shell"]);

			await page.click("#term");
			await page.evaluate("window.refuseCopy = true");
			await shell(page, 0, copyCommand("retry"));
			await page.waitFor(copyOffer, "Copy offered after browser refusal");
			assert.equal(await page.evaluate("window.refusedText"), "retry");
			await page.evaluate("window.refuseCopy = false");
			await page.click("#toast-action");
			assert.deepEqual(await page.evaluate("copies"), ["console", "second shell", "retry"]);

			// Returning focus or dispatching a click from script cannot renew permission.
			await page.click("#term");
			await page.evaluate(`(() => {
				document.activeElement.blur();
				KW.term.focus();
				document.getElementById("term").click();
			})()`);
			await page.waitFor("document.getElementById('term').contains(document.activeElement)", "console refocused");
			await shell(page, 0, copyCommand("refocused"));
			await page.waitFor(copyOffer, "refocused console needs a fresh gesture");
			assert.deepEqual(await page.evaluate("copies"), ["console", "second shell", "retry"]);
		},

		async "term-copy-resume"(page) {
			await watchCopies(page);
			await boot(page);
			await openShell(page);
			// Make the saved copy fall beyond kwtty's first 16 KiB DATA frame.
			await shell(page, 1, "printf '%18000s\\n' x");
			for (const n of [0, 1]) {
				await shell(page, n, `kept=tty${n}; ${copyCommand("old tty " + n)}; echo saved-$kept`);
				await page.waitFor(`/^saved-tty${n}$/m.test(KW.windows.text(${n}))`, "shell variable set");
				await page.waitFor(`copyOffers.size === ${n + 1}`, "copy offered before suspend");
			}
			// Probe the same guest and SDK as the window without consuming that window's PTY.
			const probeId = await page.evaluate("(async () => (await KW.vm.spawn('/bin/sh', [], { detachable: true })).sessionId)()");
			await page.evaluate("KW.suspend()");
			await boot(page);
			await page.waitFor("KW.windows.list().some(t => t.n === 1 && t.state === 'open')", "second shell reattached");
			for (const n of [0, 1]) {
				await page.waitFor(`/^saved-tty${n}$/m.test(KW.windows.text(${n}))`, "saved screen restored");
				await shell(page, n, "echo restored-$kept");
				await page.waitFor(`/^restored-tty${n}$/m.test(KW.windows.text(${n}))`, "original shell resumed");
			}
			assert.deepEqual(await page.evaluate("copies"), [], "replayed output wrote to clipboard");
			assert.deepEqual(await page.evaluate("[...copyOffers]"), [], "replayed output offered Copy");
			// A console's saved screen always has a known end, including with older guests.
			await shell(page, 0, copyCommand("old tty 0"));
			await page.waitFor(copyOffer, "fresh console copy offered after resume");
			await page.click("#toast-action");
			assert.deepEqual(await page.evaluate("copies"), ["old tty 0"]);
			const hasHistoryCount = await page.evaluate(`(async () => {
				const probe = await KW.vm.attach(${JSON.stringify(probeId)});
				const hasCount = typeof probe.replayBytes === 'number';
				await probe.close();
				return hasCount;
			})()`);
			await shell(page, 1, copyCommand("old tty 1") + "; echo copy-checked");
			await page.waitFor("/^copy-checked$/m.test(KW.windows.text(1))", "reattached shell handled the copy");
			if (hasHistoryCount) {
				await page.waitFor(copyOffer, "fresh copy offered from the reattached shell");
				await page.click("#toast-action");
				assert.deepEqual(await page.evaluate("copies"), ["old tty 0", "old tty 1"]);
			} else {
				assert.equal(await page.evaluate(copyOffer), false, "no copy from an unmarked history stream");
				assert.deepEqual(await page.evaluate("copies"), ["old tty 0"]);
			}
		},

		async "term-fallback"(page) {
			await page.send("Network.enable");
			await page.send("Network.setBlockedURLs", { urls: ["*ghostty-vt*.wasm*"] });
			await boot(page);
			await page.waitFor("document.querySelector('#toast[data-show]')?.textContent.includes('basic emulation')", "fallback notice");
			assert.equal((await page.run("echo $((6*7))")).out, "42");
			await openShell(page);
			await shell(page, 1, "echo shell-$((6*7))");
			await page.waitFor("/^shell-42$/m.test(KW.windows.text(1))", "second terminal works on fallback");
		},
	};
}
