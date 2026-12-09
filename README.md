# pi-shepherd

A self-contained [Pi](https://pi.dev/) extension for shepherding GitHub epics and stacked PRs through CI, reviews, and merge queues up to each milestone deadline.

## Features

- **Right-hand Epic & PR Sidebar** (`Alt+W` / `/sidebar`):
  - Floating, non-capturing, mouse-wheel-scrollable overlay with clickable OSC 8 links.
  - Renders your GitHub epic as a nested tree (`Epic → Feature → Task → Open PRs`) with native GitHub `Issue.status`, milestone deadline timetable bars (`milestone.dueOn`), bottom-to-top stacked PR ordering (`PR` roots vs `↳` children + cross-issue `↑<pr>` links), and live CI/MQ/conflict/review/thread badges.
  - Works in plain git repos without an epic config too — displays your watched PRs directly.
- **Idle-waking PR Backlog** (`shepherd` tool + `/shepherd`):
  - Polls GitHub via batched `gh api graphql` while Pi is idle (no background daemon) and wakes the agent one event at a time when `auto` is armed.
  - Detects bot, human, and PR-author review feedback, bare approvals (`pr_approved`), sticky flaky-test bot alerts (`flaky_test`), real CI failures (ignoring `CANCELLED`-only rollups and configured `ignoreChecks`), merge conflicts, merge-queue ejections, merges (with stacked child detection), and one-shot CI-green triggers (`copilotOnGreen` / `notifyOnGreen`).
  - Single durable per-project store in `~/.pi/agent/shepherd/<slug>-<hash>.json` (safe across sibling Pi sessions in the same folder).

## Requirements

- [GitHub CLI (`gh`)](https://cli.github.com/) authenticated (`gh auth status`)
- Pi `>= 1.8.0`

## Install

```bash
pi install git:github.com/lenaschoenburg/pi-shepherd
```

Or clone locally and install from path:

```bash
pi install ./pi-shepherd
```

## Optional project config (`.shepherd.json`)

Place `.shepherd.json` in a project or working directory (searched upward to `$HOME`) to enable the nested epic tree and project-specific check filters:

```json
{
  "label": "My Epic",
  "repo": "owner/repo",
  "epic": 12345,
  "trackedPrs": [12399],
  "ignoreChecks": [
    { "workflow": "License Check", "whenStacked": true }
  ]
}
```

- `repo` + `epic` — enables the nested GitHub issue + PR tree and `/shepherd epic`.
- `trackedPrs` *(optional)* — additional PR numbers to track even if not cross-referenced on the epic.
- `ignoreChecks` *(optional)* — CI checks/workflows to ignore (`workflow`, `name`, or `namePrefix`, optionally scoped with `"whenStacked": true` for PRs not targeting `main`/`master`).

## Controls

| Control | Action |
| --- | --- |
| `Alt+W` | Toggle the right-hand sidebar |
| `/sidebar [show\|hide\|toggle\|refresh]` | Control or refresh the sidebar |
| `/shepherd [on\|off\|epic\|refresh\|#pr]` | Manage watched PRs, backlog, and auto-wake |
| Header buttons `[auto:on/off]` `[↻]` `[×]` | Click to toggle auto-wake, refresh, or hide |
| Mouse wheel | Scroll the sidebar independently |

## Sidebar cues

- **Issues:** native status (`rev` / `wip` / `todo` / `bklg`) + blue `#issue`
- **PRs:** `PR` (targets `main`/`master`) or `↳` (stacked child; `↑<num>` when stacked on a PR in another issue)
- **CI & merge status:** `MQ` (merge queue) · `cf` (merge conflict) · `✓` (green) · `✗` (failing) · `◔` (pending)
- **Review & activity:** `ok` (approved) · `chg` (changes requested) · `drf` (draft) · `Nt` (unresolved threads) · `!` (parked for your ack) · `▶` (agent working) · `•` (queued) · `→c` (Copilot review armed on green)

## Tests

```bash
npm test
```

## License

MIT
