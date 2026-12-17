# Remote Build VM Sentinel (Optional)

If you run Pi and heavy builds on a GCE Compute Engine VM, you can run `src/sentinel/cli.ts` on a small always-on GCE VM (for example an `e2-micro` on a private Tailscale network) to suspend the build VM when idle and wake it on demand.

While the build VM is asleep, the sentinel polls your watched PRs and active flow PRs with `gh` (reusing `pi-shepherd`'s own GraphQL and check-classification logic) and resumes the VM when a review, comment, approval, CI transition, merge-queue event, or scheduled wake time occurs.

## 1. Run the sentinel daemon

Requirements: a small GCE VM (e.g. `e2-micro`) whose attached service account can get/suspend/resume/start/stop the build VM (e.g. `roles/compute.instanceAdmin.v1` scoped to that instance — auth uses the GCE metadata server), Node `>= 22.18`, and authenticated `gh`.

From a clone (no `npm install` needed):

```bash
SENTINEL_GCP_PROJECT="your-gcp-project" \
SENTINEL_GCP_ZONE="europe-west4-a" \
SENTINEL_GCP_INSTANCE="your-build-vm" \
SENTINEL_TOKEN="shared-secret" \
node src/sentinel/cli.ts
```

Environment variables:

| Variable | Default | Notes |
| --- | --- | --- |
| `SENTINEL_GCP_PROJECT` | *(required)* | GCP project ID |
| `SENTINEL_GCP_ZONE` | *(required)* | Compute Engine zone |
| `SENTINEL_GCP_INSTANCE` | *(required)* | Target build VM name |
| `SENTINEL_BIND` | `tailscale ip -4` or `127.0.0.1` | Bind address (never expose publicly) |
| `SENTINEL_PORT` | `8090` | HTTP listen port |
| `SENTINEL_POLL_MS` | `180000` | GitHub poll interval while sleeping (min `15000`) |
| `SENTINEL_STATE_PATH` | `~/.pi/agent/shepherd/sentinel-state.json` | Persisted nap state across restarts |
| `SENTINEL_TOKEN` | *(unset)* | Optional `Authorization: Bearer <token>` secret |

## 2. Configure the build VM

Add a `sentinel` block to the build VM's `~/.pi/agent/shepherd/host.json`:

```json
{
  "sentinel": {
    "url": "http://pi-sentinel:8090",
    "token": "shared-secret",
    "sleepMode": "suspend",
    "autoNapIdleMin": 0,
    "defaultNapDuration": "3h",
    "overnightWakeHour": 8,
    "compactBeforeNapPercent": 30
  }
}
```

- `sleepMode`: `"suspend"` (default): GCE suspend, which keeps memory so Pi and terminal sessions survive; or `"stop"` (clean shutdown; terminates running processes). `"suspend"` never silently falls back to `"stop"`.
- `autoNapIdleMin`: `0` (disabled by default). Set a positive number of minutes to auto-nap once Shepherd activity across all live Pi sessions on this host and interactive PTY keyboard input have been idle for that window and no local builds or sibling sessions are active. The lowest-PID armed session coordinates sleep automatically, unions every live session's watched PRs, active flow PRs, and per-repo `ignoreChecks`/`botLogins` into the sentinel watch set, and wakes the VM if any session's PR changes. An open but idle terminal does not block sleep. Linux only; build detection covers Gradle, Maven, and `podman run|build`.
- `defaultNapDuration` / `overnightWakeHour`: auto-naps between `19:00` and `overnightWakeHour` local time wake at `overnightWakeHour:00` (default `8` = `08:00`); otherwise they use `defaultNapDuration` (default `"3h"`). Auto-naps are skipped if the computed wake time is less than 15 minutes away.
- `compactBeforeNapPercent`: `30` (default; `0` disables). Right before hibernating, idle Pi sessions on this host at or above this context percentage compact in parallel (up to 5 minutes, failing open on timeout/error) so they resume with a fresh context after sleep. Active mid-turn sibling sessions defer auto-nap instead of being interrupted.

## 3. Usage & HTTP endpoints

From Pi on the build VM:

- `/shepherd nap 45m` or `/shepherd nap 08:30` (add `--force` to bypass local safety blockers)
- `shepherd({ action: "nap", duration: "3h", wakeOn: "any" | "ci_settled" | "timer_only", reason: "..." })`

HTTP API on the sentinel:

- `GET /health` or `GET /status` (`?refresh=1` queries live GCP status)
- `POST /nap` — schedules sleep (called by Pi)
- `POST /wake` — wakes the VM and blocks until `RUNNING` (≤90s). Optional JSON body: `{"reason": "..."}` (useful in an SSH auto-wake wrapper)
- `POST /cancel` — cancels the nap and wakes the VM if it is already asleep
