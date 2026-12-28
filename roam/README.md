# Shepherd

Open Shepherd from Home or the app switcher. The inbox brings decisions across armed Pi sessions together; Stacks follows base branches. Expand a row for checks, feedback and a link to GitHub. Private answers and revision requests resume the real flow and may lead to pushes. Ready, approval and public reply actions remain in Pi. Reports reads committed project notes and PNGs from the local `~/Projects` Git repository, not working copies or raw exports.

Run Pi Roam 1.12 and the CLI as the same trusted user on Linux. Create `~/.pi/agent/shepherd/desk` with mode 0700, install this directory as a local plugin and apply it. Reload the Shepherd extension in each idle project and arm it. Only the dispatch owner serves a project. Only Roam owners are admitted. This is not an isolation boundary against other processes or plugins running as you.

While the app is open, Roam reads live snapshots over private Unix sockets every five seconds. It never opens the flow databases or authenticates to GitHub. Browser input and runnable Roam workers contribute to Shepherd’s auto-nap clock. Idle tabs do not. Stopping Roam leaves CLI delivery intact. To opt out, disable the plugin, remove the desk directory and reload Pi.

Development: Node 26.15.1+, `npm ci --ignore-scripts`, `npm run check` (with `pi-roam` on PATH), `npm test`.
