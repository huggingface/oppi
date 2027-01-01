// Requires Node.js >= 22.15 and dependencies installed with: cd lock && npm ci --ignore-scripts
// usage: node --test tests/system_prompt.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-coding-agent" || specifier === "typebox") {
			return nextResolve(specifier, { ...context, parentURL: new URL("../lock/package.json", import.meta.url).href });
		}
		return nextResolve(specifier, context);
	},
});
const { default: oppi } = await import("../extension/oppi.ts");

const handlers = {};
oppi({ registerTool() {}, on: (name, handler) => (handlers[name] = handler) });
const prompt = (systemPromptOptions) => handlers.before_agent_start({ systemPromptOptions }, { cwd: "/work" }).systemPrompt;
const contextFiles = [{ path: "/work/AGENTS.md", content: "PROJECT" }];

test("text from --append-system-prompt and APPEND_SYSTEM.md is kept, before the context files as in Pi", () => {
	assert.match(prompt({ cwd: "/work", contextFiles, appendSystemPrompt: "MINE" }), /^You are oppi[^]*\n\nMINE\n\nInstructions from \/work\/AGENTS\.md:\nPROJECT\n\nWorking directory: \/work$/);
});

test("without it the prompt is unchanged", () => {
	const plain = prompt({ cwd: "/work", contextFiles });
	assert.match(plain, /own assumptions\.\n\nInstructions from/);
	assert.equal(prompt({ cwd: "/work", contextFiles, appendSystemPrompt: "" }), plain);
});
