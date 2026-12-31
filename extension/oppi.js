/**
 * oppi for pi-blood: Pi with tools and a prompt rebuilt from the Harness Leaderboard trajectory findings.
 *
 * pi-blood runs extensions as one plain JavaScript file in QuickJS: no Node, no imports. This file
 * replaces pi-blood's four built-in tools and its system prompt:
 *
 *   bash   default timeout, stated in the tool description and in the result; on timeout the command
 *          (and on Windows, its tree) is stopped; long output keeps 1/3 head + 2/3 tail, cut on line
 *          boundaries, with the full output saved and a `grep -n` / `sed -n` hint; carriage-return
 *          progress bars are collapsed.
 *   read   pi-blood's read, but an image result names its file as `Image <path> [mime]`.
 *   edit   pi-blood's multi-edit, but the result shows the changed lines (no bare "success").
 *   write  pi-blood's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; a missing argument
 *          fails with a message that lists every parameter the tool takes.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS (default
 * 12000), OPPI_OUTPUT_DIR (default <temp>/oppi-output on Windows, /tmp/oppi-output elsewhere).
 */

const PATH_ALIASES = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};

const EDIT_ALIASES = {
	old_string: "oldText",
	new_string: "newText",
	old_str: "oldText",
	new_str: "newText",
	old: "oldText",
	new: "newText",
};

function alias(args, map) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out = { ...args };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the validator, which names only the missing one.
 */
