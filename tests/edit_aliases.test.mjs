// Run with node --test tests/edit_aliases.test.mjs after npm ci --ignore-scripts in lock/.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox", "typebox/value"].includes(specifier)) {
			return nextResolve(specifier, { ...context, parentURL: new URL("../lock/package.json", import.meta.url).href });
		}
		return nextResolve(specifier, context);
	},
});
const { default: oppi } = await import("../extension/oppi.ts");
const { Check } = await import("typebox/value");
const { validateToolArguments } = await import("@earendil-works/pi-ai");
let edit;
oppi({
	registerTool(tool) {
		if (tool.name === "edit") edit = tool;
	},
	on() {},
});

const first = { old_string: "one", new_string: "1" };
const second = { old_str: "two", new_str: "2" };

for (const [name, edits, expected] of [
	["single object", first, "1 two"],
	["JSON object", JSON.stringify(first), "1 two"],
	["array", [first, second], "1 2"],
	["JSON array", JSON.stringify([first, second]), "1 2"],
	["mixed JSON array", JSON.stringify([first, { oldText: "two", newText: "2" }]), "1 2"],
]) {
	test(`edit accepts replacement aliases in ${name} form`, async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "oppi-edit-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const path = join(cwd, "numbers.txt");
		writeFileSync(path, "one two");
		const args = edit.prepareArguments({ file_path: "numbers.txt", edits });
		assert.equal(Check(edit.parameters, args), true);
		await edit.execute("test", args, undefined, undefined, { cwd });
		assert.equal(readFileSync(path, "utf8"), expected);
	});
}

test("canonical fields take precedence and malformed edits still fail validation", () => {
	const input = (edits) => edit.prepareArguments({ path: "numbers.txt", edits });
	const canonical = { oldText: "one", newText: "" };
	assert.deepEqual(input(JSON.stringify([{ ...first, ...canonical }])).edits, [canonical]);
	for (const invalid of ["[{", "null", { old: "one" }, '[{"new":"2"}]']) {
		assert.equal(Check(edit.parameters, input(invalid)), false);
	}
});

test("top-level aliases still go through Pi's single-edit preparation", () => {
	const args = edit.prepareArguments({ filename: "numbers.txt", old: "one", new: "" });
	assert.deepEqual(args, { path: "numbers.txt", edits: [{ oldText: "one", newText: "" }] });
});

function assertRejected(edits) {
	const args = edit.prepareArguments({ path: "numbers.txt", edits });
	assert.throws(() => validateToolArguments(edit, { name: "edit", arguments: args }), /Validation failed/);
}

test("Pi rejects non-string replacements in single and batched alias edits", () => {
	for (const value of [null, false, 2]) {
		for (const edits of [
			JSON.stringify({ oldText: "one", newText: value }),
			JSON.stringify({ old_string: "one", new_string: value }),
			JSON.stringify([{ old_string: "one", new_string: value }]),
			JSON.stringify([{ old: value, new: "1" }]),
			{ old_string: "one", new_string: value },
			[{ old_string: "one", new_string: value }],
		]) {
			assertRejected(edits);
		}
	}
});

test("a malformed sibling prevents alias expansion for the whole batch", () => {
	for (const key of ["oldText", "newText"]) {
		for (const value of [null, false, 2]) {
			const invalid = { oldText: "two", newText: "2", [key]: value };
			for (const rows of [[first, invalid], [invalid, first]]) {
				assertRejected(JSON.stringify(rows));
				assertRejected(rows);
			}
		}
	}
});

test("canonical arrays still go to Pi unchanged", () => {
	const rows = [{ oldText: "two", newText: null }];
	for (const edits of [rows, JSON.stringify(rows)]) {
		assert.deepEqual(edit.prepareArguments({ path: "numbers.txt", edits }).edits, rows);
	}
});
