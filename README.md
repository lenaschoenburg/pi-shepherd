<p align="center">
  <img src="assets/logo.svg" alt="pi-shepherd logo" width="140" height="140" />
</p>

<h1 align="center">pi-shepherd</h1>

<p align="center">
  A self-contained <a href="https://pi.dev/">Pi</a> extension for shepherding GitHub epics and stacked PRs through CI, reviews, and merge queues up to each milestone deadline.
</p>

## Features

- **Right-hand Epic & PR Sidebar** (`Alt+W` / `/sidebar`):
  - Floating, non-capturing, mouse-wheel-scrollable overlay with clickable OSC 8 links.
  - Two clickable views (`[stacks]` / `[epic]`):
    - **`stacks`** (default when open PRs exist): groups PRs by actual git merge base (`main` first with nested child PRs, then each integration base branch as a flat bottom-to-top merge chain `1..N` with clickable right-aligned `#issue` tags).
    - **`epic`**: renders your GitHub epic as a nested roadmap tree (`Epic → Feature → Task → Open PRs`) with native GitHub `Issue.status` and milestone deadline bars (`milestone.dueOn`).
  - Works in plain git repos without an epic config too — displays your watched PRs directly.
- **Idle-waking PR Backlog & Durable PR Delivery Flows** (unified `shepherd` tool + `/shepherd`):
  - Polls GitHub via batched `gh api graphql` while Pi is idle (no background daemon) and wakes the agent one event at a time when `auto` is armed.
  - Detects new PR reviews, threads, approvals, and comments (human, author, and bot — deduplicated by ID), real CI failures (ignoring `CANCELLED`-only rollups and configured `ignoreChecks`), merge conflicts, merge-queue ejections, merges (with stacked child detection), and one-shot `onGreen` wakes.
  - Built-in `@earendil-works/pi-durable` single-PR delivery workflows (`start`, `inspect`, `reply`, `control`) with local build-slot serialization (`maxConcurrentLocalSteps`), empirical CI & merge-queue ETAs, and live status in the sidebar & above-editor widget.
  - All per-project state lives under `~/.pi/agent/shepherd/` (`<slug>.json` + `<slug>.flows.sqlite`).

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

## Project config (`.shepherd.json`) & per-host overrides (`~/.pi/agent/shepherd/host.json`)

Place `.shepherd.json` in a project directory (searched upward to `$HOME`) to configure the epic tree, check filters, and optional durable PR delivery defaults:

```json
{
  "label": "My Epic",
  "repo": "owner/repo",
  "epic": 12345,
  "trackedPrs": [12399],
  "ignoreChecks": [
    { "workflow": "License Check", "whenStacked": true }
  ],
  "flow": {
    "defaultBranch": "main",
    "maxReviewRounds": 4,
    "maxBotFixRounds": 4,
    "maxTurnsPerStep": 160,
    "models": {
      "implement": "github-copilot/gpt-6.3-astra:high",
      "review": "github-copilot/claude-opus-5.5:high",
      "describe": "github-copilot/gemini-4-neon:high",
      "ciTriage": "github-copilot/claude-sonnet-5.5:medium"
    },
    "pr": {
      "labels": ["component/core"],
      "trimAutoReviewers": true,
      "copilotReview": "ADAPTIVE"
    }
  }
}
```

Keep machine-specific knobs out of `.shepherd.json` by placing them once in **`~/.pi/agent/shepherd/host.json`**:

```json
{
  "maxConcurrentLocalSteps": 3,
  "defaultBashTimeoutSec": 900,
  "env": {
    "JAVA_HOME": "/home/user/.local/share/mise/installs/java/25"
  }
}
```

- `repo` + `epic` — enables the nested GitHub issue + PR tree and `/shepherd epic`.
- `trackedPrs` *(optional)* — additional PR numbers to track even if not cross-referenced on the epic.
- `ignoreChecks` *(optional)* — CI checks/workflows to ignore (`workflow`, `name`, or `namePrefix`, optionally scoped with `"whenStacked": true` for PRs not targeting `main`/`master`).
- `flow` *(optional)* — project-specific PR delivery defaults (models, labels, projects, reviewers, Copilot review effort, native GitHub `Issue.status` IDs).

## Controls

| Control | Action |
| --- | --- |
| `Alt+W` | Toggle the right-hand sidebar |
| `/sidebar [stacks\|epic\|show\|hide\|toggle\|refresh]` | Switch view, control, or refresh the sidebar |
| `/shepherd [on\|off\|status\|watch\|nap\|epic\|refresh\|#pr]` | Manage watched PRs, backlog, live agent watch overlay, ETA calibration, and auto-wake |
| `shepherd` LLM tool | `status`, `watch`, `done`, `park`, `start`, `inspect`, `reply`, `control`, `nap` |
| Header buttons `[stacks/epic]` `[auto:on/off]` `[↻]` `[×]` | Click to switch view, toggle auto-wake, refresh, or hide |
| Mouse wheel | Scroll the sidebar independently |

## Optional build VM naps

Run `src/sentinel/cli.ts` on a separate always-on host with GitHub and Compute Engine access. Add a `sentinel` entry to the build VM's `~/.pi/agent/shepherd/host.json`, e.g. `{"sentinel":{"url":"http://pi-sentinel:8090","sleepMode":"suspend","autoNapIdleMin":0,"defaultNapDuration":"3h","overnightWakeHour":8}}`. Use a private network and set `token` to match `SENTINEL_TOKEN`.

`/shepherd nap 45m` or `shepherd({action:"nap", duration:"08:30"})` requests a nap until a watched event or the deadline. `wakeOn` can be `any` (default), `ci_settled`, or `timer_only`. **Suspend** preserves live sessions; explicit **stop** terminates them and is never a fallback. Auto-nap is disabled by default. A positive `autoNapIdleMin` enables it for the armed runner owner after both Shepherd and terminal input are idle, subject to build checks. An attached but idle terminal does not block sleep.

## Sidebar cues (GitHub color coding)

- **Views:** **`[stacks]`** groups PRs by real git merge base (`main` first, then each integration base branch as a flat `1..N` chain); **`[epic]`** shows the milestone-grouped Epic → Feature → Task → PR tree.
- **Issues:** `○` backlog/todo (gray) · `◐` in progress (yellow) · `◕` in review (blue) · `✓` done/closed (purple)
- **PRs (two orthogonal channels on line 1):**
  - **Review state (`PR`/`↳`/`1..N` + `#number` color):** **bold green** = approved · **bold red** = changes requested · **blue** = in review · **gray** = draft
  - **CI state (icon):** `✓` passing (green) · `✗` failing (red) · `◔` running (yellow)
  - A muted second line appears only for rare states not covered by those two channels (`merge conflict`, `in merge queue`, `needs ack`, and in `epic` view `stacked on #…` / `on <base>`).

## Tests

```bash
npm test
```

## License

MIT
