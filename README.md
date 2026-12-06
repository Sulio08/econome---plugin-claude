# econome

A Claude Code plugin that cuts token usage without changing how you work.
It runs passively through hooks: no extra commands to remember, no summarizer
model calls. Everything can be tuned or turned off with `/eco`.

> The in-app messages (`/eco` output, status line, toasts) are currently in French.

## What it does

| # | Feature | How it saves tokens |
|---|---------|---------------------|
| 1 | **Terse reply style** | Adds a short, cached system-prompt section asking for direct, compact answers. Output tokens are the most expensive ones. Two levels: `court` and `ultra` (default). |
| 2 | **Adaptive effort** | On short, simple prompts (≤ 20 words, no code, paths or coding keywords) the request's thinking effort is lowered to `low`. |
| 3 | **Tool output cleanup** | Strips ANSI codes, trailing spaces and blank-line runs. Results over 4,000 chars keep their first 1,600 and last 1,000 chars. `Read`, `Edit`, `Write` and `NotebookEdit` are never touched. |
| 4 | **Reminder dedup** | Hook context repeated word for word on every prompt (plugin reminders, recalls) is kept in full once, then replaced by a one-line pointer. Long ones are capped at 1,200 chars. |
| 5 | **Journal compaction** | Past a context threshold (30k tokens by default), older exchanges are folded into one line each (`Q: … \| Done: … \| A: …`). The last 2 exchanges stay whole. No summarizer call, so compaction is instant and free. Older journal lines move to an archive searchable with `mem_find`. `/compact <instructions>` still uses Claude Code's own summary. |
| 6 | **On-demand tools** | Tools unused for 7 days are deferred behind `ToolSearch`, so their schemas are not re-sent with every request. Core tools (`Bash`, `Read`, `Edit`, …) always stay loaded. |
| 7 | **Cheaper subagents** | When the main model is Opus (or Fable) and a subagent call names no model: `general-purpose` runs on Sonnet and `Explore` on Haiku. Forks and plugin agents keep their model. |
| 8 | **Compact memory** | Three tools (`mem_save`, `mem_find`, `mem_forget`) store one-line facts outside the context. Matching facts and archived exchanges are attached to a prompt only when its keywords match. |
| 9 | **Budget meter** | Measures real token usage per request (input, cache reads/writes, output, subagents) and shows an estimate of what was avoided. |

## Install

Requires a Claude Code version that supports plugin hook modules (`hooks/register.ts`).

```
/plugin marketplace add Sulio08/econome---plugin-claude
/plugin install econome@econome
```

Or clone the repo and add the folder as a local marketplace:

```
git clone https://github.com/Sulio08/econome---plugin-claude
/plugin marketplace add ./econome---plugin-claude
/plugin install econome@econome
```

Restart the session (or start a new one) after installing.

## Usage

The status line shows `econome <style>: ~Nk évités · sortie ~N/req`
(tokens avoided so far, average output tokens per request).

| Command | Effect |
|---------|--------|
| `/eco` or `/eco stats` | Settings, budget meter, savings per feature, usage per style |
| `/eco style off\|court\|ultra` | Reply style (next thread) |
| `/eco effort auto\|off` | Adaptive effort |
| `/eco dedup on\|off` | Reminder dedup |
| `/eco compact journal\|off` | Journal compaction |
| `/eco seuil 30-900` | Compaction threshold, in thousands of tokens |
| `/eco garder 1-10` | Exchanges kept whole after a compaction |
| `/eco compacte` | Compact now |
| `/eco outils auto\|off` | On-demand tools (next thread or `/clear`) |
| `/eco jours 1-90` | Days of non-use before a tool is deferred |
| `/eco agents auto\|off` | Cheaper subagent models |
| `/eco hide <prefix>` / `/eco show <prefix>` | Hide or show a tool family, e.g. `mcp__slack` |
| `/eco audit` | System-prompt size per section and tool count per family |
| `/eco mem` | List saved facts |
| `/eco reset` | Reset the statistics |

## Default settings

```ts
style: 'ultra', effort: 'auto', dedup: true,
compact: 'journal', seuil: 30, garder: 2,
outils: 'auto', jours: 7, agents: 'auto'
```

Settings, memory, archive and statistics live in the plugin's own store on
your machine. Nothing is sent anywhere.

## How it works

Everything is in [`hooks/register.ts`](hooks/register.ts), one handler per
Claude Code hook:

| Hook | Role |
|------|------|
| `prompt.compose` | Adds the style section and the memory index to the system prompt |
| `prompt.submit` | Classifies the prompt (simple or not), attaches matching facts and archived exchanges |
| `turn.step` | Lowers effort on simple prompts, records token usage |
| `session.append` (`tool-result`) | Cleans and trims tool output |
| `session.append` (`hook-context`) | Dedups repeated reminders |
| `turn.complete` / `session.compact` | Triggers and performs journal compaction |
| `tool.list` / `tool.describe` | Hides tool families, defers unused tools |
| `agent.spawn` | Picks a cheaper model for subagents |
| `tool.call` | Implements `mem_save`, `mem_find`, `mem_forget` |
| `command.run` | The `/eco` command |

Every handler falls back to the default behavior if it throws, so a bug in
econome never blocks a turn. Setup errors are shown in `/eco stats`.

## Caveats

- Savings figures are estimates (≈ 4 chars per token, weighted costs).
- The simple-prompt detector uses French and English keywords.
- Trimmed tool output loses its middle part; the model is told how much was cut.
- Journal compaction keeps what was asked, which files were read or edited, and the gist of each answer, not the full detail.

## Development

Type-check with the plugin type stubs (generated into `.claude-plugin/types/`, not committed):

```
npx tsc -p tsconfig.json
```

## Author

[Sulio08](https://github.com/Sulio08)
