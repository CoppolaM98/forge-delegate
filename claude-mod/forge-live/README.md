# forge-live

A Claude Code mod that shows what a [forge-delegate](../../README.md) agent is doing while it
works, the way a subagent's progress shows.

- **A band pinned above the prompt**, one line by default:
  `⚒ forge · running 23s · 4 tools · 💭 …the thought being written right now  [▸ more]`.
  It adds nothing to the transcript. After a run finishes it keeps a `done` line until your next
  prompt.
- **`▸ more` or `/forge-live`** expands the band to the last 8 steps (💭 reasoning, 🔧 tool calls,
  💬 answers, ⚠ retries, ↻ fallbacks) plus the live thought. Use it again to collapse.
- **`/forge-live-pane`** opens the latest run in full in a side pane.

## Requirements

- This fork of forge-delegate. The mod reads the run logs it writes to
  `~/.forge-delegate/runs/inline_*.log`, including the live `reasoning_delta` lines and the
  `forge_meta` first line it uses to match its own run when other sessions delegate at the same
  time. Upstream forge-delegate writes neither.
- Claude Code with mod (function hook) support.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install forge-live --marketplace CoppolaM98/forge-delegate
```

Answer `y` to add the marketplace, then choose the user scope. From a shell:

```
claude plugin install forge-live --marketplace CoppolaM98/forge-delegate
```

## Limits

- It follows inline delegations only. A `background: true` delegation returns at once and is not
  shown; use `check_delegation` or `forge-delegate watch <job_id>` for those.
- With several delegations running, the band shows the newest one and `(+N more)`.

## License

MIT
