/**
 * Pure TUI renderer for the floating right-hand sidebar overlay.
 *
 * Receives a pre-projected `WorkspaceView` from `view.ts` — contains zero
 * data-merging, stack-resolution, or GitHub-state precedence logic.
 */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	getTerminalColorMode,
	type Component,
	hyperlink,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { formatEtaCountdown } from "./ci-eta.ts";
import type {
	ActiveFlowView,
	IssueNodeView,
	PrRowView,
	SidebarViewMode,
	StackGroupView,
	StackNodeView,
	WorkspaceView,
} from "./view.ts";

const HOST_WIDGET_KEY = "shepherd-sidebar-host";
const MIN_TERMINAL_WIDTH = 105;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface SidebarCallbacks {
	getView: () => WorkspaceView;
	getViewMode: () => SidebarViewMode;
	onToggleViewMode: () => void;
	onToggleArmed: () => void;
	onRefresh: () => void;
}

type HeaderAction = "toggle-view" | "toggle-auto" | "refresh" | "close";

interface HeaderHitbox {
	startX: number;
	endX: number;
	action: HeaderAction;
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
	if (lower === "in review" || lower.includes("review")) return theme.fg("mdLink", "◕");
	if (lower === "in progress" || lower === "working" || category === "started") {
		return theme.fg("warning", "◐");
	}
	return theme.fg("dim", "○");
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

function flattenLinearChain(root: StackNodeView): StackNodeView[] | null {
	const chain: StackNodeView[] = [];
	let cur: StackNodeView | undefined = root;
	while (cur) {
		chain.push(cur);
		if (cur.children.length > 1) return null;
		cur = cur.children[0];
	}
	return chain;
}

export class WorkSidebarPanel implements Component {
	private tui: TUI;
	private theme: Theme;
	private scrollOffset = 0;
	private maxScroll = 0;
	private headerHitboxes: HeaderHitbox[] = [];
	private getView: () => WorkspaceView;
	private getViewMode: () => SidebarViewMode;
	private onAction: (action: HeaderAction) => void;

	constructor(
		tui: TUI,
		theme: Theme,
		getView: () => WorkspaceView,
		getViewMode: () => SidebarViewMode,
		onAction: (action: HeaderAction) => void
	) {
		this.tui = tui;
		this.theme = theme;
		this.getView = getView;
		this.getViewMode = getViewMode;
		this.onAction = onAction;
	}

