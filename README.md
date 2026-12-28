<p align="center">
  <img src="assets/logo.svg" alt="pi-shepherd logo" width="140" height="140" />
</p>

<h1 align="center">pi-shepherd</h1>

<p align="center">
  A <a href="https://pi.dev/">Pi</a> extension for watching GitHub PRs, viewing epics and stacked PRs in a sidebar, and running durable per-PR delivery workflows.
</p>

## What it does

Polling runs inside Pi via batched `gh api graphql`. `pi-shepherd` adds three things:

1. **Sidebar (`Alt+W` / `/sidebar`)** — A floating right-hand overlay with two views (105+ columns; narrower panes use compact above-editor status):
   - **`stacks`**: groups open PRs by actual git merge base (`main` first, then each integration branch as a bottom-to-top merge chain `1..N`).
   - **`epic`**: renders a GitHub epic as `Epic → Feature → Task → Open PRs` with issue statuses and milestone due dates.
   Works in plain git repos without an epic config by showing your watched PRs.
2. **Idle-waking PR backlog (`shepherd` tool + `/shepherd`)** — Polls watched PRs while Pi is idle and, with `/shepherd on`, wakes the session one event at a time: reviews, comments, CI failures, conflicts, merge-queue ejections, merges, and one-shot `onGreen`.
3. **Durable PR delivery flows** — Optional single-PR workflows (`implement → simplify/review → draft PR → CI/bot loop → ready gate → human review loop`, ending when the PR is merged) checkpointed in SQLite via `@earendil-works/pi-durable`, including automatic stacked-PR base retargeting when a parent PR merges. Heavy local build steps are serialized host-wide across all Pi sessions with `maxConcurrentLocalSteps`.

With the [Roam integration](roam/README.md), `start` from a pinned coordinator creates **one native session per delivery**. Follow the PR card straight to its transcript, tools and subagents. Existing flows and CLI-only installations keep their original workers. No transcript migration or second GitHub poller.

State is stored per project under `~/.pi/agent/shepherd/` (`<slug>.json` and `<slug>.flows.sqlite`).

## Requirements

