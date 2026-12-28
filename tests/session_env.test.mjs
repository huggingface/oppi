// Requires Node.js >= 22.15 and dependencies installed with: cd lock && npm ci --ignore-scripts
// usage: node --test tests/session_env.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const names = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
const saved = Object.fromEntries([...names, "OPPI_TEST_UNRELATED"].map((name) => [name, process.env[name]]));
const dir = mkdtempSync(join(tmpdir(), "oppi-session-env-"));
process.env.OPPI_OUTPUT_DIR = dir;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-coding-agent" || specifier === "typebox") {
			return nextResolve(specifier, { ...context, parentURL: new URL("../lock/package.json", import.meta.url).href });
		}
		return nextResolve(specifier, context);
	},
});
const { default: oppi } = await import("../extension/oppi.ts");

let bash;
before(() => {
	oppi({
		registerTool(tool) {
			if (tool.name === "bash") bash = tool;
		},
		on() {},
	});
});
after(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

const quote = (s) => "'" + s.replaceAll("'", "'\''") + "'";
const script =
	"console.log(JSON.stringify(Object.fromEntries(" +
	JSON.stringify([...names, "OPPI_TEST_UNRELATED"]) +
	".map((name) => [name, process.env[name] ?? null]))))";
const command = quote(process.execPath) + " -e " + quote(script);

async function run(ctx) {
	const result = await bash.execute("test", { command }, undefined, undefined, { cwd: dir, ...ctx });
	assert.equal(result.isError, false, result.content[0].text);
	return JSON.parse(result.content[0].text);
}

const context = (id, file, provider, model, thinkingLevel) => ({
	sessionManager: { getSessionId: () => id, getSessionFile: () => file },
	model: provider === undefined ? undefined : { provider, id: model },
	thinkingLevel,
});

test("bash receives the current session environment on every call", async () => {
	process.env.OPPI_TEST_UNRELATED = "preserved";
	const ctx = context("session-1", "/tmp/session-1.jsonl", "provider-1", "model-1", "high");
	assert.deepEqual(await run(ctx), {
		PI_SESSION_ID: "session-1",
		PI_SESSION_FILE: "/tmp/session-1.jsonl",
		PI_PROVIDER: "provider-1",
		PI_MODEL: "model-1",
		PI_REASONING_LEVEL: "high",
		OPPI_TEST_UNRELATED: "preserved",
	});

	ctx.model = { provider: "provider-2", id: "model-2" };
	ctx.thinkingLevel = "off";
	assert.deepEqual(await run(ctx), {
		PI_SESSION_ID: "session-1",
		PI_SESSION_FILE: "/tmp/session-1.jsonl",
		PI_PROVIDER: "provider-2",
		PI_MODEL: "model-2",
		PI_REASONING_LEVEL: "off",
		OPPI_TEST_UNRELATED: "preserved",
	});
});

test("bash drops inherited session variables that the current session does not have", async () => {
	for (const name of names) process.env[name] = "parent";
	process.env.OPPI_TEST_UNRELATED = "preserved";
	assert.deepEqual(await run(context("child", undefined, undefined, undefined, undefined)), {
		PI_SESSION_ID: "child",
		PI_SESSION_FILE: null,
		PI_PROVIDER: null,
		PI_MODEL: null,
		PI_REASONING_LEVEL: null,
		OPPI_TEST_UNRELATED: "preserved",
	});
	for (const name of names) assert.equal(process.env[name], "parent");
});

test("bash reports a long run that rounds up to a whole minute as the next minute", async () => {
	const realNow = Date.now;
	try {
		for (const [elapsedMs, expected] of [
			[59960, "[took 1m00s]"],
			[119996, "[took 2m00s]"],
			[120600, "[took 2m01s]"],
		]) {
			let calls = 0;
			Date.now = () => (calls++ === 0 ? 1000 : 1000 + elapsedMs);
			const result = await bash.execute("test", { command: "true" }, undefined, undefined, { cwd: dir });
			assert.equal(result.isError, false, result.content[0].text);
			assert.ok(result.content[0].text.endsWith(expected), result.content[0].text);
		}
	} finally {
		Date.now = realNow;
	}
});
