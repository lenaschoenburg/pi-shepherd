# Shepherd

Open Shepherd from Home or the app switcher. **Projects** lists your local Roam Coding projects and offers **Create private project** for unlinked CLI sessions and saved folders (`~/Projects/<name>/.shepherd.json`). This creates only the native workspace, not a new agent, worktree or copy of a CLI conversation. Open it and choose **Open here by default** to make Shepherd its landing view. Bookmark the workspace, not a temporary CLI session link.

## Start a native project conversation

1. Open a project → **Conversations**. Choose a model in Roam, or add a provider through the model picker. No CLI credentials are copied.
2. Choose **Preview CLI import** when the original session is idle, **Paste handoff**, or **Start empty**. If you already have a suitable native thread, choose **Use as main** instead. That sets a personal Roam mark, not a rename or a new agent.
3. For an import, review and edit the text before **Import into new private session**. This saves one labelled history entry using Roam's own Durable worker. It doesn't run a prompt. The first message you send will give the model this context. Remove private material, stale instructions and obsolete approvals before importing.
4. Use **Continue in Roam** for ongoing work. **New side conversation** is for an independent investigation: separate context, same folder, not a separate worktree. **Unset as main** leaves the conversation intact. If a creation or import isn't confirmed, inspect the conversation list first rather than repeating it.

The preview is a bounded handoff (128,000 characters), not a JSONL migration. It includes Pi's latest active compaction summary without its trailing file inventories, then completed exchanges (including Roam requests) and separately labelled final responses to visible Shepherd PR events. It skips system prompts, tool calls/results, thinking, images, raw wake messages, other agents' notifications and unfinished exchanges. If space runs out, it keeps the beginning and end of an oversized summary, fits whole exchanges newest first and marks omissions. Summaries and answers can themselves quote sensitive material. No transcript is copied just by opening a workspace. The source history, credentials, tools, PR checkpoints and running tasks are not migrated or synchronized.

## Work from the transcript

**Shepherd** below the native composer opens the live PR inbox beside the conversation. A PR or document discussion offers a reference to insert at the caret; it never sends automatically. The panel is for the owner in the main conversation at the project's exact local location. It does not give the model the CLI's extension tools. Keep the original armed CLI runner for delivery, CI and review wakes. Do not start a second delivery runner.

The overview also shows active subagents (when `pi-subagents` publishes fleet status), delivery steps, decisions and the project's committed library. **Show in Coding** brings up the native rail.

The binding is the exact folder on **This device**, not a workspace name or PR number. A renamed project stays connected. No live owner means the library still works; reconnect by arming Shepherd in that folder. An ambiguous match disables actions. Reloading Pi replaces the session endpoint and invalidates old decisions, not the workspace.

- **Inbox and Stacks** — expand a PR to see its feedback, checks and available actions. Answer a question, request a revision, retry, pause/resume or mark feedback seen. A failure override is distinct from marking a draft ready. For Ready, review the revision, configured reviewers and any trimming. For a reply, review the exact destination and public text. Roam cannot edit the reply or change reviewers. An acknowledgement means the runner received the decision, not that GitHub has applied it.
- **Open CLI chat** — an explicit fallback for the old agent and context. **Discuss in CLI** is available when no native main conversation was selected. This is a real agent turn with the project's tools and permissions, not a read-only chat. A busy agent or unsent terminal input blocks sending; messages aren't queued. The last five Roam requests and their final text answers come from Pi's current context, not a second chat database. Compaction may drop earlier exchanges. Use the decision buttons, not chat, for approvals.
- **Library** — open project plans, notes and experiments side by side, enlarge charts, or choose **Discuss with agent** to prepare a reference to a document in your project conversation. This reads committed Markdown and PNGs from the local `~/Projects` Git repository, never dirty working copies. The global **Reports** tab also allows comparisons between projects.

Update the plugin and CLI together. Reload a stale page or session rather than repeating an unconfirmed action. A changed gate, session or revision must be reviewed again.

Run Pi Roam 1.12 and the CLI as the same trusted user on Linux. Create `~/.pi/agent/shepherd/desk` with mode 0700, install this directory as a local plugin and apply it. Reload the Shepherd extension in each idle project and arm it. Only the dispatch owner serves a project. Only Roam owners are admitted. This is not an isolation boundary against other processes or plugins running as you.

While the app is open, Roam reads live snapshots over private Unix sockets every five seconds. It never opens the flow databases or authenticates to GitHub. Browser input and runnable Roam workers contribute to Shepherd’s auto-nap clock. Idle tabs do not. Stopping Roam leaves CLI delivery intact. To opt out, disable the plugin, remove the desk directory and reload Pi.

Development: Node 26.15.1+, `npm ci --ignore-scripts`, `npm run check` (with `pi-roam` on PATH), `npm test`.
