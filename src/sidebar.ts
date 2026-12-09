/**
 * Pure TUI renderer for the floating right-hand sidebar overlay.
 *
 * Receives a pre-projected `WorkspaceView` from `view.ts` — contains zero
 * data-merging, stack-resolution, or GitHub-state precedence logic.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	type Component,
	hyperlink,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { IssueNodeView, PrRowView, WorkspaceView } from "./view.ts";

const HOST_WIDGET_KEY = "shepherd-sidebar-host";
const MIN_TERMINAL_WIDTH = 105;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface SidebarCallbacks {
	getView: () => WorkspaceView;
	onToggleArmed: () => void;
	onRefresh: () => void;
}

interface HeaderHitbox {
	startX: number;
	endX: number;
	action: "toggle-auto" | "refresh" | "close";
}

interface MouseEventLike {
	type: string;
	button?: string;
	x: number;
	y: number;
	wheelDelta?: number;
}

function parseIsoCalendarDate(iso: string | null | undefined): { year: number; month: number; day: number } | null {
	if (!iso) return null;
	const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
	if (!m) return null;
	return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function formatMilestoneSeparator(
	milestone: string,
	dueOn: string | null | undefined,
	contentW: number,
	th: Theme
): string {
	const parsed = parseIsoCalendarDate(dueOn);

	let freezePart = "";
	if (parsed) {
		const dateStr = `${SHORT_MONTHS[parsed.month - 1] ?? ""} ${parsed.day}`;
		const now = new Date();
		const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
		const dueUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
		const diffDays = Math.round((dueUtc - todayUtc) / 86_400_000);

		let countdown: string;
		if (diffDays < 0) {
			countdown = th.fg("error", `${Math.abs(diffDays)}d late`);
		} else if (diffDays === 0) {
			countdown = th.fg("warning", th.bold("today"));
		} else if (diffDays <= 7) {
			countdown = th.fg("warning", `${diffDays}d`);
		} else if (diffDays <= 21) {
			countdown = th.fg("accent", `${diffDays}d`);
		} else {
			countdown = th.fg("dim", `${diffDays}d`);
		}
		freezePart = ` ${th.fg("dim", `· due ${dateStr}`)} ${th.fg("dim", "(")}${countdown}${th.fg("dim", ")")}`;
	}

	const label = `${th.fg("muted", th.bold(milestone))}${freezePart}`;
	const leftRule = th.fg("borderMuted", "──");
	const labelW = visibleWidth(label);
	const remaining = Math.max(2, contentW - 2 - 1 - labelW - 1);
	const rightRule = th.fg("borderMuted", "─".repeat(remaining));
	return `${leftRule} ${label} ${rightRule}`;
}

function shortMilestone(milestone: string | null): string | null {
	if (!milestone) return null;
	const m = milestone.match(/(alpha|beta|rc)(\d+)/i);
	if (!m) return milestone.slice(0, 6);
	const prefix = m[1]!.toLowerCase().startsWith("alpha")
		? "a"
		: m[1]!.toLowerCase().startsWith("beta")
			? "b"
			: "rc";
	return `${prefix}${m[2]}`;
}

function formatIssueDot(
	status: string | null | undefined,
	category: string | null | undefined,
	state: string | undefined,
	theme: Theme
): string {
	// GitHub color coding: purple = done, blue = in review, yellow = in progress, gray = backlog/todo
	if (state && state !== "OPEN") return theme.fg("accent", "✓");
	const lower = (status?.trim() ?? "").toLowerCase();
	if (lower === "in review" || lower.includes("review")) return theme.fg("mdLink", "●");
	if (lower === "in progress" || lower === "working" || category === "started") {
		return theme.fg("warning", "◐");
	}
	return theme.fg("dim", "○");
}

function cleanPrTitle(title: string): string {
	// Strip Conventional Commit prefixes (`feat:`, `fix(scope):`, etc.) to give titles breathing room
	return title.replace(/^(?:feat|fix|refactor|test|chore|docs|perf|ci|build|style)(?:\([^)]*\))?!?:\s*/i, "");
}

