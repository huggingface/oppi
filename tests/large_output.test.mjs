// Requires Node.js >= 22.15 and dependencies installed with: cd lock && npm ci --ignore-scripts
// usage: node --test tests/large_output.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "oppi-large-output-"));
process.env.OPPI_OUTPUT_DIR = dir;
process.env.OPPI_MAX_OUTPUT_CHARS = "300";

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
	delete process.env.OPPI_MAX_OUTPUT_CHARS;
	rmSync(dir, { recursive: true, force: true });
});

test("bash previews very large output from a bounded head and tail read", async () => {
	const script =
		'console.log("HEAD-MARKER");' +
		'for (let i = 0; i < 5000; i++) console.log("x".repeat(50));' +
		'console.log("TAIL-MARKER")';
	const command = `'${process.execPath}' -e '${script}'`;
	const result = await bash.execute("test", { command }, undefined, undefined, { cwd: dir });
	const text = result.content[0].text;
	assert.equal(result.isError, false, text);
	assert.match(text, /HEAD-MARKER/);
	assert.match(text, /TAIL-MARKER/);
	// The preview is built from bounded head/tail segments, so the marker
	// reports omitted bytes rather than exact line counts it never read.
	assert.match(text, /bytes omitted from this preview/);
	assert.ok(text.length < 2000, `preview should stay bounded, got ${text.length} chars`);
	assert.ok(result.details.fullOutputPath, "full output path is reported");
	assert.ok(existsSync(result.details.fullOutputPath), "full output file exists");
	assert.ok(statSync(result.details.fullOutputPath).size > 200_000, "full output file keeps everything");
});
