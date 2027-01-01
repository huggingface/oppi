// Requires Node.js >= 22.15 and: cd lock && npm ci --ignore-scripts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

const cwd = process.cwd();
const outputDir = process.env.OPPI_OUTPUT_DIR;
const dir = mkdtempSync(join(tmpdir(), "oppi-unicode-"));
writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
process.chdir(dir);
after(() => {
	process.chdir(cwd);
	if (outputDir === undefined) delete process.env.OPPI_OUTPUT_DIR;
	else process.env.OPPI_OUTPUT_DIR = outputDir;
	assert.equal(dirname(dir), tmpdir());
	assert.ok(basename(dir).startsWith("oppi-unicode-"));
	rmSync(dir, { recursive: true, force: true });
});

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-coding-agent" || specifier === "typebox") {
			return nextResolve(specifier, { ...context, parentURL: new URL("../lock/package.json", import.meta.url).href });
		}
		return nextResolve(specifier, context);
	},
});

const patch = readFileSync(new URL("../integrations/hlb/oppi.patch", import.meta.url), "utf8");
const section = patch.split("diff --git a/hlb/data/oppi.ts b/hlb/data/oppi.ts\n")[1]?.split("\ndiff --git ")[0];
assert.ok(section, "the HLB patch contains the extension");
const lines = section.split("\n");
const hunk = lines.findIndex((line) => line.startsWith("@@ "));
const added = lines.slice(hunk + 1).filter((line) => line.startsWith("+")).map((line) => line.slice(1));
assert.equal(added.length, Number(lines[hunk].match(/\+1,(\d+)/)[1]));
const hlbPath = join(dir, "hlb-oppi.ts");
writeFileSync(hlbPath, added.join("\n") + "\n");

const rocket = "\u{1f680}";
const payload = "a".repeat(3999) + rocket + "bb" + rocket + "c".repeat(7999);
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const command = quote(process.execPath.replaceAll("\\", "/")) + " -e " + quote(
	"process.stdout.write('a'.repeat(3999)+String.fromCodePoint(0x1f680)+'bb'+String.fromCodePoint(0x1f680)+'c'.repeat(7999))",
);

for (const [name, url] of [
	["main", new URL("../extension/oppi.ts", import.meta.url)],
	["HLB", pathToFileURL(hlbPath)],
]) {
	const logs = join(dir, name);
	mkdirSync(logs);
	process.env.OPPI_OUTPUT_DIR = logs;
	const extension = await import(url.href);
	const tools = new Map();
	extension.default({ registerTool(tool) { tools.set(tool.name, tool); }, on() {} });

	test(`${name}: middle truncation keeps complete surrogate pairs`, () => {
		for (const [input, head, tail, omitted] of [
			[payload, "a".repeat(3999), "c".repeat(7999), 6],
			["a".repeat(3999) + rocket + "c".repeat(9000), "a".repeat(3999), "c".repeat(8000), 1002],
			["a".repeat(6000) + rocket + "c".repeat(7999), "a".repeat(4000), "c".repeat(7999), 2002],
		]) {
			assert.equal(input.isWellFormed(), true);
			const result = extension.truncateMiddle(input, 12000);
			assert.equal(result.truncated, true);
			assert.equal(result.text.isWellFormed(), true);
			assert.ok(result.text.startsWith(head + "\n"));
			assert.ok(result.text.endsWith(tail));
			assert.ok(result.text.includes(`[... ${omitted} chars omitted `));
		}
	});

	test(`${name}: ordinary boundaries and tiny Unicode limits remain accurate`, () => {
		assert.deepEqual(extension.truncateMiddle("ab" + rocket, 4), { text: "ab" + rocket, truncated: false });
		assert.equal(extension.truncateMiddle("abcdefghijklmnop", 12).text,
			"abcd\n[... 4 chars omitted (lines 1-1 of 1). ...]\nijklmnop");
		assert.equal(extension.truncateMiddle("line1\nline2\nline3\nline4\nline5\n", 18).text,
			"line1\n[... 18 chars omitted (lines 2-4 of 5). ...]\nline5\n");
		const tiny = extension.truncateMiddle(rocket, 1);
		assert.equal(tiny.text.isWellFormed(), true);
		assert.ok(tiny.text.includes("2 chars omitted (lines 1-1 of 1)"));
	});

	test(`${name}: registered bash returns valid text and preserves the full output`, async () => {
		const result = await tools.get("bash").execute("unicode", { command }, undefined, undefined, { cwd: dir });
		assert.equal(result.isError, false);
		assert.equal(dirname(result.details.fullOutputPath), logs);
		assert.deepEqual(readFileSync(result.details.fullOutputPath), Buffer.from(payload));
		assert.equal(result.content[0].text.isWellFormed(), true);
		assert.ok(result.content[0].text.includes("6 chars omitted"));
	});

	test(`${name}: registered edit preserves the full diff and file`, async () => {
		const path = join(dir, `${name}-edit.txt`);
		const oldText = "a".repeat(2996) + rocket + "tail";
		writeFileSync(path, oldText + "\n");
		const result = await tools.get("edit").execute("unicode", {
			path, edits: [{ oldText, newText: "edited" }],
		}, undefined, undefined, { cwd: dir });
		assert.notEqual(result.isError, true);
		const diff = result.details.diff;
		assert.equal(diff.isWellFormed(), true);
		assert.ok(diff.includes(oldText));
		assert.equal(diff.charCodeAt(2999), rocket.charCodeAt(0));
		assert.equal(diff.charCodeAt(3000), rocket.charCodeAt(1));
		assert.equal(readFileSync(path, "utf8"), "edited\n");
		assert.equal(result.content[0].text.isWellFormed(), true);
		assert.ok(result.content[0].text.includes("[... diff cut; read the file to see the rest]"));
	});
}
