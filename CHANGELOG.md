# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **timestamp-pi**: Added an independently persisted cache-countdown toggle (#158), available as `/timestamp-pi cache on|off|toggle` and from the TUI menu, so local-model users can keep message timestamps without the 5-minute cache-miss countdown.

### Fixed

- **opencode-pi**: The Windows CLI resolver accepts the extensionless `node` entrypoint shipped by `opencode-ai` 1.0.63 through 1.15.0 (#181).

## [0.4.0] — 2026-12-08

### Added

- **npm releases**: Published all 11 npm extensions: 9router-pi 0.2.1, advisor-pi 1.2.1, agy-pi 0.4.0, claude-code-pi 1.2.2, cursor-pi 1.1.1, grok-pi 1.5.1, model-debugger 1.1.1, opencode-pi 1.6.0, statusline-pi 1.5.0, subagents-pi 1.1.1, and timestamp-pi 0.3.1. pi-fusion remains repo-only because the `pi-fusion` name on npm belongs to an unrelated project.
- **agy-pi**: Cache-first model catalog with background refresh (#150). Registers synchronously from `AGY_PI_MODELS`, the on-disk cache (`AGY_PI_CACHE` or OS cache directory), or the bundled seed, then refreshes `agy models` in the background and atomically updates the cache for the next load.
- **opencode-pi**: In-session native-tool rescue (#148, #163). When a model emits a non-refused disabled native `tool_use`, the bridge retries inside the same session with a corrective prompt up to `OPENCODE_PI_TOOL_RESCUES` (default `2`, `0` to disable), while still failing fast if a native tool actually executed or hit an OS error (`EACCES`/`EPERM`/`ENOENT`) and stripping `--file` image arguments on CLI retries.
- **statusline-pi**: Opt-in `STATUSLINE_PI_CONTEXT=used` toggle (#120) to display consumed tokens and percentage instead of remaining.
- **CI & hooks**: Added `.pre-commit-config.yaml`, `scripts/check-extensions.sh`, and `.github/workflows/ci.yml` (#173) for hygiene, packaging, typecheck, and test checks across all extensions.
- **agy-pi**: Add bundled support for `gemini-4-hydrogen` (`-xhigh`/`-high`/`-medium`/`-low`) and `gemini-pro-orchestrator-g1-pro` (`Orchestrator (Argon)`), and support `-xhigh` effort variants across model collapsing, `thinkingLevelMap` exposure, and `agySlugForLevel` resolution/clamping.
- **opencode-pi**: OpenCode v1 replies now stream into Pi as the model writes them. `opencode run --format json` only prints a text or reasoning part once it is finished, so a long reply used to appear in one piece at the end of the turn. On OpenCode v1 the bridge now starts one `opencode serve` per Pi process (localhost only, random port and password, stopped by a watchdog when Pi exits and after 10 idle minutes) and forwards its text and reasoning deltas. Text that might start a `<pi_tool_call>` marker is held back until the marker is parsed, so raw markers never reach Pi; prose before a tool call now stays visible. If the server cannot start, turns fall back to `opencode run`, and `OPENCODE_PI_STREAM=0` turns streaming off. Based on work by @0xCUB3 in #138.
- **opencode-pi**: OpenCode v2 replies now stream too (#149). On OpenCode v2 the bridge starts the same shared `opencode serve` (without the `--pure` flag v2 rejects) and runs the turn through the v2 routes: it waits for the `pi-model` agent to load, creates the session with `POST /api/session`, sends the prompt with `POST /api/session/{id}/prompt`, and forwards `session.text.delta` and `session.reasoning.delta` events from `GET /api/event`. Text passes the same marker filter, and the full reply still goes through the same tool-call parser. Permission asks are rejected with the text `opencode run` uses, so a refused native tool is still no tool use, and native-tool rescues continue in the same server session. If the server fails before it accepts the prompt, the turn and later turns fall back to `opencode run --standalone`, and a session the failed attempt created is deleted. Turns with images, and continuations of a session last run through `opencode run` or with a different reasoning variant, stay on `opencode run`. `OPENCODE_PI_STREAM=0` now turns streaming off on v2 as well.
- **claude-code-pi 1.2.0**: Real token usage, cost, and resolved model per turn, read from Claude Code's `--output-format json` result instead of a length estimate. Pi's context meter and compaction now see the actual input, output, and cache token counts.
- **claude-code-pi 1.2.0**: `haiku` alias. Output limits now match what Claude Code reports: 128K for `sonnet`, `opus`, and `haiku`, and 64K for `fable` (previously 16K for all).

### Changed

- **opencode-pi**: Loading the extension no longer blocks Pi's startup on `opencode` discovery. It registers the models from the last discovery (cached in Pi's agent directory) right away and refreshes them in the background; only the first start, with no cache yet, waits. Discovery reads `opencode --version` first and skips the v2 API call on v1, which used to answer with its whole help screen, and discovery errors are trimmed to one line.
- **claude-code-pi docs**: The terms-of-service review is now checked against Anthropic's terms as of October 20, 2026. It corrects the claim that `claude -p` usage on a subscription draws from a separate Agent SDK credit pool: Anthropic paused that change on June 15, 2026, so this usage still counts against normal plan limits. It also adds the Usage Policy rule against proxying Claude through consumer subscriptions (2026 update, effective November 12, 2026), the Claude Code rules on credentials and intermediation, and the monthly API credits added to Max and Team plans on October 7, 2026. The note about `--permission-mode dontAsk` now says that Pi, not Claude Code, executes tool calls under Pi's own permission settings.
- **opencode-pi 1.5.0**: The OpenCode CLI invocation moved into a dedicated helper that bounds every attempt with its own timeout and detaches its abort listener, so a turn can be retried once when OpenCode reports that it cannot resolve the bridge agent.
- **claude-code-pi 1.2.0**: Without a UI (`pi -p`, `--mode json`), `/claude-code-pi` subcommands print their output to stderr, and a failed status check or an unknown subcommand exits 1. Before, they printed nothing and exited 0.
- **claude-code-pi docs**: The one-off development command uses `pi --no-extensions -e …`, so an installed copy of claude-code-pi no longer takes over. The thinking-level table says Pi's default level is `medium`, so turns pass `--effort medium` unless the level is `off`.

### Fixed

- **agy-pi**: Synced the bundled fallback model catalog with the current `agy models` catalog (#141), replacing retired Gemini and Claude 4.6 entries with `gemini-4-argon` and effort-qualified `claude-opus-5-5` / `claude-sonnet-5-5` (1M context window).
- **statusline-pi**: Typing lag during git and PR refreshes is gone (#160). Git and `gh` lookups now run asynchronously instead of blocking the event loop with `execFileSync`, bursts of tool results are coalesced into a single `git --no-optional-locks status --porcelain` call behind a 1.5 s debounce with single-flight queueing, branches without a PR back off `gh pr view` polling to 2 minutes (10 minutes with a PR), stale PR lookups are dropped after a branch switch, and print mode (`pi -p`) never spawns `git`/`gh`. Residual keystroke lag is fixed too: context usage and rendered footer lines are cached instead of recomputed on every render, streaming `message_update` deltas no longer call `ctx.getContextUsage()`, `invalidate()` no longer double-renders, and branch truncation is O(L) instead of O(L²).
- **opencode-pi**: The bridge no longer sends its Basic-auth header to an origin it did not start. `opencode serve` reports its URL on stdout, and the bridge used to trust any `http(s)://` line it found there; it now accepts only `127.0.0.1`, `[::1]`, or `localhost` with an explicit port, rejects a URL that carries credentials, and stops the child when the banner is rejected. Startup errors also redact the generated password from the captured output. Rejected banners also omit raw child output from the error, output is redacted before the 20 KB buffer slice, post-failure chunks are ignored, and banners split across stdout chunks wait for trailing whitespace. Follow-up hardening building on #152 by @MaxGB23.
- **opencode-pi**: OpenCode v1 can call the free models again. The v1 agent denied every tool, and OpenCode's free-tier gateway rejects a request that declares none ("OpenCode's free tier can only be used from within OpenCode"). Like the v2 agent, it now keeps one inert `read` rule that asks for approval, and the ask is always rejected, so the read never executes.
- **opencode-pi**: OpenCode v1 no longer spends a second request on the same model to title each new session; on the free tier that request shared the rate limit with the turn. The bridge instructions also say that OpenCode's `<env>` block describes the bridge's scratch directory, not the directory Pi runs tools in.
- **opencode-pi**: Print mode no longer crashes with "This extension ctx is stale" on an empty prompt or a print-mode `/opencode-pi` command. The background startup check could finish after `session_shutdown`; startup notices now run only while their session is still current.
- **opencode-pi**: `/opencode-pi` subcommands no longer show only their last line in the TUI. Pi's TUI replaces one info notification with the next, so `models` never listed a model; each subcommand now sends a single notification.
- **opencode-pi**: The context meter no longer drops (from about 3.5% to 0.1%) on continuation turns. OpenCode v2.1.1 often exits without its `step_finish` usage event, and the fallback estimate counted only the new transcript delta; on continuations it now estimates the whole conversation.
- **opencode-pi**: OpenCode v2.1.1 tool refusals no longer fail the turn with "disabled native tool". The bridge only knew the older refusal text, so `Permission denied: <rule>` (for example a read outside the project directory) and `No tool named "…"` counted as executed tools. Both now count as refusals; the first is anchored, so an OS error such as `EACCES: permission denied, open …` still fails the turn.
- **opencode-pi**: A tool call whose closing tag is missing or garbled now runs instead of failing the turn with "OpenCode returned empty assistant response". Free models on OpenCode v2.1.1 often write a complete payload followed by no closing tag and an invented result, a garbled closer, or a literal `\n` before `</pi_tool_call>`. This intentionally changes the #142 rule that required nothing but whitespace after an unclosed payload: a complete payload now runs, still validated and allowlisted, and the text after it up to the next marker is dropped. Truncated JSON is still never run.
- **opencode-pi 1.5.0**: The bridge works again on Pi 1.x and on OpenCode v2. On Pi 1.x the provider API hands extensions a normalized transcript instead of the old context object, so `context.systemPrompt` and `context.tools` came through empty: the model was told no Pi tools were available and the system prompt was dropped, and the leading transcript system message crashed the turn with `message.content.map is not a function`. The extension now reads the system prompt, the tool declarations and the tool allowlist from the transcript when it carries a system message and falls back to the legacy context otherwise, renders system messages as prompt scaffolding instead of transcript entries, and normalizes message content so a `null`, string or single-object payload can never crash a turn.
- **opencode-pi 1.5.0**: The OpenCode v2 turn no longer fails with `Agent not found: "pi-model"`. The v2 CLI resolves its working directory from `PWD`, and spawning with a working directory alone does not update it, so the CLI loaded the project config from the parent directory and never registered the bridge agent. The child process now receives `PWD` set to the project directory, and a turn that still reports the missing agent is retried once with a fresh process.
- **opencode-pi 1.5.0**: The OpenCode v2 agent is written with the v2 permission rules (`permissions` list, `shell`/`subagent` action names) instead of the v1 `permission` map, which v2 parses inconsistently and drops the agent. Every action is denied except one inert `read` rule: a denied tool is removed from the request, and OpenCode's free-tier gateway rejects a request that declares no tools ("OpenCode's free tier can only be used from within OpenCode"), so a deny-all agent cannot call the free models. The remaining rule keeps one harmless tool declared and still needs an approval that a non-interactive `opencode run` auto-rejects, so no OpenCode tool can execute.
- **opencode-pi 1.5.0**: The bundled fallback free-model list is refreshed against the current OpenCode catalog (`beam-free`, `big-pickle`, `deepseek-v4.1-flash-free`, `glm-5.3-flash-free`, `longcat-2.5-preview-free`, `mimo-v2.6-flash-free`, `minimax-m3.1-flash-free`, `nemotron-3-ultra-free`, `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`); the previous list still named three models OpenCode no longer serves.
- **opencode-pi 1.5.0**: A native OpenCode tool that OpenCode refused no longer fails the turn. The agent denies OpenCode's own tools, so the CLI rejects them before they run; only a tool that actually executed ends the turn, and a rejected tool now lets the model retry with a Pi marker.
- **Themes**: Remove unsupported `displayName` metadata and move HTML export backgrounds out of `colors` into top-level `export.pageBg`, fixing validation errors with Pi's strict theme schema.
- **Docs**: Theme format docs in `CONTRIBUTING.md`, `docs/DEVELOPMENT.md`, and `AGENTS.md` no longer list `displayName` and now document `appearance`, `vars`, and `export`.
- **Themes**: Point every theme's `$schema` at the published `https://pi.dev/schemas/theme.schema.json` (the old URL returned 404), and correct the Vars docs and theme-developer contrast rule to use real schema tokens.
- **statusline-pi**: The 5-second git refresh now runs `git --no-optional-locks status`, so it no longer takes `.git/index.lock` and stops causing intermittent `Unable to create '.git/index.lock': File exists` failures for the user's own `git add` / `git commit` (worse with several Pi sessions open on one repo).
- **claude-code-pi 1.2.0**: The provider works again on Pi 1.x. Pi 1.x hands providers a normalized transcript whose leading `role: "system"` message has string content, so every turn crashed Pi with `message.content.map is not a function`. Because the prompt was built outside the error handler, the crash took down Pi itself instead of failing the turn. The extension now replays the system prompt and tool declarations from the transcript's system messages, falls back to the legacy context on Pi 0.x, and normalizes message content so no payload shape can crash a turn.
- **claude-code-pi 1.2.0**: Claude Code no longer loads its own MCP servers or skills in the bridge. `--tools ""` removes only the built-in tools, so MCP tools (including claude.ai connectors) and skills stayed active on every turn. The CLI now also runs with `--strict-mcp-config --disable-slash-commands`, which also shrinks Claude Code's per-turn overhead (from about 32K to about 6K tokens on a machine with several MCP servers and many skills installed).
- **claude-code-pi 1.2.0**: Errors are reported correctly. The stream-json transport used for images exits 0 on API errors, so a model or auth error came back as a normal reply. Text-mode errors showed stderr warnings instead of the real reason, which Claude Code prints on stdout. Success now follows the `result` record's `is_error`, the error shows Claude Code's own message, and install guidance appears only when the `claude` binary cannot start.
- **claude-code-pi 1.2.0**: The `max` thinking level reaches Claude Code as `--effort max`. Before, Pi 1.x clamped `xhigh` and `max` to `high`, because the models declared no thinking-level map.
- **claude-code-pi 1.2.0**: Images returned by Pi tools, such as `read` on a PNG, are now attached to the request. Before, only images attached to user messages reached Claude Code.
- **claude-code-pi 1.2.0**: `/claude-code-pi status`, `models`, `test` and `help` show all of their output in the TUI. Each line was sent as its own notice and Pi keeps only the last info notice, so `status` showed just the smoke-test command; a failed check printed about 20 separate warning rows. Each subcommand now sends one notice. Help also lists `CLAUDE_CODE_PI_TIMEOUT_MS` and says the model list is comma- or space-separated.
- **claude-code-pi 1.2.0**: Esc and the per-turn timeout end the turn at once and leave nothing running. `claude` now runs in its own process group (POSIX), which is sent SIGTERM and then SIGKILL after 2 seconds; before, a wrapper's child kept the turn open for its whole run (27 seconds in testing) and was then orphaned.
- **claude-code-pi 1.2.0**: Clearer turn errors. A CLI that crashes or is killed without stderr reports its exit code or signal instead of the raw stream-json events or `exited with code null`. An `is_error` result without result text shows its subtype and `errors[]` reason. Empty output with exit 0 is an error instead of a blank answer. A failed turn keeps the usage and cost its result record reports.
- **claude-code-pi 1.2.0**: A plain-text reply is no longer dropped when one of its lines happens to be valid JSON (a bare `42` or `true`). A malformed `<pi_tool_call>` next to a valid one is shown as a note instead of disappearing silently.
- **claude-code-pi 1.2.0**: `CLAUDE_CODE_PI_TIMEOUT_MS` above 2147483647 no longer fails every turn at once; it is capped at the timer maximum. Invalid `CLAUDE_CODE_PI_TIMEOUT_MS` and `CLAUDE_CODE_PI_CONTEXT_WINDOW` values (`5s`, `0x10`, `200k`) now fall back to the default with a startup warning instead of being ignored or producing a 16-token window. Model aliases in `CLAUDE_CODE_PI_MODELS` match in any case (`Sonnet`, `HAIKU`).
- **claude-code-pi 1.2.0**: The package installs next to Pi 1.x: the Pi peer dependencies are now `*`, as Pi's package docs ask, instead of `^0.75.4`, which made `npm install` fail with ERESOLVE.
- **claude-code-pi 1.2.0**: The missing-CLI warning has a single `claude-code-pi:` prefix and fits the setup: with `CLAUDE_CODE_PI_BIN` set it says to fix or unset it, otherwise it gives the install and PATH advice. The commands printed by `status` and `test` shell-quote a `CLAUDE_CODE_PI_BIN` path that contains spaces.
- **opencode-pi**: The bridge finds the OpenCode CLI on Windows without `OPENCODE_PI_BIN`. The default was the bare `opencode` command, and a normal npm install only provides `opencode.cmd` (plus a `.ps1` shim that `spawn()` cannot run either), so every turn failed with `ENOENT` until the variable was set by hand. The default now searches `PATH` the way a shell does, tries each `PATHEXT` extension, and follows a `.cmd` shim to the executable it calls; a shim that names nothing executable leaves the previous behaviour untouched, and non-Windows platforms still use the bare command. A `OPENCODE_PI_BIN` that points at a `.cmd`/`.bat` shim is expanded the same way, since handing a batch file to `spawn()` fails with `EINVAL`; a shim that cannot be followed is still returned unchanged, so an explicit setting is never silently ignored. A shim that launches a JavaScript entrypoint resolves to `node <entrypoint>` and the entrypoint argument is passed on every spawn, including the background `opencode serve` process, so an npm or pnpm install whose bin is a script works too. Only the line that carries the invocation is read, so a helper `node.exe` named in an `IF EXIST` guard can never be mistaken for the target.

### Removed

- **cache-warm**: Removed the `cache-warm` extension from the repository.

## [0.3.0] — 2026-09-28

### Changed

- **9router-pi 0.2.0**: `PI_9ROUTER_FREE_ONLY` limits discovery to models the gateway marks free (`:free` ids). It defaults to on, so paid models are hidden unless you set it to `0` or `false`.
- **opencode theme**: Synced with the upstream OpenCode v2 default palette.
- **pi-fusion 0.1.0**: The sidekick now runs with the full coding tool set (`read, grep, find, ls, edit, write, bash`) by default instead of read-only. Its nested session has no approval prompts, so it edits files and runs commands unattended - use it on a branch you can discard. `/fusion tools readonly` restricts it to investigation and verification, and switching back up to `coding` from `readonly` confirms first.
- **Persistent settings (#125)**: Bumped pi-fusion to 0.2.0, advisor-pi to 1.2.0, cache-warm to 0.3.0, statusline-pi to 1.4.0, timestamp-pi to 0.3.0, and subagents-pi to 1.1.0.
- **TUI panels**: Bumped 9router-pi to 0.2.0, agy-pi to 0.3.0, claude-code-pi to 1.1.0, cursor-pi to 1.1.0, grok-pi to 1.5.0, opencode-pi to 1.4.0, and model-debugger to 1.1.0.

### Added

- **npm releases**: Published advisor-pi 1.2.0, agy-pi 0.3.0, cache-warm 0.3.0, claude-code-pi 1.1.0, grok-pi 1.5.0, model-debugger 1.1.0, opencode-pi 1.4.0, statusline-pi 1.4.0, and timestamp-pi 0.3.0. 9router-pi 0.2.0, cursor-pi 1.1.0, and subagents-pi 1.1.0 are now available on npm. pi-fusion 0.2.0 is not on npm because the `pi-fusion` name there belongs to an unrelated project; install it from a clone of this repository.
- **Themes**: `aura`, `synthwave-84`, and `zed-dark` / `zed-light` (#115), plus `omarchy`, a minimal dark palette inspired by Arch Linux.
- **Extension settings panels**: Bare commands open interactive TUI menus for advisor-pi, cache-warm, statusline-pi, timestamp-pi, and subagents-pi; `/model-debugger` manages its saved toggle. Provider bridges expose read-only configuration/status menus without storing credentials or rewriting external model files. Explicit subcommands and non-interactive behavior remain available; cache-warm still requires per-session consent before billable warming.
- **Extension preferences (#125)**: pi-fusion and advisor-pi now restore deliberate configuration edits across new Pi sessions; statusline-pi, timestamp-pi, and subagents-pi restore their user-facing toggle. cache-warm remembers duration and rate but still requires an explicit opt-in for every billable session. Preferences use private, validated, atomically replaced files under Pi's agent directory; startup flags remain session-only.
- **pi-fusion 0.1.0**: Interactive `/fusion` config panel. With no arguments `/fusion` now opens a selector listing every setting with its current value; model rows drill into a provider list and then that provider's models sorted by price with the price shown - cheapest first for the sidekick and upgrade slots, priciest first for the frontier slot - with manual entry and, for the optional slots, a clear option. Switching the sidekick to `coding` confirms first, since it grants unattended write and shell access. Edits persist immediately and drop the sidekick's context when the model, tool mode, or thinking level changes. `/fusion status` and every subcommand are unchanged, and bare `/fusion` still prints the text status where there is no UI, so scripts and print mode are unaffected.
- **pi-fusion 0.1.0**: Live model visibility during execution. While a delegation runs, the working row names the executing model with a ticking elapsed time (`Sidekick openai-codex/gpt-5.6-luna · delegation 2/25 · 12s`) and the footer switches to `fusion ▸ <model> <n>s`; idle it shows `fusion sk:<model> <used>/<max> ~$<saved>`, prefixed with `↑<model>` whenever routing has escalated the main agent. `/fusion status` gained a `running now:` line naming either the sidekick or the main agent, and the live main model is tracked through `model_select` so it follows `/model` and Ctrl+P as well as routing. The ticker is unref'd and cleared from a `finally` and on `session_shutdown`.
- **pi-fusion 0.1.0**: Benchmark harness under `bench/` — 4 graded tasks × 2 arms (plain pi vs pi-fusion) on fresh fixture copies, with pre-registered graders, provider-recorded cost accounting, and both arms isolated via `--no-extensions --no-skills --no-context-files`. Measured on `gpt-5.6-sol` main / `gpt-5.6-luna` sidekick: −64.3% on a verification task at equal quality, parity on a trivial lookup, 100% score on both arms throughout. See `bench/results/SUMMARY.md`.
- **pi-fusion 0.1.0**: New extension — a two-agent harness modelled on Devin Fusion. Adds a `delegate` tool backed by a persistent nested Pi agent session on a cheaper sidekick model, with its own tools and its own context, reused across delegations so follow-ups answer from what the sidekick already learned instead of re-shipping context uncached the way an advisor-style tool does. The main agent's system prompt is extended to delegate and monitor while keeping the plan, the interpretation of ambiguity, and the final review; the sidekick is instructed to flag ambiguity rather than guess. The nested session is created with `noExtensions`/`noSkills`/`noContextFiles` so it cannot load pi-fusion recursively and does not pay for the skill roster. Sidekick tools default to read-only (`read, grep, find, ls`) because the nested session has no approval prompts; `/fusion tools coding` is an explicit opt-in for `edit`, `write`, and `bash`. Optional `/fusion routing on` re-evaluates model assignment at compaction boundaries, where the cache miss is already paid: two consecutive failed delegations upgrade the sidekick, continued failure escalates the main agent via `pi.setModel()`, and three clean delegations return it to its baseline. Each delegation reports tokens, actual cost, and an estimate of the same tokens priced at the main model's rates.
- **opencode-pi 1.3.0**: Prompt caching via OpenCode session reuse across turns (#69, #74, #75, #76). Each Pi session keeps one stable OpenCode project directory (removed at session teardown) and one continued OpenCode session: continuation turns pass `--session` and send only the transcript delta instead of the full transcript, so the provider serves cached prompt prefixes (measured on `mimo-v2.5-free`: 483 input tokens with zero cache read fresh vs 51 input with 1216 cached tokens continued). The session restarts fresh — full transcript, new OpenCode session — whenever the model, tool list, or system prompt changes, the transcript no longer extends the previously sent prefix, or any turn errors, times out, or aborts. Turns without a Pi session ID keep the previous isolated one-shot behavior.
- **opencode-pi 1.3.0**: Real model cost and status from discovery metadata (#77, #78, #79). Free models are selected by zero input/output cost instead of the `-free` name pattern (same seven models on current metadata; future free models without the suffix are picked up automatically), inactive-status models are skipped, and a paid model registered via `OPENCODE_PI_MODELS` now reports its real cost instead of zero.

### Fixed

- **Install docs**: The README and pi-fusion README no longer point to `npm:pi-fusion`, which installs an unrelated package; they install from a local checkout instead. The README table installs 9router-pi and subagents-pi from npm, and version-pin examples use current releases.
- **Provider TUI panels (#128)**: Paginate read-only detail views across six provider bridges so their titles and focused options remain visible in short terminals.
- **opencode-pi**: Model discovery works on OpenCode v2 again. v2 removed the positional provider argument and the `--verbose` flag from `opencode models`, so every Pi start logged `model discovery used fallback (Unrecognized flag: --verbose)` and registered the bundled fallback list with guessed capabilities. Discovery now reads `opencode api GET /api/model` first, falls back to the v1 `opencode models opencode --verbose` call for older installs, and finally to the plain `opencode models` ID list. The v2 payload is understood in full - `cost` as an array, `capabilities.input` as a modality list, and reasoning inferred from effort variants - so free models are again selected by real zero cost and report their real context window, output limit, image support, and thinking levels. A cold OpenCode service answers the first `opencode api` call with an empty model list while it warms up, so that attempt retries once before falling back. The bundled fallback list is refreshed to the seven currently free IDs (the old `mimo-v2.5-free` no longer exists).
- **pi-fusion 0.1.0**: Cut the fixed per-turn cost of carrying the `delegate` tool from ~490 to ~316 input tokens (shorter guidance, terser tool/parameter descriptions, telemetry-only `kind` parameter removed), and set the delegation floor by output volume rather than step count. Benchmarking traced 88% of a small task's cost regression to that fixed overhead, and an earlier "one or two tool calls" floor suppressed delegation on exactly the bulky-output work that benefits most.
- **opencode-pi 1.3.0**: Correctness and hygiene guards the session reuse depends on (#70, #71, #72, #73). The stale `DEFAULT_FREE_MODELS` fallback (dead `deepseek-v4-flash-free` / `nemotron-3-super-free` IDs) is replaced with live IDs (`mimo-v2.5-free`, `nemotron-3.5-lightning-free`, `ling-3.0-flash-fin-free`, `big-pickle`, all verified resolvable); every turn's OpenCode session record is captured from the JSON event stream and deleted fire-and-forget (one-shot turns after each turn, session turns at teardown or on restart, never failing the turn); the abort listener is detached on every exit path including error and timeout; and every turn is bounded by an unconditional 3-minute internal timeout even when Pi supplies no `timeoutMs`.

## [agy-pi 0.2.1] — 2026-09-03

### Fixed

- **agy-pi**: Parse tab-separated `agy models` output as `id<TAB>name` so registered ids stay clean, effort variants collapse into one base family, and `agy --model` receives a real slug ([#86](https://github.com/luongnv89/pi-extensions/issues/86), via [#111](https://github.com/luongnv89/pi-extensions/pull/111)).
- **agy-pi**: Refresh the bundled fallback against the current CLI catalog: drop retired `gemini-3.5-flash` variants and add `gemini-3.8-flash` high/medium/low ([#91](https://github.com/luongnv89/pi-extensions/issues/91), via [#111](https://github.com/luongnv89/pi-extensions/pull/111)).
- **agy-pi**: Turn outcome is now derived from how the child process actually ended: a non-zero exit surfaces captured stderr as an error, a timed-out turn reports a timeout, and an aborted turn reports the aborted stop reason — only a genuinely empty successful run reports success. Every turn is bounded by an unconditional internal timeout whose timer is cleared on every exit path, the abort listener is detached from a cleanup block that runs on success, error, timeout and abort alike, and each output chunk emits one delta against a single stable content index instead of re-emitting the whole text ([#87](https://github.com/luongnv89/pi-extensions/issues/87), [#88](https://github.com/luongnv89/pi-extensions/issues/88), [#89](https://github.com/luongnv89/pi-extensions/issues/89), [#90](https://github.com/luongnv89/pi-extensions/issues/90), via [#112](https://github.com/luongnv89/pi-extensions/pull/112)).
- **agy-pi**: An oversized prompt keeps the selected model on the legacy stdin path instead of silently dropping `--model` and running on the CLI default ([#92](https://github.com/luongnv89/pi-extensions/issues/92), via [#113](https://github.com/luongnv89/pi-extensions/pull/113)).

### Fixed

- **grok-pi 1.4.1**: Windows turns no longer pass Pi's full prompt as `grok --single` argv. CreateProcess caps the command line at ~32KB, so even a one-word message hit `spawn ENAMETOOLONG` and grok-pi misreported it as a missing Grok CLI. Turns now write the prompt to a temp file and invoke `grok --prompt-file`. Also treat `~/.grok/bin/grok.exe` as an installed CLI, and prefer that path when `GROK_PI_BIN` is unset on Windows.

### Added

- **grok-pi 1.4.2**: Deterministic lifecycle tests for the temporary prompt-file cleanup in `streamGrokCli` — success, CLI-failure, timeout, and in-flight abort cases all assert that prompt files and temporary directories are removed.

### Changed

- **grok-pi 1.3.0**: Rewritten as a strict CLI-subprocess bridge — every model turn now spawns the official `grok --single … --tools "" --disable-web-search --permission-mode dontAsk --output-format json` binary instead of calling xAI's CLI proxy over HTTP with tokens extracted from `~/.grok/auth.json`. The extension no longer reads, refreshes, or spoofs any credentials or client headers (removes `bin/grok-api-key`, `bin/grok-client-version`, `bin/grok-user-agent`, `bin/grok-usage` and the direct billing API `/grok-pi usage` command), resolving the Acceptable Use Policy bot-access and bypass-clause exposure; real token usage/cost is parsed from the CLI's JSON output, thinking levels map to `--effort`, and tool calls remain prompt-bridged `<pi_tool_call>` markers executed by Pi.

### Added

- **cursor-pi extension**: New Cursor CLI provider bridge (`cursor-cli`) that exposes Cursor model ids (`auto`, `composer-2.5`, `gpt-5.3-codex-high`, and any account id via `CURSOR_PI_MODELS`) in Pi while routing every request through local `cursor-agent -p --output-format text --mode ask` with no HTTP API or built-in provider fallback. Verifies the CLI installation (`cursor-agent --version`) and login (`cursor-agent status`) at session start and on demand via `/cursor-pi verify`, warning with install guidance (`curl https://cursor.com/install | sh` + `cursor-agent login`) when either check fails. Tool calling is prompt-bridged with `<pi_tool_call>` markers executed by Pi; `/cursor-pi models` lists both registered and account-available ids; `/cursor-pi usage` shows plan tier and account info from `cursor-agent about`.
- **Harness environment checks**: `agy-pi`, `opencode-pi`, and `grok-pi` now verify their required external CLI at session start and warn with install guidance naming the missing harness; missing-binary stream failures in agy-pi report actionable setup steps instead of "No response from agy.", opencode-pi flags a missing CLI even when the `OPENCODE_PI_MODELS` fast path skipped discovery, and grok-pi distinguishes an uninstalled Grok CLI from a missing `grok login`, with a combined `Ready:` line in `/grok-pi status` (#53).
- **9router-pi**: Dynamic `9router` provider discovery from the local OpenAI-compatible `/v1/models` endpoint, with manual refresh and offline fallback support.

## [grok-pi 1.4.3] — 2026-09-03

### Changed

- **grok-pi**: Refreshed the bundled fallback catalog against an authenticated Grok CLI 1.0.14 listing. The CLI offered only `grok-4.6` and `grok-4.5`, so the retired Composer 2.5 and Grok Build defaults were removed ([#99](https://github.com/luongnv89/pi-extensions/issues/99), via [#110](https://github.com/luongnv89/pi-extensions/pull/110)).

### Fixed

- **grok-pi**: Model registration now reads real input/output/cache rates from CLI metadata instead of always reporting zero, and `GROK_PI_MODELS` selections retain matching cached context and reasoning metadata ([#97](https://github.com/luongnv89/pi-extensions/issues/97), [#98](https://github.com/luongnv89/pi-extensions/issues/98), via [#110](https://github.com/luongnv89/pi-extensions/pull/110)).

## [advisor-pi 1.1.0] — 2026-09-03

### Added

- **advisor-pi**: Bound the transcript sent on each advisor call ([#96](https://github.com/luongnv89/pi-extensions/issues/96), via [#108](https://github.com/luongnv89/pi-extensions/pull/108), part of [#82](https://github.com/luongnv89/pi-extensions/issues/82)). A configurable `max-transcript-chars` limit (default 20000, `/advisor-pi max-transcript-chars <n>`) keeps the most recent context and marks truncated output, so per-call cost no longer grows with session length.
- **advisor-pi**: Runnable test suite matching sibling convention ([#95](https://github.com/luongnv89/pi-extensions/issues/95), via [#109](https://github.com/luongnv89/pi-extensions/pull/109), part of [#82](https://github.com/luongnv89/pi-extensions/issues/82)). `npm test` runs 32 tests covering model-spec parsing, config parsing, state persistence, the legacy migration, model fallback, and transcript truncation.

### Fixed

- **advisor-pi**: Validate the configured advisor model at load and fall back with a visible notice instead of failing every call with model-not-found on a default install ([#93](https://github.com/luongnv89/pi-extensions/issues/93), via [#107](https://github.com/luongnv89/pi-extensions/pull/107), part of [#82](https://github.com/luongnv89/pi-extensions/issues/82)).
- **advisor-pi**: Check the migration target against the registry before rewriting stored config, so a resolving stored model is never replaced by one that does not resolve ([#94](https://github.com/luongnv89/pi-extensions/issues/94), via [#107](https://github.com/luongnv89/pi-extensions/pull/107), part of [#82](https://github.com/luongnv89/pi-extensions/issues/82)).

## [timestamp-pi 0.2.1] — 2026-09-03

### Changed

- **timestamp-pi**: Pause the refresh interval while the cache status is idle ([#101](https://github.com/luongnv89/pi-extensions/issues/101), via [#105](https://github.com/luongnv89/pi-extensions/pull/105), part of [#85](https://github.com/luongnv89/pi-extensions/issues/85)). The one-second interval now runs only while there is something to display and resumes when cache activity starts; the timer is still cleared on unmount.
- **timestamp-pi**: Extend relative age formatting beyond hours to days ([#102](https://github.com/luongnv89/pi-extensions/issues/102), via [#106](https://github.com/luongnv89/pi-extensions/pull/106), part of [#85](https://github.com/luongnv89/pi-extensions/issues/85)). Ages of a day or more show as `Nd ago`; shorter formats are unchanged.

## [statusline-pi 1.3.1] — 2026-09-03

### Fixed

- **statusline-pi**: Price historical turns with the model that produced them ([#100](https://github.com/luongnv89/pi-extensions/issues/100), via [#104](https://github.com/luongnv89/pi-extensions/pull/104)). Re-aggregating the session on a model switch no longer reprices earlier turns at the newly selected model's rates, and the unpriced indicator reflects the models actually used instead of only the current one. Turns whose provider reported a cost were already protected; turns priced from registry rates now keep their originating model's rates.

## [cache-warm 0.2.0] — 2026-08-28

### Changed

- **cache-warm**: Keep-alive is opt-in again and starts off in every session. Each ping appends a unique `#w <iso>-<id>` suffix. An hourly send cap is on when warming is enabled (15/hour by default; `/cache-warm rate on|off`, `CACHE_WARM_RATE_LIMIT`, `CACHE_WARM_MAX_PER_HOUR`).

### Fixed

- **cache-warm**: The default rolling-hour cap now permits the full four-minute short-cache refresh cadence (15/hour instead of 12/hour), rather than eventually blocking long enough to force a cache miss.

## [statusline-pi 1.3.0] — 2026-08-28

### Added

- **statusline-pi**: Shows a one-time warning when an OpenAI GPT model reaches 272,000 context tokens, the reported OpenAI pricing breakpoint where the same token costs double. The warning can appear again after a later threshold crossing ([#62](https://github.com/luongnv89/pi-extensions/pull/62), closes [#61](https://github.com/luongnv89/pi-extensions/issues/61)).

## [cache-warm 0.1.1] — 2026-08-24

### Changed

- **cache-warm**: Keep-alive is enabled by default for new sessions. It now auto-stops after 30 minutes of idle time (configurable via `/cache-warm duration` or `CACHE_WARM_DURATION`); `/cache-warm duration` reports or sets the limit, and `/cache-warm on` clears a suppressed epoch (#55).

## [cache-warm 0.1.0] — 2026-08-23

### Added

- **cache-warm**: Prompt-cache keep-alive extension (`/cache-warm on`, `off`, `status`, `metrics`) with avoided-miss and estimated net USD-saved metrics, shipped as a separate package from timestamp-pi and disabled by default (#51).

## [0.2.0] — 2026-08-21

### Added

- **Packaging guard**: `scripts/check-packaging.mjs` verifies every extension's `pi.extensions` entries are covered by its npm `files` allowlist; wired into `publish-npm-extensions.sh` as a pre-publish gate.

### Added

- **npm releases**: `claude-code-pi` 1.0.0 and `subagents-pi` 1.0.0 published for the first time; `statusline-pi` 1.2.1 and `opencode-pi` 1.1.4 republished with the fixes below. `publish-npm-extensions.sh` now covers all nine extensions (`scripts/publish-npm-extensions.sh:12`).

### Changed

- **publish-npm-extensions.sh**: Covers all nine extensions — including npm-packaged but not-yet-published `agy-pi` and `timestamp-pi`, whose first script run performs their initial npm publish — and uses npm's browser-based 2FA authorization by default (open the printed `npmjs.com/auth/cli/…` link); the OTP argument remains as a legacy fallback.
- **README**: Document npm install via `pi install npm:<package>` and table of published extensions.
- **Extension READMEs** (npm packages): Unified install section — npm link, `pi install` / pin / `-l` / `-e`, `pi list` / `update` / `remove`, git fallback.
- **npm / pi.dev gallery**: `pi-package` keyword and `pi.image` on published extensions; DEVELOPMENT.md gallery checklist. Bump patch versions locally (publish with `npm publish --otp=…`).
- **README / assets**: Screenshot gallery on root README; richer images in extension READMEs; normalize `claude-code-cli.png` and `statusline-pi-2-lines.png` filenames.

### Removed

- **hermes-pi extension**: Removed from the repository along with its theme (`themes/hermes-agent.json`) and docs.
- **apple-fm-pi extension**: Removed from the repository along with its docs and vendored fm-proxy. To use Apple Foundation Models, run `fm serve` manually and register the model via `models.json`.

## [claude-code-pi 1.0.1] — 2026-08-21

### Changed

- **claude-code-pi**: Added the `pi-package` npm keyword so the package is discoverable on the pi.dev/packages gallery (`extensions/claude-code-pi/package.json`).

## [claude-code-pi 1.0.0] — 2026-08-21

### Added

- **claude-code-pi**: First npm release. Bridges Claude Code CLI model aliases into Pi through local `claude -p` calls, with no SDK/API fallback path.

## [subagents-pi 1.0.0] — 2026-08-21

### Added

- **subagents-pi**: First npm release. Fleet metrics panel for managed subagents — per-agent context usage, output TPS, model, and thinking level (companion to `@tintinweb/pi-subagents`); terminal agents hide as soon as they finish.

## [statusline-pi 1.2.1] — 2026-08-21

### Fixed

- **statusline-pi**: Published npm package omitted `src/` while `pi.extensions` pointed at `./src/index.ts`, so the extension silently failed to load from `pi install npm:statusline-pi`. `src` is now shipped in the tarball (#32).

## [opencode-pi 1.1.4] — 2026-08-21

### Fixed

- **opencode-pi**: Register the API handler for `opencode-cli-runner` so bridged requests resolve instead of failing with an unknown-handler error (#38).
- **opencode-pi**: Malformed `<pi_tool_call>` markers (truncated JSON, unclosed markers) no longer hard-fail the whole turn. Valid sibling tool calls still execute, unrecoverable marker text is stripped from the displayed response, and a corrective diagnostic is only raised when no payload can be salvaged (#39).

## [grok-pi 1.2.0] — 2026-08-13

### Added

- **grok-pi**: `/grok-pi usage` reads the live credits API (`/v1/billing?format=credits`) and shows the per-product reset-allowance bank (`GrokBuild`, `GrokChat`). Duplicate overall credit bars are omitted when they match a single product pool.

## [advisor-pi 1.0.3] — 2026-08-13

### Changed

- **advisor-pi**: Default advisor model is `openai-codex/gpt-5.6-sol` with configurable thinking; status shows the selected model and a higher default max-uses.

## [statusline-pi 1.2.0] — 2026-08-13

### Added

- **statusline-pi**: Pixel-art Pac-Man / native context-zone icons in the footer.

### Changed

- **statusline-pi**: Token speed label is `tps` instead of `tok/s`.

## [opencode-pi 1.1.3] — 2026-08-13

### Fixed

- **opencode-pi**: Recover valid tool calls when models JSON-quote the full marker, vary the closing tag, or omit the closing tag after a complete payload; truncated and ambiguous markers remain rejected. Preserve model capabilities across the tool-call bridge.

## [grok-pi 1.1.0] — 2026-08-13

### Added

- **grok-pi**: Thinking levels for Grok CLI reasoning models (`low` / `medium` / `high` / `xhigh` when advertised). Shift+Tab, `/settings`, and `--thinking` map to Grok `reasoning.effort`.
- **grok-pi**: `/grok-pi usage` subscription card and cache-driven model catalog (Grok 4.6 / 4.5).

## [npm extensions] — 2026-06-19

### Added

- **npm**: Published `advisor-pi@1.0.0`, `grok-pi@1.0.0`, `model-debugger@1.0.0`, `opencode-pi@1.1.0`.
- **model-debugger**: `pi` manifest, `publishConfig`, and repo metadata for npm.
- **grok-pi** / **opencode-pi**: `prepublishOnly` build script.

## [statusline-pi 1.1.0] — 2026-06-19

### Added

- **statusline-pi**: Host **CPU** and **MEM** utilization in the footer (`CPU 42% · MEM 68%`), refreshed every 5 seconds with threshold-based colors.
- **statusline-pi**: Estimated accumulated **session cost** (USD) from per-turn token usage and model catalog rates.
- **statusline-pi**: Average model **response speed** (`tok/s`), including in-progress streaming responses.

### Changed

- **statusline-pi**: Responsive multi-line footer layout for narrow terminals.

## [1.0.0] — 2026-05-22

### Added

- **apple-fm-pi extension**: Apple FM bridge with in-process fm-proxy tool-schema fix (default direct `fm serve` :1976); optional `APPLE_FM_PI_USE_PROXY` for full HTTP proxy; `/apple-fm-pi launch-terminal` for PCC.
- **advisor-pi extension**: Advisor-style strategic guidance tool that lets the executor consult a configured higher-capability model for planning, review, and course correction.
- **advisor-pi configuration**: `/advisor-pi` command plus CLI flags for advisor model, max uses, and cache preference.
- **claude-code-pi extension**: Claude Code CLI provider bridge that exposes Claude Code model aliases in Pi while strictly routing every request and response through local `claude -p` with no SDK/API fallback.
- **opencode-pi extension**: OpenCode CLI provider bridge for free OpenCode models without OpenCode login, with prompt-bridged Pi tool calls and OpenCode tools disabled.
- **statusline-pi extension**: Compact custom footer with git branch, changed files count, PR number, context window usage, context zone, and provider/model display.
- **statusline-pi commands**: `/statusline-pi` toggle and `/statusline-refresh` force-refresh.
- **Neon Green theme**: Futuristic dark theme with neon green, cyan, and magenta accents.
- **Neon Green Light theme**: Softer light variant of the neon green theme.
- **Install script**: One-command `install.sh` with interactive and automated (`--auto`) modes, `--keep`, `--dry-run`, `--repo-url`, and `--branch` flags.
- **npm convenience scripts**: `install-all`, `install-extensions`, `install-themes` for local development.
