<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

Checkout [the release blogpost](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har) to read more about how Oppi has been created!

oppi is a plain JavaScript pi-blood extension (`extension/oppi.js`) reworked from the Harness Leaderboard
trajectory findings. It needs no build step and no Node APIs: pi-blood runs it in its embedded QuickJS engine.
The extension replaces pi-blood's four built-in tools and its system prompt. Each change comes from a finding in
the Harness Leaderboard trajectories. The original TypeScript Pi extension is kept at `extension/oppi.ts` for Pi
users, and the Pi 1.2.0 lockfile (`lock/`) and test assets stay in the repo for reference.

The model, compaction, reasoning replay, sessions and JSON output all stay the host agent's. On the leaderboard, Pi
was already among the cheapest harnesses and replays reasoning, so oppi starts from it and changes only the tools
and the prompt.

## What changes, and why

| finding (leaderboard trajectories) | Pi 1.2.0 | oppi |
|---|---|---|
| Harnesses that kill background processes fail service tasks: openclaw passes 0–6% vs 45–87% for other harnesses; deepseek-harness `nohup` 2/49 vs `setsid` 19/20 | On timeout, kills the whole process group, background jobs included. A server started with `&` and no redirect dies of SIGPIPE once the call returns (tests: `bg_server_no_redirect`, `timeout_keeps_bg`) | Output goes to a file, not a pipe. On timeout, SIGINT goes to the group, which most background jobs ignore (node does not), then only what is left of the foreground gets SIGKILL. Servers survive in both tests |
| Commands with no time limit eat the budget: one pi `tesseract` call used 1,641 of 1,800 s | No default timeout | 300 s default (`OPPI_BASH_TIMEOUT`), stated in the tool description and the prompt. On timeout the result says what happened and how to get more time or use the background |
| Truncation side matters: last error in the tail in 66% of long outputs, first error in the head in 33% | Keeps only the last 2,000 lines / 50 KB | Keeps 1/3 head and 2/3 tail of 12,000 chars, cut on line boundaries. The marker gives counts, the saved full-output path, and `grep -n` / `sed -n` hints |
| Progress bars waste tokens | Every `\r` frame is kept | Each line keeps only the text after its last `\r` |
| Images without filenames make the model guess which image is which | `Read image file [image/png]` | `Image /app/chart.png [image/png]` |
| A bare "success" after an edit leads to re-reads (15–27% vs 9–12% when a diff is returned) | `Successfully replaced 2 block(s) in m.py.` | The changed lines with line numbers (pi's own diff, capped at 3,000 chars) |
| Multi-edit saves calls (pi and openclaw ≈1.6 edits per call) | `edits[]` | Kept, with a shorter schema and a prompt line asking for one call per file |
| Silent or vague argument errors (qwen-code `read_file {"path"}` → `""`) | Rejects `file_path`, `cmd`, `old_string`, `timeoutSeconds` (ignored silently) | Accepts these aliases. A missing argument is reported with every parameter the tool takes |
| Fixed overhead per call drives cost (pi 2.0k tokens vs 5.6–21.8k) | System prompt + tools ≈ 1,480 tokens (includes a Pi-documentation block) | ≈ 820 tokens |
| Instructions that override the task (kimi-code's date reminder) | — | The prompt says to prefer the task's own facts (dates, versions, paths, data). No date injection, no web tools |
| Persona chatter or questions to a user who isn't there | — | "No one will answer questions: work until the task is fully done, verify, then summarise." |
| Tools the model doesn't have (codex `apply_patch`) | Prompt says "you may have access to other custom tools" | The prompt lists exactly the four tools |
| Streamed tool updates can blow the sandbox's 64 MiB output cap (the leaderboard's oh-my-pi note) | `tool_execution_update` events on every output chunk | No streamed updates |

Kept from Pi: reasoning replay (never dropped), sessions and compaction, the read tool's limits and its
text-only notice (`[Current model does not support images…]`), and the edit matching and errors.

## Use

Load it for one run, or copy it into pi-blood's extension directory:

```bash
pi-blood -e extension/oppi.js --print "fix the failing test"
cp extension/oppi.js ~/.pi-blood/extensions/oppi.js   # then /reload in pi-blood
```

`bin/oppi` is a small launcher that runs `pi-blood --extension extension/oppi.js` with any pi-blood flag.
The repository is also a pi-blood package (`package.json`, `pi.extensions`): `pi-blood install <path-to-this-repo>`
loads `extension/oppi.js`. Pi 1.2.0 keeps using the TypeScript extension directly:
`pi --extension extension/oppi.ts`.

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds, default 300), `OPPI_MAX_OUTPUT_CHARS` (default 12000),
`OPPI_OUTPUT_DIR` (default `<temp>/oppi-output` on Windows, `/tmp/oppi-output` elsewhere).

On Windows pi-blood needs an absolute shell path: `shellPath` from pi-blood's `settings.json` is used, else Git Bash
is found with `where bash` (or `cygpath`). Timeouts stop the command's whole process tree there, background jobs
included; on Linux/macOS only the foreground is stopped and background jobs keep running.
