import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, sliceByColumn, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { Action, ActionMenu, Selection } from "./actions.ts";

const guidance = "Private guidance to agent — not posted to GitHub";
const answer = "Private answer to sub-agent — not posted to GitHub";

export function replyPreview(menu: ActionMenu): string {
	if (!menu.reply || !menu.prNumber) throw new Error("No single draft available. Re-inspect the flow.");
	const { target, body } = menu.reply;
	if ([menu.repo, target.author, target.path].some(field => field?.includes("\n"))) {
		throw new Error("Cannot display the destination safely. Review manually.");
	}
	const location = target.path ? ` at ${target.path}${target.line != null ? `:${target.line}` : ""}` : "";
	const destination = target.kind === "review_thread"
		? `Review comment #${target.commentId} by @${target.author}${location}`
		: `PR conversation comment (in response to @${target.author})`;
	return `${menu.repo} · PR #${menu.prNumber}\n${destination}\n\nExact public text:\n${body}`;
}

/** Hard-wrap without trimming spaces or blank lines. Never interpret a draft as terminal markup. */
function previewLines(text: string, width: number): string[] {
	return text.split("\n").flatMap(line => {
		const lines: string[] = [];
		while (visibleWidth(line) > width) {
			const part = sliceByColumn(line, 0, width, true);
			if (!part) throw new Error("Cannot display this reply safely");
			lines.push(part);
			line = line.slice(part.length);
		}
		return [...lines, line];
	});
}

export function confirmation(tui: TUI, theme: Theme, title: string, text: string, confirm: string, done: (ok: boolean) => void) {
	if (/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text.replaceAll("\n", ""))) {
		throw new Error("Preview contains control characters. No action taken; review manually.");
	}
	let top = 0, max = 0, height = 0, lastWidth = 0;
	let selected = false, enabled = false, renderedTop = 0;
	let body: string[] = [];
	return {
		invalidate() {},
		handleInput(data: string) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return done(false);
			if (matchesKey(data, "enter")) return done(enabled && selected);
			if (matchesKey(data, "right")) selected = enabled;
			else if (matchesKey(data, "left")) selected = false;
			else {
				const down = matchesKey(data, "down") || data === "j" || matchesKey(data, "pageDown");
				const up = matchesKey(data, "up") || data === "k" || matchesKey(data, "pageUp");
				if (!up && !down) return;
				const step = matchesKey(data, "pageDown") || matchesKey(data, "pageUp") ? height : 1;
				// Multiple key repeats before a render must not skip unseen text.
				top = Math.max(0, Math.min(max, renderedTop + height, top + (down ? step : -step)));
				selected = enabled = false;
			}
			tui.requestRender();
		},
		render(width: number) {
			const rows = tui.terminal.rows;
			const nextHeight = rows - 3;
			if (lastWidth !== width || height !== nextHeight) {
				top = 0;
				selected = enabled = false;
				lastWidth = width;
				height = nextHeight;
				body = width >= visibleWidth(confirm) + 14 && height > 0 ? previewLines(text, width) : [];
				max = Math.max(0, body.length - height);
			}
			if (!body.length) return [truncateToWidth("Enlarge pane · Esc cancel", width)];
			renderedTop = top;
			enabled = top === max;
			const options = selected ? `  Cancel   › ${confirm}` : `› Cancel     ${confirm}`;
			return [theme.bold(title), ...body.slice(top, top + height),
				theme.fg("dim", enabled ? "← → choose · Enter confirm · Esc cancel" : "↓ scroll to review all · Esc cancel"),
				theme.fg(selected ? "warning" : "accent", enabled ? options : "› Cancel")].map(line => truncateToWidth(line, width));
		},
	};
}

export async function chooseAction(ui: ExtensionUIContext, menu: ActionMenu): Promise<Selection | undefined> {
	const ready = menu.phase === "awaiting_ready_ack";
	const tag = menu.prNumber ? `${menu.repo}#${menu.prNumber}` : menu.flowId;
	const labels: Record<Action, string> = {
		approve: ready ? "Mark ready & request reviewers…" : "Approve override…",
		revise: "Revise with private guidance…", answer: "Answer privately…", reply: "Review staged reply…",
		ignore: "Dismiss feedback (mark seen)…", retry: "Retry…", pause: "Pause…", resume: "Resume…",
	};
	const picked = await ui.select(tag, ["Cancel", ...menu.choices.map(action => labels[action])]);
	const action = menu.choices.find(a => labels[a] === picked);
	if (!action) return;
	const review = (title: string, text: string, confirm: string) => ui.custom<boolean>(
		(tui, theme, _kb, done) => confirmation(tui, theme, title, text, confirm, done),
		{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" }, blocked: { kind: "permission", message: title } },
	);
	if (action === "reply") {
		if (await review("Public GitHub reply", replyPreview(menu), "Post to GitHub")) return { action };
		return;
	}
	if (action === "approve" && ready) {
		const defaults = menu.reviewers ?? [];
		const edited = await ui.input("Override reviewers (comma-separated); blank keeps defaults", defaults.join(", "));
		if (edited === undefined) return;
		const reviewers = edited.trim() ? edited.split(/[,\s]+/).map(r => r.replace(/^@/, "")).filter(Boolean) : undefined;
		if (reviewers && !reviewers.length) throw new Error("Enter reviewer logins or leave blank to keep defaults.");
		const effective = reviewers ?? defaults;
		const trim = menu.trimReviewers && effective.length ? "\nOther automatic reviewers will be trimmed." : "";
		if (await review("Mark ready for review", `${tag}\nReviewers: ${effective.join(", ") || "none requested"}${trim}`, "Mark ready")) {
			return reviewers ? { action, reviewers } : { action };
		}
		return;
	}
	if (action === "answer" || action === "revise" || action === "retry") {
		const label = action === "answer" ? answer : action === "retry" ? `${guidance} (optional; submit to retry)` : guidance;
		const message = (await ui.editor(label))?.trim();
		if (message === undefined || (!message && action !== "retry")) return;
		return message ? { action, message } : { action };
	}
	const consequence = action === "approve" ? (menu.retryPhase === "open_draft" ? "Continue to opening the draft?" : "Continue to the Ready gate without another bot pass?")
		: action === "ignore" ? `Mark ${menu.feedback?.length} feedback item(s) seen without posting?`
		: action === "pause" ? "Pause this flow and interrupt any running step?" : "Resume this flow?";
	if (await ui.confirm(tag, consequence)) return { action };
}