function safeLink(text: string, url: string | undefined): string {
	if (!url || !/^https?:\/\//i.test(url)) return text;
	return hyperlink(text, url);
}

function paintWithBg(line: string, bgAnsi: string): string {
	if (!bgAnsi) return line;
	const restored = line.replaceAll("\x1b[0m", `\x1b[0m${bgAnsi}`);
	return `${bgAnsi}${restored}\x1b[0m`;
}

export class WorkSidebarPanel implements Component {
	private tui: TUI;
	private theme: Theme;
	private scrollOffset = 0;
	private maxScroll = 0;
	private headerHitboxes: HeaderHitbox[] = [];
	private getView: () => WorkspaceView;
	private onAction: (action: "toggle-auto" | "refresh" | "close") => void;

	constructor(
		tui: TUI,
		theme: Theme,
		getView: () => WorkspaceView,
		onAction: (action: "toggle-auto" | "refresh" | "close") => void
	) {
		this.tui = tui;
		this.theme = theme;
		this.getView = getView;
		this.onAction = onAction;
	}

	setTheme(theme: Theme) {
		this.theme = theme;
	}

	invalidate(): void {
		// Stateless per-frame render
	}

	handleMouse(event: MouseEventLike): { handled?: boolean; render?: boolean } | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta === 0) return { handled: true, render: false };
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + delta));
			if (next !== this.scrollOffset) {
				this.scrollOffset = next;
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}

		// Leave "press" unconsumed so Pi's native OSC 8 handler opens clicked links on left-click.
		if (event.type === "click" && event.button === "left" && event.y === 1) {
			for (const hb of this.headerHitboxes) {
				if (event.x >= hb.startX && event.x < hb.endX) {
					this.onAction(hb.action);
					return { handled: true, render: true };
				}
			}
		}

		return undefined;
	}

	private renderPrLines(
		pr: PrRowView,
		treePrefix: string,
		continuationIndent: string,
		contentW: number,
		th: Theme
	): string[] {
		// GitHub color coding:
		//   green  = approved / passing CI
		//   red    = changes requested / merge conflict / failing CI
		//   yellow = CI running / in merge queue / needs ack
		//   gray   = draft
		//   blue   = open / in review
		const isApproved = pr.reviewDecision === "APPROVED" && !pr.isDraft;
		const isBlockedRed = pr.conflicting || pr.reviewDecision === "CHANGES_REQUESTED";

		const prPill = pr.isStacked
			? th.fg(isApproved ? "success" : isBlockedRed ? "error" : "dim", isApproved ? th.bold("↳ ") : "↳ ")
			: pr.isDraft
				? th.fg("dim", "PR")
				: isApproved
					? th.fg("success", th.bold("PR"))
					: isBlockedRed
						? th.fg("error", th.bold("PR"))
						: th.fg("muted", "PR");

		const ciIcon =
			pr.conflicting || pr.checkState === "failing"
				? th.fg("error", "✗")
				: pr.checkState === "green"
					? th.fg("success", "✓")
					: pr.checkState === "pending"
						? th.fg("warning", "◔")
						: th.fg("dim", "·");

		const lead = `${treePrefix}${prPill} ${ciIcon} `;
		const linkBudget = Math.max(8, contentW - visibleWidth(lead));

		const numColor = isBlockedRed
			? "error"
			: pr.hasNeedsYou
				? "warning"
				: isApproved
					? "success"
					: pr.isDraft
						? "dim"
						: "mdLink";
		const numPart = isApproved ? th.fg(numColor, th.bold(`#${pr.number}`)) : th.fg(numColor, `#${pr.number}`);
		const titleColor = pr.isDraft ? "dim" : isApproved ? "text" : "muted";
		const prText = `${numPart} ${th.fg(titleColor, cleanPrTitle(pr.title))}`;
		const linked = safeLink(truncateToWidth(prText, linkBudget, "…", false), pr.url);
		const lines = [`${lead}${linked}`];

		// Line 2: shown ONLY for exceptions / blockers / drafts / queue / cross-issue stack edges
		const details: string[] = [];
		if (pr.hasNeedsYou) details.push(th.fg("warning", th.bold("needs ack")));
		if (pr.inMergeQueue) details.push(th.fg("warning", "in merge queue"));
		if (pr.conflicting) details.push(th.fg("error", "merge conflict"));
		if (pr.checkState === "failing") details.push(th.fg("error", "CI failing"));
		else if (pr.checkState === "pending") details.push(th.fg("warning", "CI running"));
		if (pr.isDraft) details.push(th.fg("dim", "draft"));
		else if (pr.reviewDecision === "CHANGES_REQUESTED") details.push(th.fg("error", "changes requested"));
		if (pr.crossIssueBasePr) details.push(th.fg("dim", `stacked on #${pr.crossIssueBasePr}`));

		if (details.length > 0) {
			lines.push(`${continuationIndent}     ${details.join(th.fg("dim", " · "))}`);
		}

		return lines;
	}

	render(width: number): string[] {
		const th = this.theme;
		const view = this.getView();

		const panelWidth = Math.max(26, width);
		const innerW = panelWidth - 2;
		const bgAnsi = th.colors?.toolPendingBg ? backgroundAnsi(th.colors.toolPendingBg) : "";
		const border = (s: string) => th.fg("borderMuted", s);

		const termRows = Math.max(16, this.tui.terminal?.rows ?? 40);
		const maxPanelHeight = Math.max(10, Math.floor((termRows - 4) * 0.85));
		const maxBodyLines = Math.max(4, maxPanelHeight - 4);

		// --- Header + hitboxes (row index 1) ---
		this.headerHitboxes = [];
		const rightButtons: Array<{ label: string; rawWidth: number; action: HeaderHitbox["action"] }> = [];
		if (view.summary.watchedPrs > 0) {
			const autoLabel = view.armed ? th.fg("success", "[auto:on]") : th.fg("dim", "[auto:off]");
			rightButtons.push({ label: autoLabel, rawWidth: visibleWidth(autoLabel), action: "toggle-auto" });
		}
		const refreshLabel = view.busy ? th.fg("accent", "[…]") : th.fg("dim", "[↻]");
		rightButtons.push({ label: refreshLabel, rawWidth: visibleWidth(refreshLabel), action: "refresh" });
		const closeLabel = th.fg("dim", "[×]");
		rightButtons.push({ label: closeLabel, rawWidth: visibleWidth(closeLabel), action: "close" });

		const rightStr = rightButtons.map((b) => b.label).join(" ");
		const rightW = visibleWidth(rightStr);

		let titleStr: string;
		if (view.epic) {
			const labelLink = safeLink(th.fg("mdLink", th.bold(`▸ ${view.epic.label}`)), view.epic.url);
			const stTag = view.epic.status ? ` ${th.fg("dim", `· ${view.epic.status}`)}` : "";
			titleStr = `${labelLink}${th.fg("dim", ` #${view.epic.number}`)}${stTag}`;
		} else {
			titleStr = th.fg("accent", th.bold("👁 Shepherd"));
		}

		const maxTitleW = Math.max(8, innerW - rightW - 3);
		const clippedTitle = truncateToWidth(titleStr, maxTitleW, "…", false);
		const gap = Math.max(1, innerW - 2 - visibleWidth(clippedTitle) - rightW);
		const headerContent = ` ${clippedTitle}${" ".repeat(gap)}${rightStr} `;

		let cursorX = 1 + 1 + visibleWidth(clippedTitle) + gap;
		for (const btn of rightButtons) {
			this.headerHitboxes.push({
				startX: cursorX,
				endX: cursorX + btn.rawWidth,
				action: btn.action,
			});
			cursorX += btn.rawWidth + 1;
		}

		// --- Scrollable body ---
		const bodyLines: string[] = [];
		const contentW = Math.max(16, innerW - 2);

		const pushRow = (text: string) => {
			bodyLines.push(` ${truncateToWidth(text, contentW, "…", true)} `);
		};

		const pushWrapped = (text: string, indent = "   ") => {
			const avail = Math.max(12, contentW - visibleWidth(indent));
			const wrapped = wrapTextWithAnsi(text, avail);
			for (const w of wrapped.slice(0, 2)) {
				pushRow(`${indent}${w}`);
			}
		};

		if (view.needsYou.length > 0) {
			pushRow(th.fg("warning", th.bold(`⚠ Needs your ack (${view.needsYou.length})`)));
			for (const item of view.needsYou) {
				const prLink = safeLink(th.fg("accent", th.bold(`PR #${item.prNumber}`)), item.prUrl);
				pushRow(` ${th.fg("warning", "•")} ${th.fg("dim", `#${item.id}`)} ${prLink}`);
				pushWrapped(th.fg("text", item.parkedSummary ?? item.summary), "   ");
			}
			pushRow("");
		}

		if (view.openBacklog.length > 0) {
			pushRow(th.fg("accent", th.bold(`• Watch backlog (${view.openBacklog.length})`)));
			for (const item of view.openBacklog) {
				const prLink = safeLink(th.fg("accent", th.bold(`PR #${item.prNumber}`)), item.prUrl);
				const workTag = view.workingItemIds.has(item.id) ? ` ${th.fg("accent", "[working]")}` : "";
				pushRow(` ${th.fg("muted", "•")} ${th.fg("dim", `#${item.id}`)} ${prLink}${workTag}`);
				pushWrapped(th.fg("muted", item.summary), "   ");
			}
			pushRow("");
		}

		if (view.epic) {
			const summaryParts = [
				`${view.summary.openIssues} issues`,
				`${view.summary.openPrs} PRs`,
			];
			if (view.summary.watchedPrs > 0) summaryParts.push(`${view.summary.watchedPrs} watched`);
			pushRow(th.fg("dim", summaryParts.join(" · ")));

			if (!view.epic.loaded) {
				pushRow(
					th.fg("dim", view.busy ? " Loading tree from GitHub…" : " Tree unavailable. Click [↻] to refresh.")
				);
			} else if (view.milestoneGroups.length > 0) {
				const renderNode = (
					node: IssueNodeView,
					depth: number,
					linePrefix: string,
					childIndent: string,
					sectionMilestone: string | null
				) => {
					const dot = formatIssueDot(node.status, node.statusCategory, node.state, th);
					const ms =
						node.milestone && node.milestone !== sectionMilestone
							? shortMilestone(node.milestone)
							: null;
					const msTag = ms ? `${th.fg("dim", `[${ms}]`)} ` : "";
					const blkTag = node.blocked ? `${th.fg("warning", "blocked")} ` : "";

					const lead = `${linePrefix}${dot} ${msTag}${blkTag}`;
					const linkBudget = Math.max(8, contentW - visibleWidth(lead));
					const isClosed = node.state !== "OPEN";
					const isBacklog =
						isClosed ||
						(node.status ?? "").toLowerCase() === "backlog" ||
						node.statusCategory === "backlog";
					const isFeature = depth === 0;
					const numPart = isClosed
						? th.fg("accent", `#${node.number}`)
						: isFeature
							? th.fg("mdLink", th.bold(`#${node.number}`))
							: th.fg("mdLink", `#${node.number}`);
					const titlePart = isClosed
						? th.fg("dim", node.title)
						: isFeature && !isBacklog
							? th.fg("text", th.bold(node.title))
							: th.fg(isBacklog ? "muted" : "text", node.title);
					const linked = safeLink(
						truncateToWidth(`${numPart} ${titlePart}`, linkBudget, "…", false),
						node.url
					);
					pushRow(`${lead}${linked}`);

					const entries: Array<
						{ kind: "issue"; node: IssueNodeView } | { kind: "pr"; pr: PrRowView }
					> = [
						...node.children.map((c) => ({ kind: "issue" as const, node: c })),
						...node.prs.map((p) => ({ kind: "pr" as const, pr: p })),
					];

					for (let i = 0; i < entries.length; i++) {
						const entry = entries[i]!;
						const isLast = i === entries.length - 1;
						const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
						const nextIndent = childIndent + th.fg("borderMuted", isLast ? "   " : "│  ");
						if (entry.kind === "issue") {
							renderNode(entry.node, depth + 1, `${childIndent}${branchGlyph}`, nextIndent, sectionMilestone);
						} else {
							for (const line of this.renderPrLines(
								entry.pr,
								`${childIndent}${branchGlyph}`,
								nextIndent,
								contentW,
								th
							)) {
								pushRow(line);
							}
						}
					}
				};

				const showMilestoneFooters =
					view.milestoneGroups.length > 1 || Boolean(view.milestoneGroups[0]?.milestone);
				for (const group of view.milestoneGroups) {
					for (const feature of group.features) {
						renderNode(feature, 0, "", "", group.milestone);
					}
					if (showMilestoneFooters && group.milestone) {
						pushRow(formatMilestoneSeparator(group.milestone, group.dueOn, contentW, th));
					}
				}
			} else {
				pushRow(th.fg("dim", " (no open issues in epic)"));
			}

			if (view.otherPrs.length > 0) {
				pushRow("");
				pushRow(th.fg("muted", th.bold(`Other PRs (${view.otherPrs.length})`)));
				for (let i = 0; i < view.otherPrs.length; i++) {
					const isLast = i === view.otherPrs.length - 1;
					const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
					const contIndent = th.fg("borderMuted", isLast ? "   " : "│  ");
					for (const line of this.renderPrLines(view.otherPrs[i]!, branchGlyph, contIndent, contentW, th)) {
						pushRow(line);
					}
				}
			}
		} else if (view.otherPrs.length > 0) {
			pushRow(th.fg("muted", th.bold(`Watched PRs (${view.otherPrs.length})`)));
			for (const pr of view.otherPrs) {
				for (const line of this.renderPrLines(pr, "", "", contentW, th)) {
					pushRow(line);
				}
			}
		}

		if (bodyLines.length === 0) {
			pushRow(th.fg("dim", "No epic config or watched PRs."));
			pushRow(th.fg("dim", "Use /shepherd to subscribe."));
		}

		// --- Clamp scroll & slice viewport ---
		const totalBody = bodyLines.length;
		const visibleCount = Math.min(totalBody, maxBodyLines);
		this.maxScroll = Math.max(0, totalBody - visibleCount);
		if (this.scrollOffset > this.maxScroll) {
			this.scrollOffset = this.maxScroll;
		}
		const slice = bodyLines.slice(this.scrollOffset, this.scrollOffset + visibleCount);

		let thumbStart = -1;
		let thumbEnd = -1;
		if (this.maxScroll > 0 && visibleCount > 0) {
			const thumbHeight = Math.max(1, Math.round((visibleCount / totalBody) * visibleCount));
			const maxThumbStart = Math.max(0, visibleCount - thumbHeight);
			thumbStart = Math.round((this.scrollOffset / this.maxScroll) * maxThumbStart);
			thumbEnd = thumbStart + thumbHeight;
		}

		const out: string[] = [];
		out.push(paintWithBg(border(`╭${"─".repeat(innerW)}╮`), bgAnsi));
		out.push(
			paintWithBg(
				`${border("│")}${truncateToWidth(headerContent, innerW, "…", true)}${border("│")}`,
				bgAnsi
			)
		);
		out.push(paintWithBg(border(`├${"─".repeat(innerW)}┤`), bgAnsi));

		for (let i = 0; i < slice.length; i++) {
			const isThumb = i >= thumbStart && i < thumbEnd;
			const rightEdge = isThumb ? th.fg("scrollbarThumb", "┃") : border("│");
			out.push(
				paintWithBg(
					`${border("│")}${truncateToWidth(slice[i]!, innerW, "…", true)}${rightEdge}`,
					bgAnsi
				)
			);
		}

		const hintRaw =
			this.maxScroll > 0
				? ` ${this.scrollOffset + 1}-${this.scrollOffset + visibleCount}/${totalBody} · scroll · click · Alt+W `
				: " click links · Alt+W hide ";
		const maxHintW = Math.max(0, innerW - 2);
		const hintClipped = maxHintW >= 8 ? truncateToWidth(hintRaw, maxHintW, "…", false) : "";
		const hintW = visibleWidth(hintClipped);
		const leftDashes = Math.max(1, innerW - hintW - 1);
		const rightDashes = Math.max(0, innerW - leftDashes - hintW);
		const bottomBorder =
			border(`╰${"─".repeat(leftDashes)}`) +
			(hintClipped ? th.fg("dim", hintClipped) : "") +
			border(`${"─".repeat(rightDashes)}╯`);
		out.push(paintWithBg(bottomBorder, bgAnsi));

		return out;
	}
}

export class SidebarController {
	private callbacks: SidebarCallbacks;
	private userHidden = false;
	private activeCtx: ExtensionContext | null = null;
	private activeTui: TUI | null = null;
	private activeTheme: Theme | null = null;
	private panel: WorkSidebarPanel | null = null;
	private overlayHandle: OverlayHandle | null = null;

	constructor(callbacks: SidebarCallbacks) {
		this.callbacks = callbacks;
	}

	hasContent(): boolean {
		const v = this.callbacks.getView();
		return Boolean(v.epic) || v.summary.watchedPrs > 0 || v.needsYou.length > 0 || v.openBacklog.length > 0;
	}

	mount(ctx: ExtensionContext) {
		this.unmount();
		this.activeCtx = ctx;
		this.activeTui = null;
		this.activeTheme = ctx.hasUI ? ctx.ui.theme : null;
		this.userHidden = false;

		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(HOST_WIDGET_KEY, (tui, theme) => {
			this.activeTui = tui;
			this.activeTheme = theme;
			queueMicrotask(() => this.sync());
			return {
				render(): string[] {
					return [];
				},
				invalidate: () => {
					this.panel?.invalidate();
				},
				dispose: () => {
					this.unmountOverlay();
					if (this.activeTui === tui) this.activeTui = null;
				},
			};
		});
	}

	setVisible(visible: boolean, ctx?: ExtensionContext) {
		if (ctx) this.activeCtx = ctx;
		this.userHidden = !visible;
		this.sync();
	}

	toggle(ctx?: ExtensionContext): boolean {
		if (ctx) this.activeCtx = ctx;
		this.userHidden = !this.userHidden;
		this.sync();
		return !this.userHidden;
	}

	sync() {
		if (!this.activeCtx || this.activeCtx.mode !== "tui" || !this.activeTui || !this.activeTheme) {
			return;
		}
		if (this.userHidden || !this.hasContent()) {
			this.unmountOverlay();
			return;
		}

		if (!this.overlayHandle) {
			this.panel = new WorkSidebarPanel(
				this.activeTui,
				this.activeTheme,
				this.callbacks.getView,
				(action) => {
					if (action === "close") {
						this.userHidden = true;
						this.unmountOverlay();
						if (this.activeCtx?.hasUI) {
							this.activeCtx.ui.notify(
								"Sidebar hidden (press Alt+W or run /sidebar to restore).",
								"info"
							);
						}
					} else if (action === "refresh") {
						this.callbacks.onRefresh();
					} else if (action === "toggle-auto") {
						this.callbacks.onToggleArmed();
					}
				}
			);

			this.overlayHandle = this.activeTui.showOverlay(this.panel, {
				nonCapturing: true,
				anchor: "top-right",
				width: "36%",
				minWidth: 42,
				maxHeight: "84%",
				margin: { top: 1, right: 1, bottom: 3 },
				visible: (termWidth: number) => termWidth >= MIN_TERMINAL_WIDTH,
			});
		} else {
			this.panel?.setTheme(this.activeTheme);
			this.activeTui.requestRender();
		}
	}

	private unmountOverlay() {
		if (this.overlayHandle) {
			try {
				this.overlayHandle.hide();
			} catch {
				// ignore if already disposed
			}
			this.overlayHandle = null;
		}
		this.panel = null;
	}

	unmount() {
		this.unmountOverlay();
		this.activeCtx = null;
		this.activeTui = null;
		this.activeTheme = null;
	}
}
