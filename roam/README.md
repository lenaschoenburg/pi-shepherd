# Shepherd

Open Shepherd from Home or the app switcher.

- **Inbox and Stacks** — expand a PR to see its feedback, checks and available actions. Answer a question, request a revision, retry, pause/resume or mark feedback seen. A failure override is distinct from marking a draft ready. For Ready, review the revision, configured reviewers and any trimming. For a reply, review the exact destination and public text. Roam cannot edit the reply or change reviewers. An acknowledgement means the runner received the decision, not that GitHub has applied it.
- **Projects** — send a question or task to the original CLI agent. **Discuss with…** on a PR starts a message with the PR reference. This is a real agent turn with the project's tools and permissions, not a read-only chat. A busy agent or unsent terminal input blocks sending; messages aren't queued. The last five Roam requests and their final text answers come from Pi's current context, not a second chat database. Compaction may drop earlier exchanges. Use the decision buttons, not chat, for approvals.
- **Reports** — read and compare committed project notes and PNGs from the local `~/Projects` Git repository, not working copies or raw exports.

Update the plugin and CLI together. Reload a stale page or session rather than repeating an unconfirmed action. A changed gate, session or revision must be reviewed again.

Run Pi Roam 1.12 and the CLI as the same trusted user on Linux. Create `~/.pi/agent/shepherd/desk` with mode 0700, install this directory as a local plugin and apply it. Reload the Shepherd extension in each idle project and arm it. Only the dispatch owner serves a project. Only Roam owners are admitted. This is not an isolation boundary against other processes or plugins running as you.

While the app is open, Roam reads live snapshots over private Unix sockets every five seconds. It never opens the flow databases or authenticates to GitHub. Browser input and runnable Roam workers contribute to Shepherd’s auto-nap clock. Idle tabs do not. Stopping Roam leaves CLI delivery intact. To opt out, disable the plugin, remove the desk directory and reload Pi.

Development: Node 26.15.1+, `npm ci --ignore-scripts`, `npm run check` (with `pi-roam` on PATH), `npm test`.
