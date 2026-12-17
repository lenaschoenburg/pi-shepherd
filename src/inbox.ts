import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { groups, type DecisionRow } from "./decisions.ts";

export interface InboxSelection { id?: string; expanded: boolean }

export function inbox(tui: TUI, theme: Theme, title: string, rows: DecisionRow[], selection: InboxSelection,
	done: (value?: string) => void) {
	const choices: { id?: string; label: string }[] = [];
	for (const [tier, name] of groups.entries()) {
		const entries = rows.filter(row => row.tier === tier);
		if (!entries.length) continue;
		if (tier === 3) {
			choices.push({ id: "quiet", label: `${selection.expanded ? "▾" : "▸"} ${name} (${entries.length})` });
			if (!selection.expanded) continue;
		} else {
			choices.push({ label: theme.fg(tier === 0 ? "warning" : tier === 1 ? "success" : "muted", `${name} (${entries.length})`) });
		}
		for (const row of entries) {
			const label = `${row.tag}  ${row.label}  ${row.title.replace(/\s+/g, " ")}`;
			choices.push({ id: row.id, label: tier === 3 ? theme.fg("dim", label) : label });
		}
	}
	choices.push({ id: "manage", label: "Manage watches & auto-wake…" });
	const indices = choices.flatMap((c, i) => c.id ? [i] : []);
	let cursor = Math.max(0, indices.findIndex(i => choices[i]!.id === selection.id));
	return {
		invalidate() {},
		handleInput(data: string) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return done();
			if (matchesKey(data, "enter")) return done(choices[indices[cursor]!]!.id);
			if (matchesKey(data, "down") || data === "j") cursor = Math.min(cursor + 1, indices.length - 1);
			else if (matchesKey(data, "up") || data === "k") cursor = Math.max(cursor - 1, 0);
			else return;
			tui.requestRender();
		},
		render(width: number) {
			const height = Math.max(1, Math.floor(tui.terminal.rows * 0.82) - 2);
			const selected = indices[cursor]!;
			const start = Math.max(0, Math.min(choices.length - height, selected - Math.floor(height / 2)));
			return [theme.bold(title), ...choices.slice(start, start + height).map((c, i) =>
				i + start === selected ? theme.bold(`› ${c.label}`) : `  ${c.label}`),
				theme.fg("dim", "↑↓ move · Enter open · Esc back")].map(s => truncateToWidth(s, width));
		},
	};
}

export async function pickDecision(ctx: ExtensionCommandContext, title: string, rows: DecisionRow[], selection: InboxSelection) {
	if (ctx.mode !== "tui") {
		const choices = [...rows.map(r => ({ id: r.id, label: `${r.tag} ${r.label} · ${r.title} (${r.id})` })),
			{ id: "manage", label: "Manage watches & auto-wake…" }];
		const picked = await ctx.ui.select(title, choices.map(c => c.label));
		return choices.find(c => c.label === picked)?.id;
	}
	return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => inbox(tui, theme, title, rows, selection, done),
		{ overlay: true, overlayOptions: { width: "88%", maxHeight: "82%" } });
}