	resetScroll() {
		this.scrollOffset = 0;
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
		th: Theme,
		options?: {
			pillOverride?: string;
			showIssueTag?: boolean;
			showStackDetails?: boolean;
		}
	): string[] {
		// Two orthogonal visual channels on line 1 (GitHub color coding):
		//   1. `PR`/`↳`/`1..N` + `#number` color = review state:
		//      bold green = approved · bold red = changes requested · blue = in review · gray = draft
		//   2. `✓` / `✗` / `◔` icon = CI state only (never overloaded with review or conflict)
		const isApproved = pr.reviewDecision === "APPROVED" && !pr.isDraft;
		const isChangesRequested = pr.reviewDecision === "CHANGES_REQUESTED" && !pr.isDraft;

		const pillColor = isApproved ? "success" : isChangesRequested ? "error" : pr.isDraft ? "dim" : "muted";
		const pillText = options?.pillOverride
			? options.pillOverride
			: pr.isStacked
				? "↳ "
				: "PR";
		const styledPill =
			isApproved || isChangesRequested
				? th.fg(pillColor, th.bold(pillText))
				: th.fg(pr.isStacked && !options?.pillOverride ? "dim" : pillColor, pillText);

		const ciIcon =
			pr.checkState === "failing"
				? th.fg("error", "✗")
				: pr.checkState === "green"
					? th.fg("success", "✓")
					: pr.checkState === "pending"
						? th.fg("warning", "◔")
						: th.fg("dim", "·");

		const lead = `${treePrefix}${styledPill} ${ciIcon} `;

		let issueSuffix = "";
		let issueSuffixW = 0;
		if (options?.showIssueTag && pr.ownerIssueNumber && contentW >= 46) {
			const tagText = `#${pr.ownerIssueNumber}`;
			issueSuffix = safeLink(th.fg("dim", tagText), pr.ownerIssueUrl);
			issueSuffixW = 1 + tagText.length;
		}

		const linkBudget = Math.max(8, contentW - visibleWidth(lead) - issueSuffixW);

		const numColor = isChangesRequested
			? "error"
			: isApproved
				? "success"
				: pr.isDraft
					? "dim"
					: "mdLink";
		const numPart =
			isApproved || isChangesRequested
				? th.fg(numColor, th.bold(`#${pr.number}`))
				: th.fg(numColor, `#${pr.number}`);
		const titleColor = pr.isDraft ? "dim" : isApproved ? "text" : "muted";
		const prText = `${numPart} ${th.fg(titleColor, pr.title)}`;
		const clipped = truncateToWidth(prText, linkBudget, "…", false);
		const linked = safeLink(clipped, pr.url);

		let line1: string;
		if (issueSuffix) {
			const pad = Math.max(1, contentW - visibleWidth(lead) - visibleWidth(clipped) - (issueSuffixW - 1));
			line1 = `${lead}${linked}${" ".repeat(pad)}${issueSuffix}`;
		} else {
			line1 = `${lead}${linked}`;
		}
		const lines = [line1];

		// Line 2: reserved strictly for rare operational states not expressible via the 2 line-1 channels
		const details: string[] = [];
		if (pr.activeFlow) {
			if (pr.activeFlow.state === "attention") {
				details.push(th.fg("warning", th.bold(`⚠ ${pr.activeFlow.badgeText}`)));
			} else if (pr.activeFlow.state === "working") {
				const hint = pr.activeFlow.detail ? ` ${th.fg("dim", `· ${pr.activeFlow.detail}`)}` : "";
				details.push(`${th.fg("accent", th.bold(`✦ ${pr.activeFlow.badgeText}`))}${hint}`);
			} else if (pr.activeFlow.state === "paused") {
				details.push(th.fg("dim", "⏸ flow paused"));
			}
		}
		if (pr.hasNeedsYou) details.push(th.fg("warning", th.bold("needs ack")));
		if (pr.inMergeQueue) {
			const posPart = pr.mergeQueuePosition && pr.mergeQueuePosition > 1 ? ` #${pr.mergeQueuePosition}` : "";
			const etaPart = pr.mergeQueueEta ? ` · ${formatEtaCountdown(pr.mergeQueueEta.etaAt)}` : "";
			const aheadWarn =
				pr.mergeQueueEta?.aheadFailingPosition !== undefined
					? ` ${th.fg("error", `(⚠ #${pr.mergeQueueEta.aheadFailingPosition} failing)`)}`
					: "";
			details.push(`${th.fg("warning", `in merge queue${posPart}${etaPart}`)}${aheadWarn}`);
		} else if (pr.checkState === "pending" && pr.ciEta) {
			const qPart = pr.ciEta.waitingForRunner ? " (queued)" : "";
			details.push(th.fg("dim", `CI ${formatEtaCountdown(pr.ciEta.etaAt)}${qPart}`));
		}
		if (pr.conflicting) details.push(th.fg("error", "merge conflict"));
		if (options?.showStackDetails !== false) {
			if (pr.crossIssueBasePr) details.push(th.fg("dim", `stacked on #${pr.crossIssueBasePr}`));
			else if (pr.externalBaseBranch) details.push(th.fg("dim", `on ${pr.externalBaseBranch}`));
		}

		if (details.length > 0) {
			const pillColPad = " ".repeat(Math.max(2, visibleWidth(pillText)) + 3);
			lines.push(`${continuationIndent}${pillColPad}${details.join(th.fg("dim", " · "))}`);
		}

		return lines;
	}

	private renderPrePrFlowLines(
		flow: ActiveFlowView,
		treePrefix: string,
		continuationIndent: string,
		th: Theme,
		options?: { showIssueTag?: boolean }
	): string[] {
		const isAttention = flow.state === "attention";
		const isPaused = flow.state === "paused";
		const icon = isAttention
			? th.fg("warning", th.bold("⚠"))
			: isPaused
				? th.fg("dim", "⏸")
				: th.fg("accent", th.bold("✦"));
		const phaseStyled = isAttention
			? th.fg("warning", th.bold(flow.badgeText))
			: isPaused
				? th.fg("dim", flow.badgeText)
				: th.fg("accent", flow.badgeText);
		const issueTag = options?.showIssueTag && flow.issueNumber ? ` ${th.fg("dim", `#${flow.issueNumber}`)}` : "";
		const line1 = `${treePrefix}${icon} ${th.fg("text", flow.branch)} ${th.fg("dim", "·")} ${phaseStyled}${issueTag}`;
		const lines = [line1];
		if (flow.detail) {
			lines.push(`${continuationIndent}  ${th.fg("dim", flow.detail)}`);
		}
		return lines;
	}

	private renderStackGroup(
		group: StackGroupView,
		contentW: number,
		th: Theme,
		pushRow: (text: string) => void
	) {
		const countText = group.totalPrs === 1 ? "1 PR" : `${group.totalPrs} PRs`;
		const headerName = group.isDefaultBase
			? th.fg("text", th.bold(group.baseBranch))
			: th.fg("accent", th.bold(group.baseBranch));
		pushRow(`${headerName} ${th.fg("dim", `(${countText})`)}`);

		// Pure linear chain on a non-default integration base: render flat numbered 1..N (no staircase!)
		if (!group.isDefaultBase && group.roots.length === 1) {
			const chain = flattenLinearChain(group.roots[0]!);
			if (chain && chain.length >= 2) {
				const numWidth = Math.max(2, String(chain.length).length);
				for (let i = 0; i < chain.length; i++) {
					const isLast = i === chain.length - 1;
					const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
					const contIndent = th.fg("borderMuted", isLast ? "   " : "│  ");
					const stepPill = String(i + 1).padEnd(numWidth, " ");
					for (const line of this.renderPrLines(chain[i]!.pr, branchGlyph, contIndent, contentW, th, {
						pillOverride: stepPill,
						showIssueTag: true,
						showStackDetails: false,
					})) {
						pushRow(line);
					}
				}
				return;
			}
		}

		// Tree rendering (used for `main` standalone PRs + children, and any branching stack DAG)
		const renderStackNode = (
			node: StackNodeView,
			linePrefix: string,
			childIndent: string,
			isRoot: boolean
		) => {
			for (const line of this.renderPrLines(node.pr, linePrefix, childIndent, contentW, th, {
				pillOverride: isRoot && group.isDefaultBase ? "PR" : "↳ ",
				showIssueTag: true,
				showStackDetails: false,
			})) {
				pushRow(line);
			}
			for (let i = 0; i < node.children.length; i++) {
				const isLast = i === node.children.length - 1;
				const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
				const nextIndent = childIndent + th.fg("borderMuted", isLast ? "   " : "│  ");
				renderStackNode(node.children[i]!, `${childIndent}${branchGlyph}`, nextIndent, false);
			}
		};

		for (let i = 0; i < group.roots.length; i++) {
			const isLast = i === group.roots.length - 1;
			const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
			const nextIndent = th.fg("borderMuted", isLast ? "   " : "│  ");
			renderStackNode(group.roots[i]!, branchGlyph, nextIndent, true);
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const view = this.getView();

		const panelWidth = Math.max(26, width);
		const innerW = panelWidth - 2;
		const bgAnsi = th.colors?.toolPendingBg ? backgroundAnsi(th.colors.toolPendingBg, getTerminalColorMode()) : "";
		const border = (s: string) => th.fg("borderMuted", s);

		const termRows = Math.max(16, this.tui.terminal?.rows ?? 40);
		const maxPanelHeight = Math.max(10, Math.floor((termRows - 4) * 0.85));
		const maxBodyLines = Math.max(4, maxPanelHeight - 4);

		// --- Header + hitboxes (row index 1) ---
		const requestedMode = this.getViewMode();
		const canToggleMode = Boolean(view.epic) && view.stackGroups.length > 0;
		const effectiveMode: SidebarViewMode =
			view.epic && requestedMode === "epic"
				? "epic"
				: view.stackGroups.length > 0
					? "stacks"
					: "epic";

		this.headerHitboxes = [];
		const rightButtons: Array<{ label: string; rawWidth: number; action: HeaderAction }> = [];
		if (canToggleMode) {
			const modeLabel = th.fg("accent", `[${effectiveMode}]`);
			rightButtons.push({ label: modeLabel, rawWidth: visibleWidth(modeLabel), action: "toggle-view" });
		}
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

		const maxTitleW = Math.max(8, innerW - rightW - 3);
		let titleStr: string;
		if (view.epic) {
			const labelLink = safeLink(th.fg("mdLink", th.bold(`▸ ${view.epic.label}`)), view.epic.url);
			const baseTitle = `${labelLink}${th.fg("dim", ` #${view.epic.number}`)}`;
			const stTag = view.epic.status ? ` ${th.fg("dim", `· ${view.epic.status}`)}` : "";
			// Only append epic status if it fits without chopping mid-word
			titleStr = stTag && visibleWidth(baseTitle) + visibleWidth(stTag) <= maxTitleW
				? `${baseTitle}${stTag}`
				: baseTitle;
		} else {
			titleStr = th.fg("accent", th.bold("👁 Shepherd"));
		}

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

		if (effectiveMode === "stacks" && view.stackGroups.length > 0) {
			const defaultGroup = view.stackGroups.find((g) => g.isDefaultBase);
			const baseStackCount = view.stackGroups.filter((g) => !g.isDefaultBase).length;
			const summaryParts = [`${view.summary.openPrs} PRs`];
			if (defaultGroup) summaryParts.push(`${defaultGroup.totalPrs} on ${defaultGroup.baseBranch}`);
			if (baseStackCount > 0) {
				summaryParts.push(`${baseStackCount} ${baseStackCount === 1 ? "base stack" : "base stacks"}`);
			}
			if (view.summary.activeFlows > 0) {
				summaryParts.push(`${view.summary.activeFlows} ${view.summary.activeFlows === 1 ? "agent" : "agents"}`);
			}
			pushRow(th.fg("dim", summaryParts.join(" · ")));

			if (view.prePrFlows.length > 0) {
				pushRow("");
				pushRow(th.fg("accent", th.bold(`✦ Active agents (${view.prePrFlows.length})`)));
				for (let i = 0; i < view.prePrFlows.length; i++) {
					const isLast = i === view.prePrFlows.length - 1;
					const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
					const contIndent = th.fg("borderMuted", isLast ? "   " : "│  ");
					for (const line of this.renderPrePrFlowLines(view.prePrFlows[i]!, branchGlyph, contIndent, th, {
						showIssueTag: true,
					})) {
						pushRow(line);
					}
				}
			}

			for (let g = 0; g < view.stackGroups.length; g++) {
				pushRow("");
				this.renderStackGroup(view.stackGroups[g]!, contentW, th, pushRow);
			}
		} else if (view.epic) {
			const summaryParts = [
				`${view.summary.openIssues} issues`,
				`${view.summary.openPrs} PRs`,
			];
			if (view.summary.watchedPrs > 0) summaryParts.push(`${view.summary.watchedPrs} watched`);
			if (view.summary.activeFlows > 0) {
				summaryParts.push(`${view.summary.activeFlows} ${view.summary.activeFlows === 1 ? "agent" : "agents"}`);
			}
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
						| { kind: "issue"; node: IssueNodeView }
						| { kind: "pr"; pr: PrRowView }
						| { kind: "flow"; flow: ActiveFlowView }
					> = [
						...node.children.map((c) => ({ kind: "issue" as const, node: c })),
						...node.prs.map((p) => ({ kind: "pr" as const, pr: p })),
						...node.activeFlows.map((f) => ({ kind: "flow" as const, flow: f })),
					];

					for (let i = 0; i < entries.length; i++) {
						const entry = entries[i]!;
						const isLast = i === entries.length - 1;
						const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
						const nextIndent = childIndent + th.fg("borderMuted", isLast ? "   " : "│  ");
						if (entry.kind === "issue") {
							renderNode(entry.node, depth + 1, `${childIndent}${branchGlyph}`, nextIndent, sectionMilestone);
						} else if (entry.kind === "pr") {
							for (const line of this.renderPrLines(
								entry.pr,
								`${childIndent}${branchGlyph}`,
								nextIndent,
								contentW,
								th
							)) {
								pushRow(line);
							}
						} else {
							for (const line of this.renderPrePrFlowLines(
								entry.flow,
								`${childIndent}${branchGlyph}`,
								nextIndent,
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

			if (view.unlinkedPrePrFlows.length > 0) {
				pushRow("");
				pushRow(th.fg("accent", th.bold(`✦ Active agents (${view.unlinkedPrePrFlows.length})`)));
				for (let i = 0; i < view.unlinkedPrePrFlows.length; i++) {
					const isLast = i === view.unlinkedPrePrFlows.length - 1;
					const branchGlyph = th.fg("borderMuted", isLast ? "└─ " : "├─ ");
					const contIndent = th.fg("borderMuted", isLast ? "   " : "│  ");
					for (const line of this.renderPrePrFlowLines(view.unlinkedPrePrFlows[i]!, branchGlyph, contIndent, th)) {
						pushRow(line);
					}
				}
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

	resetScroll() {
		this.panel?.resetScroll();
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
				this.callbacks.getViewMode,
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
					} else if (action === "toggle-view") {
						this.panel?.resetScroll();
						this.callbacks.onToggleViewMode();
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
