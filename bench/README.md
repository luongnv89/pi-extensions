# Extension hot-path benchmark

In-process timings for the code the extensions run on every model turn or UI tick. Added by the
codebase-optimizer run of 2026-12-07 as its speed baseline.

```bash
# build first: the scenarios import each extension's dist/ (grok-pi is imported from src/)
for d in extensions/*/; do (cd "$d" && npm run build --if-present); done

node bench/run.mjs list
node bench/run.mjs time opencode-turn          # 2 warm-ups, 10 measured runs, JSON with median/min/max
node bench/run.mjs golden opencode-turn        # sha256 of the scenario's full output
node bench/run.mjs dump opencode-turn          # the full output
```

| Scenario | Covers |
| --- | --- |
| `opencode-turn` | opencode-pi: marker stream filter, tool-call parsing, model list parsing, transcript replay |
| `bridge-prompts` | claude-code-pi, cursor-pi, grok-pi, agy-pi: prompt serialization and CLI output parsing |
| `statusline-render` | statusline-pi: session cost aggregation and responsive footer layout |
| `panels-and-accounting` | subagents-pi fleet panel, timestamp-pi lines, pi-fusion usage accounting and routing |

Inputs come from fixed seeds in `inputs.mjs`, so every run sees the same bytes. One measured run
repeats the scenario `reps` times so it lasts at least 100 ms.

What this does not measure: a real turn also waits on an external CLI (`opencode`, `claude`,
`cursor-agent`, `grok`, `agy`) and on the model. That wait is outside this repository's code.