function requireArgs(tool, args, params, required) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	const unknownNote = unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "";
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			unknownNote +
			` ${tool} takes: ${expected}.`,
	);
}

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
function collapseCarriageReturns(text) {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

function byteLength(text) {
	let n = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0);
		n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
	}
	return n;
}

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
function truncateMiddle(text, limit, fullPath) {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

function formatSeconds(s) {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

const joinPath = (...parts) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");
const cleanPath = (p) => String(p).replace(/\\/g, "/").replace(/\/+/g, "/");
const shQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// ---------------------------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------------------------

function systemPrompt(cwd, contextFiles, defaultTimeoutS, maxOutputChars) {
	const parts = [
		`You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.

Tools: bash, read, edit, write.
- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${defaultTimeoutS}s unless you pass a larger timeout (seconds). Output over ${maxOutputChars} chars keeps its start and end; the full output is saved to a file.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.
- read: view a file (offset/limit for long ones) or an image.
- edit: exact-text replacements in one file; put several changes to a file in one call.
- write: create or overwrite a file.

Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.`,
	];
	for (const file of contextFiles || []) {
		if (!file) continue;
		parts.push(`Instructions from ${file.path}:\n${file.content ?? ""}`);
	}
	parts.push(`Working directory: ${cwd}`);
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

export default async function oppi(pi) {
	const num = async (name, fallback) => {
		const value = Number(await pi.env(name));
		return Number.isFinite(value) && value > 0 ? value : fallback;
	};
	const DEFAULT_TIMEOUT_S = await num("OPPI_BASH_TIMEOUT", 300);
	const MAX_TIMEOUT_S = 24 * 3600;
	const MAX_OUTPUT_CHARS = await num("OPPI_MAX_OUTPUT_CHARS", 12000);
	const osName = String((await pi.env("OS")) || "");
	const WIN = /windows/i.test(osName) || /^[A-Za-z]:/.test(String(pi.cwd || ""));
	let tempDir = (await pi.env("TEMP")) || (await pi.env("TMP"));
	if (!tempDir) tempDir = WIN ? joinPath(pi.home || "C:/Windows/Temp", "Temp") : "/tmp";
	const outputDirEnv = await pi.env("OPPI_OUTPUT_DIR");
	const OUTPUT_DIR = cleanPath(outputDirEnv || (WIN ? joinPath(tempDir, "oppi-output") : "/tmp/oppi-output"));
	const EDIT_SNIPPET_CHARS = 3000;
	let runCounter = 0;

	// --- shell discovery (pi-blood needs an absolute shellPath on Windows) ---------------------
	let localOps = null;
	let localOpsPending = null;
	let resolvedShellPath;

	const resolveShellPath = async () => {
		let settings = {};
		try {
			settings = pi.getSettings() || {};
		} catch {}
		if (settings && typeof settings.shellPath === "string" && settings.shellPath) return settings.shellPath;
		if (!WIN) return undefined;
		try {
			const r = await pi.exec("where.exe", ["bash"], { cwd: pi.cwd });
			const out = String((r && (r.stdout ?? r.output)) || "");
			const lines = out
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean);
			const pick = lines.find((p) => !/system32/i.test(p)) || lines[0];
			if (pick) return pick;
		} catch {}
		try {
			const r = await pi.exec("bash", ["-c", 'cygpath -w "$(command -v bash)"'], { cwd: pi.cwd });
			if (r && r.code === 0) {
				const pick = String(r.stdout || "")
					.trim()
					.split(/\r?\n/)[0];
				if (pick) return pick;
			}
		} catch {}
		return undefined;
	};

	const getLocalOps = async () => {
		if (localOps) return localOps;
		if (!localOpsPending) {
			localOpsPending = (async () => {
				const shellPath = await resolveShellPath();
				resolvedShellPath = shellPath;
				localOps = shellPath ? pi.createLocalBashOperations({ shellPath }) : pi.createLocalBashOperations();
				return localOps;
			})();
		}
		try {
			return await localOpsPending;
		} catch (e) {
			localOpsPending = null;
			throw e;
		}
	};

	// --- bash ---------------------------------------------------------------------------------
	const bashTool = {
		name: "bash",
		label: "bash",
		promptSnippet: "Run bash commands",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; most background jobs (cmd > log 2>&1 &) keep running. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", description: "Bash command to run" },
				timeout: {
					type: "number",
					description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})`,
				},
			},
			required: ["command"],
		},
		prepareArguments: (args) => {
			const out = alias(args, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			});
			if (out && typeof out === "object" && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) {
				out.timeout = Number(out.timeout);
			}
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(
					`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`,
				);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = (ctx && ctx.cwd) || pi.cwd;
			const started = Date.now();
			const ops = await getLocalOps();
			const shell = resolvedShellPath || "bash";
			let raw = "";
			const collector = {
				// oppi's key change: stdout and stderr go to a file, not a pipe. A background job that
				// keeps the descriptor can write to it forever without blocking this call or dying of
				// SIGPIPE when the call returns; the snapshot is read once the shell has exited.
				async exec(command, opCwd, opts) {
					raw = "";
					let onPipe = "";
					const passed = opts || {};
					const logFile = joinPath(
						OUTPUT_DIR,
						`run-${++runCounter}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.log`,
					);
					const script = `mkdir -p ${shQuote(OUTPUT_DIR)} 2>/dev/null; exec > ${shQuote(logFile)} 2>&1\n${command}`;
					let result;
					let failure = null;
					try {
						result = await ops.exec(script, opCwd, {
							...passed,
							onData: (data) => {
								onPipe += typeof data === "string" ? data : String(data);
							},
						});
					} catch (e) {
						failure = e;
					}
					try {
						const r = await pi.exec(
							shell,
							["-c", 'cat -- "$1" 2>/dev/null; rm -f -- "$1" 2>/dev/null', "oppi", logFile],
							{ cwd: opCwd || pi.cwd, maxBuffer: 64 * 1024 * 1024 },
						);
						raw = String((r && (r.stdout ?? r.output)) || "");
					} catch {}
					if (onPipe) raw += onPipe;
					if (failure) throw failure;
					return result;
				},
			};
			const base = pi.createBashTool(cwd, { operations: collector });
			let timerFired = false;
			const timer = setTimeout(() => {
				timerFired = true;
			}, timeoutS * 1000);
			let baseResult = null;
			let failure = null;
			try {
				baseResult = await base.execute(_id, { command: params.command, timeout: timeoutS }, signal, undefined, ctx);
			} catch (e) {
				failure = e;
			} finally {
				clearTimeout(timer);
			}
			const seconds = (Date.now() - started) / 1000;
			let aborted = false;
			let timedOut = false;
			let exitCode = null;
			if (failure) {
				const message = String((failure && failure.message) || failure);
				aborted = Boolean((signal && signal.aborted) || /\baborted\b/i.test(message));
				timedOut = !aborted && (timerFired || /timed out|timeout/i.test(message));
				if (!aborted && !timedOut) throw failure;
			} else {
				const sc = baseResult && baseResult.structuredContent;
				exitCode = sc && Number.isFinite(sc.exit_code) ? sc.exit_code : baseResult && baseResult.isError ? 1 : 0;
				if (signal && signal.aborted) {
					aborted = true;
					exitCode = null;
				}
			}
			let output = collapseCarriageReturns(raw);
			let fullPath;
			if (output.length > MAX_OUTPUT_CHARS) {
				fullPath = joinPath(OUTPUT_DIR, `run-${++runCounter}-${Date.now().toString(36)}.full.log`);
				try {
					await pi.tools.write({ path: fullPath, content: raw });
				} catch {
					fullPath = undefined;
				}
			}
			output = truncateMiddle(output, MAX_OUTPUT_CHARS, fullPath).text;
			const notes = [];
			if (aborted) notes.push("[command aborted]");
			else if (timedOut) {
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; ${WIN ? "so were background jobs it started" : "background jobs it started may have stopped too, so check any you need"}. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			} else if (exitCode !== 0) notes.push(exitCode === null ? "[killed by signal]" : `[exit code ${exitCode}]`);
			if (!timedOut && seconds >= 30) notes.push(`[took ${formatSeconds(seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text", text }],
				details: {
					exitCode,
					timedOut,
					seconds,
					fullOutputPath: fullPath,
				},
				isError: aborted || timedOut || exitCode !== 0,
			};
		},
	};

	// --- read ---------------------------------------------------------------------------------
	const readBase = pi.createReadTool(pi.cwd);
	const readTool = {
		...readBase,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args) =>
			requireArgs(
				"read",
				alias(args, {
					...PATH_ALIASES,
					start_line: "offset",
					line: "offset",
					lines: "limit",
					max_lines: "limit",
				}),
				{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
				["path"],
			),
		async execute(id, params, abort, onUpdate, ctx) {
			const result = await readBase.execute(id, params, abort, onUpdate, ctx);
			const content = (result.content || []).map((block) => {
				if (!block || block.type !== "text" || typeof block.text !== "string") return block;
				// pi-blood: "Read image file <path> [mime]"; upstream Pi: "Read image file [mime]"
				let m = /^Read image file .* \[([^\]]+)\]$/.exec(block.text);
				if (!m) m = /^Read image file \[([^\]]+)\]$/.exec(block.text);
				if (m) return { ...block, text: `Image ${params.path} [${m[1]}]` };
				return block;
			});
			return { ...result, content };
		},
	};

	// --- edit ---------------------------------------------------------------------------------
	const editBase = pi.createEditTool(pi.cwd);
	const editTool = {
		...editBase,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				edits: {
					type: "array",
					items: {
						type: "object",
						properties: {
							oldText: { type: "string" },
							newText: { type: "string" },
						},
						required: ["oldText", "newText"],
					},
				},
			},
			required: ["path", "edits"],
		},
		prepareArguments: (args) => {
			let out = alias(args, PATH_ALIASES);
			if (out && typeof out === "object" && !Array.isArray(out)) {
				out = alias(out, EDIT_ALIASES);
				if (Array.isArray(out.edits)) {
					out.edits = out.edits.map((e) => alias(e, EDIT_ALIASES));
				} else if (out.oldText !== undefined || out.newText !== undefined) {
					out.edits = [{ oldText: out.oldText, newText: out.newText }];
				}
				delete out.oldText;
				delete out.newText;
			}
			return requireArgs("edit", out, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id, params, abort, onUpdate, ctx) {
			const result = await editBase.execute(id, params, abort, onUpdate, ctx);
			const diff = (result.details && result.details.diff) || "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = (params.edits && params.edits.length) || 1;
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}`,
					},
				],
			};
		},
	};

	// --- write --------------------------------------------------------------------------------
	const writeBase = pi.createWriteTool(pi.cwd);
	const writeTool = {
		...writeBase,
		prepareArguments: (args) =>
			requireArgs(
				"write",
				alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }),
				{ path: "string", content: "string" },
				["path", "content"],
			),
		async execute(id, params, abort, onUpdate, ctx) {
			const result = await writeBase.execute(id, params, abort, onUpdate, ctx);
			const content = params.content ?? "";
			const lines = countLines(content);
			const bytes = byteLength(content);
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).`,
					},
				],
			};
		},
	};

	pi.registerTool(bashTool);
	pi.registerTool(readTool);
	pi.registerTool(editTool);
	pi.registerTool(writeTool);

	pi.on("before_agent_start", (event, ctx) => {
		const fromCtx = ctx && typeof ctx.getSystemPromptOptions === "function" ? ctx.getSystemPromptOptions() : undefined;
		const eventOpts = (event && event.systemPromptOptions) || {};
		const options = fromCtx || eventOpts;
		const cwdRaw = (options && options.cwd) || (ctx && ctx.cwd) || pi.cwd;
		const contextFiles = (options && options.contextFiles) || eventOpts.contextFiles || [];
		return {
			systemPrompt: systemPrompt(String(cwdRaw).replace(/\\/g, "/"), contextFiles, DEFAULT_TIMEOUT_S, MAX_OUTPUT_CHARS),
		};
	});
}
