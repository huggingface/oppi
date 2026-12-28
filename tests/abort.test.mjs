import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "oppi-abort-"));
const outputDir = join(dir, "output");
process.env.OPPI_OUTPUT_DIR = outputDir;
const { default: oppi } = await import("../extension/oppi.ts");

const tools = {};
oppi({ registerTool(tool) { tools[tool.name] = tool; }, on() {} });
after(() => rmSync(dir, { recursive: true, force: true }));

test("bash does not run a command when the signal is already aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await tools.bash.execute(
		"pre-aborted",
		{ command: "touch pre-aborted-ran", timeout: 3 },
		controller.signal,
		undefined,
		{ cwd: dir },
	);
	assert.equal(existsSync(join(dir, "pre-aborted-ran")), false);
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /\[command aborted\]/);
	assert.equal(result.details.timedOut, false);
	assert.deepEqual(existsSync(outputDir) ? readdirSync(outputDir) : [], []);
});

test("bash still stops a command aborted while it is running", async () => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 200);
	try {
		const result = await tools.bash.execute(
			"running",
			{ command: "sleep 10", timeout: 5 },
			controller.signal,
			undefined,
			{ cwd: dir },
		);
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /\[command aborted\]/);
	} finally {
		clearTimeout(timer);
	}
});

test("bash runs normally with a signal that is not aborted", async () => {
	const result = await tools.bash.execute(
		"normal",
		{ command: "echo hello", timeout: 3 },
		new AbortController().signal,
		undefined,
		{ cwd: dir },
	);
	assert.equal(result.isError, false);
	assert.equal(result.content[0].text, "hello");
});