- [GitHub CLI (`gh`)](https://cli.github.com/) authenticated (`gh auth status`)
- Pi `>= 1.10.0`
- Node `>= 22.18` (for `npm test` / sentinel only)

## Install

```bash
pi install git:github.com/lenaschoenburg/pi-shepherd
```

Or install from a local clone:

```bash
pi install ./pi-shepherd
```

## Quick start

In any git repo with open PRs:

```text
/shepherd #123 #124      Watch specific PRs (add --backfill for existing unresolved threads)
/shepherd epic           Watch your open PRs in the epic (+ trackedPrs), or all your open PRs if no epic
/shepherd on             Turn on idle auto-wake and durable flow scheduling
Alt+W                    Toggle the right-hand sidebar
```

## Configuration

### Project config: `.shepherd.json`

Optional. Searched upward from the cwd, stopping before `$HOME`. Machine-independent, so you can commit it.

```json
{
  "repo": "owner/repo",
  "epic": 12345,
  "trackedPrs": [12399],
  "ignoreChecks": [{ "workflow": "License Check", "whenStacked": true }],
  "flow": {
    "models": { "review": "github-copilot/gpt-6.3-astra:xhigh" },
    "pr": { "labels": ["component/core"], "trimAutoReviewers": true }
  }
}
```

All keys are optional. Flow defaults (models, round limits) live in `src/flow/config.ts`.

- `repo` + `epic`: enables the nested GitHub issue tree and `/shepherd epic`.
- `trackedPrs`: extra PR numbers to track even if not linked from the epic.
- `ignoreChecks`: checks to ignore by `workflow`, `name`, or `namePrefix` (add `"whenStacked": true` to ignore only on PRs not targeting `main`/`master`).
- `botLogins`: optional list of GitHub user logins to treat as automation in watch and flow mode. GitHub Bot accounts are detected automatically. Switching repositories clears inherited logins.
- `flow`: overrides for durable PR delivery flows (`models`, `pr` metadata, `hooks`, and `ignoreChecks`).
- `dream`: optional project-memory consolidation. For example, `"dream": {"schedule":"08:30", "timeZone":"Europe/Berlin", "sources":["pi-sessions","atuin"]}` runs once daily at or after 08:30 Berlin time, including after a late wake. Omit `timeZone` for host time or set `"dream": null` to opt out. The armed session for the project owns scheduling. `autoApply` defaults to `false`. Optional `model`, `prompt` and `promptFile` (within the project) customize synthesis; only host-local `~/.pi/agent/shepherd/host.json` can set `dream.command`.
  - Native Pi transcripts (default) include the active session. With both sources enabled, Atuin supplements Pi with other harnesses; its Pi copies are ignored regardless of source order. Only completed user/assistant exchanges are considered, not partial turns, compaction summaries or dream reviews. First import takes a bounded recent window; later runs continue from the last successful checkpoint.
  - `/shepherd dream status` shows the next slot, last result, session and message counts, and last failure. `/shepherd dream run` processes new work now; `run --force` deliberately rereads the recent window. Verified proposals can wake the owning session for review when `autoApply` is enabled.

**Nested configs:** `.shepherd.json` files are discovered upward (stopping before `$HOME`) and merged outermost → innermost. A nested `.shepherd.json` scopes its own store and can overwrite any scalar/array field, clear inherited keys with `null` (or `[]` for arrays like `ignoreChecks`), or switch `repo` (which resets parent repo-scoped fields such as `epic`, `trackedPrs`, `ignoreChecks`, and `flow.pr`).

### Per-host overrides: `~/.pi/agent/shepherd/host.json`

Optional. Machine-specific limits and environment variables that don't belong in `.shepherd.json`:

```json
{
  "maxConcurrentLocalSteps": 3,
  "env": {
    "JAVA_HOME": "/path/to/java-25"
  }
}
```

`maxConcurrentLocalSteps` defaults to `0` (unlimited) and is enforced host-wide across all Pi sessions via PID-validated slot leases under `~/.pi/agent/shepherd/local-slots/`.

## Commands & controls

| Control | What it does |
| --- | --- |
| `Alt+W` | Toggle the right-hand sidebar |
| `/sidebar [stacks\|epic\|show\|hide\|toggle\|refresh]` | Switch sidebar view, show/hide, or refresh |
| `/shepherd` | Open the decision inbox; expand quiet reviews or manage watches and auto-wake |
| `/shepherd on` / `off` | Enable or pause idle auto-wake and durable flow runner |
| `/shepherd status [--poll] [--done]` | Show watched PRs, backlog, active flows, and sentinel status |
| `/shepherd watch [flowId]` | Inspect a running, parked or finished flow. `Enter` opens available actions, `[` / `]` switch flows, `↑` / `↓` scroll, `End` follows live output, `Esc` returns |
| `/shepherd epic [--backfill]` | Watch your open PRs in the configured epic (+ `trackedPrs`), or your open PRs in the repo |
| `/shepherd #123 [--backfill]` | Subscribe to one or more PR numbers |
| `/shepherd refresh` | Poll watched PRs and refresh the epic tree immediately |
| `/shepherd dream [status\|run\|review\|archive]` | Inspect, trigger, review, or archive periodic dream proposals (when `"dream"` is configured) |
| `/shepherd nap [duration]` | Request a remote build-VM nap (see [docs/sentinel.md](docs/sentinel.md)) |
| Sidebar header `[stacks/epic]` `[auto:on/off]` `[↻]` `[×]` | Click to switch view, toggle auto-wake, refresh, or hide |
| Mouse wheel | Scroll the sidebar independently |

**PR details:** Open a PR from the inbox to see its queue position, ETA, failing entries ahead, checks, reviews and branch. A delivery flow adds its live activity, costs, diff and gates to the same view. Flow polling refreshes the shared PR record without subscribing you to extra watch events. Older sessions fill in additional details on their next poll.

**Cancelled duplicates:** A failed job in a cancelled pull-request workflow stays pending while another run of the same workflow is active for the same PR, head and base as currently reported by GitHub. Open the replacement from the PR details. This never grants green on its own; an unmatched failure is actionable again when the replacement stops.

**CI estimates:** The countdown predicts time remaining. When the limiting job or workflow has at least three observations, its label also shows the range of its last eight full durations (or fewer if still learning). Identical rounded times are omitted. This is history, not a deadline.

**Inspector actions:** Only the session running the flow can act. Open a flow from the inbox or watch, then press `Enter` to review its current choices. Ready approval previews the effective reviewers. Answers and revision/retry notes are private. Finished flows are read-only.

**Public replies:** Only a single staged reply with one valid target can be confirmed. Review the destination and exact outgoing text, scrolling to the end if needed. The default is **Cancel**. Press `→` then `Enter` to post. If the gate changes, nothing is sent; inspect it again.

**Tool surface (`shepherd`):** `status`, `watch`, `done`, `park`, `start`, `inspect`, `reply`, `control`, `nap`.

`action: "reply"` uses `message` only for private answers or revision/retry guidance. Every gate needs an explicit decision except `ask_coordinator`. At a Ready gate use `approve` or `revise`. For substantial reviewer feedback, `decision: "reply"` without a message confirms the single displayed draft for its original target. For multiple or custom replies, use `gh` then `ignore`, or delegate with `revise`.

An active delivery flow owns passive automation for its repository and PR number, including while paused. Watching still updates status and ETAs, and explicit `onGreen` requests still fire.

For an explicit `onGreen` request, Shepherd also looks for `Found flaky tests!` warnings from successful checks on that commit, including earlier attempts. This best-effort note lists up to five test names (first eight annotations of up to 100 annotated checks from the first 400 checks). No artifacts are downloaded. A missing note does not guarantee a retry-free run, and warnings never change CI state.

## Sidebar legend

- **Issues:** `○` backlog/todo (gray) · `◐` in progress (yellow) · `◕` in review (blue) · `✓` done (purple)
- **PR review state** (color of `PR`/`↳`/`1..N` + `#number`): bold green = approved · bold red = changes requested · blue = in review · gray = draft
- **PR CI state** (icon): `✓` passing (green) · `✗` failing (red) · `◔` running (yellow)
- **Second line** (shown only when relevant): `merge conflict`, merge-queue position/ETA, CI ETA, `needs ack`, live flow step, or stack base (`epic` view).

Running Pi on a GCE build VM? See [docs/sentinel.md](docs/sentinel.md) to suspend it while idle.

## Optional Pi Roam app

[Shepherd for Roam](roam/README.md) adds a project view to Roam's native Coding workspaces and a cross-project inbox. Message existing project agents, act on live delivery gates, follow running work and compare committed plans and experiment reports in a browser. It connects to armed CLI sessions on the same machine. Roam is not required to run Shepherd or deliver PRs.

## Development

```bash
npm ci
npm test   # runs tsc --noEmit and node --test
```

## License

MIT
