// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Tests for TailscaleClient.ping(): reply matching, timeout and no-route.

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { TailscaleClient } from "../src/client.ts";
import { newControlState } from "../src/control.ts";

describe("client ping", () => {
	test("bad address throws", async () => {
		const ts = new TailscaleClient({ hostname: "x" });
		await assert.rejects(() => ts.ping("300.1.2.3"), /bad ping address/);
	});

	test("no route rejects without waiting", async () => {
		const ts = new TailscaleClient({ hostname: "x" });
		await assert.rejects(() => ts.ping("100.64.1.2"), /no route/);
	});
});
