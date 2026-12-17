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
	hyperlink,
	type Component,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { legacyQueueHint, priority } from "./decisions.ts";
import { queueHint } from "./pr-status.ts";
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
	renderWidget: (width: number, visible: boolean, theme: Theme) => string[];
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

		const state = priority(pr.activeFlow, pr, pr.hasNeedsYou);
		const label = state.tier === 3 || (state.tier === 2 && pr.inMergeQueue) ? "" : state.label;
		const suffix = label ? th.fg(state.tier === 0 ? "warning" : state.tier === 1 ? "success" : "muted", label)
			: options?.showIssueTag && pr.ownerIssueNumber && contentW >= 46
				? safeLink(th.fg("dim", `#${pr.ownerIssueNumber}`), pr.ownerIssueUrl)
				: "";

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
		const leadTag = `${styledPill} ${ciIcon} `;
		const reserved = visibleWidth(leadTag) + visibleWidth(numPart) + (suffix ? visibleWidth(suffix) + 1 : 0);
		const prefix = truncateToWidth(treePrefix, Math.max(0, contentW - reserved), "");
		const avail = Math.max(0, contentW - visibleWidth(prefix) - visibleWidth(leadTag) - (suffix ? visibleWidth(suffix) + 1 : 0));
		const titleText = avail > visibleWidth(numPart) + 1
			? ` ${truncateToWidth(th.fg(titleColor, pr.title), avail - visibleWidth(numPart) - 1, "…", false)}`
			: "";
		const linked = safeLink(`${numPart}${titleText}`, pr.url);
		const pad = suffix ? " ".repeat(Math.max(1, contentW - visibleWidth(`${prefix}${leadTag}${linked}${suffix}`))) : "";
		const lines = [`${prefix}${leadTag}${linked}${pad}${suffix}`];

		// Line 2: reserved strictly for rare operational states not expressible via the 2 line-1 channels
		const details: string[] = [];
		if (pr.activeFlow?.state === "attention" && label !== pr.activeFlow.badgeText) {
			details.push(th.fg("warning", pr.activeFlow.badgeText));
		}
		if (pr.inMergeQueue) {
			const position = pr.mergeQueuePosition ? ` #${pr.mergeQueuePosition}` : "";
			const hint = queueHint(pr) || legacyQueueHint(pr.activeFlow);
			const indent = `${continuationIndent}  `;
			const full = [`in merge queue${position}`, hint].filter(Boolean).join(" · ");
			const compact = `MQ${position} · ${queueHint({ ...pr, mergeQueueState: undefined }) || hint}`;
			const text = visibleWidth(indent + full) <= contentW ? full : compact;
			lines.push(`${visibleWidth(indent + text) <= contentW ? indent : " "}${th.fg("warning", text)}`);
		}
		const check = pr.failedCheckNames?.[0] ?? pr.ciEta?.bottleneck ?? pr.pendingCheck;
		if (check) details.push(th.fg(pr.checkState === "failing" ? "error" : "muted", check));
		if (state.tier !== 3 && options?.showStackDetails !== false) {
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
		const state = priority(flow);
		const line1 = flow.prNumber
			? `${treePrefix}${icon} #${flow.prNumber} ${th.fg(state.tier === 1 ? "success" : state.tier === 0 ? "warning" : "muted", state.label)} ${flow.title}`
			: `${treePrefix}${icon} ${phaseStyled} ${flow.branch}${issueTag}`;
		const lines = [line1];
		if (flow.detail && state.tier === 0) {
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

		// One connector per root. Show order for chains and explicit parents for forks,
		// so even repeated forks cost no extra columns per level.
		for (const [index, root] of group.roots.entries()) {
			const last = index === group.roots.length - 1;
			const connector = th.fg("borderMuted", last ? "└─ " : "├─ ");
			const indent = th.fg("borderMuted", last ? "   " : "│  ");
			const row = (node: StackNodeView, pillOverride: string) => {
				for (const line of this.renderPrLines(node.pr, node === root ? connector : indent, indent, contentW, th, {
					pillOverride, showIssueTag: true, showStackDetails: false,
				})) pushRow(line);
			};
			const chain = flattenLinearChain(root);
			if (chain && chain.length > 1) {
				const width = Math.max(2, String(chain.length).length);
				chain.forEach((node, i) => row(node, String(i + 1).padEnd(width)));
			} else {
				const branch = (node: StackNodeView, pill: string) => {
					row(node, pill);
					for (const child of node.children) branch(child, `↳#${node.pr.number}`);
				};
				branch(root, group.isDefaultBase ? "PR" : "↳ ");
			}
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const view = this.getView();

		if (width < 4) return [];
		const panelWidth = width;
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
		let clippedTitle: string;
		if (view.epic) {
			const numSuffix = th.fg("dim", ` #${view.epic.number}`);
			const stTag = view.epic.status ? ` ${th.fg("dim", `· ${view.epic.status}`)}` : "";
			const numW = visibleWidth(numSuffix);
			const stW = visibleWidth(stTag);
			const labelRaw = `▸ ${view.epic.label}`;
			const showStatus = stTag && visibleWidth(labelRaw) + numW + stW <= maxTitleW;
			const labelBudget = Math.max(4, maxTitleW - numW - (showStatus ? stW : 0));
			const labelClipped = truncateToWidth(th.fg("mdLink", th.bold(labelRaw)), labelBudget, "…", false);
			clippedTitle = `${safeLink(labelClipped, view.epic.url)}${numSuffix}${showStatus ? stTag : ""}`;
		} else {
			clippedTitle = truncateToWidth(th.fg("accent", th.bold("👁 Shepherd")), maxTitleW, "…", false);
		}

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
				const prLink = safeLink(th.fg("accent", th.bold(`#${item.prNumber}`)), item.prUrl);
				pushRow(` ${prLink} ${th.fg("dim", `[${item.id}]`)} ${item.parkedSummary ?? item.summary}`);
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
				summaryParts.push(`${view.summary.activeFlows} ${view.summary.activeFlows === 1 ? "flow" : "flows"}`);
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
			if (view.summary.activeFlows > 0) summaryParts.push(`${view.summary.activeFlows} ${view.summary.activeFlows === 1 ? "flow" : "flows"}`);
			if (view.summary.watchedPrs > 0 && visibleWidth(summaryParts.join(" · ")) + 13 <= contentW) {
				summaryParts.push(`${view.summary.watchedPrs} watched`);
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

		if (!view.epic && !view.stackGroups.length) {
			for (const flow of view.prePrFlows) {
				for (const line of this.renderPrePrFlowLines(flow, "", "", th)) pushRow(line);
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
				? ` ${this.scrollOffset + 1}-${this.scrollOffset + visibleCount}/${totalBody} · scroll · Alt+W `
				: " Alt+W hide ";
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
		return Boolean(v.epic) || v.summary.activeFlows > 0 || v.summary.watchedPrs > 0 || v.needsYou.length > 0 || v.openBacklog.length > 0;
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
				render: (width: number) => this.callbacks.renderWidget(width,
					Boolean(this.overlayHandle) && tui.terminal.columns >= MIN_TERMINAL_WIDTH, theme),
				invalidate: () => {
					this.panel?.invalidate();
				},
				dispose: () => {
					this.unmountOverlay();
					if (this.activeTui === tui) this.activeTui = null;
				},
			};
		}, { placement: "aboveEditor" });
	}

	setVisible(visible: boolean, ctx?: ExtensionContext) {
		if (ctx) this.activeCtx = ctx;
		if (visible && this.activeTui && this.activeTui.terminal.columns < MIN_TERMINAL_WIDTH) {
			ctx?.ui.notify(`Sidebar needs ${MIN_TERMINAL_WIDTH} columns; showing compact status above the editor.`, "info");
		}
		this.userHidden = !visible;
		this.sync();
	}

	toggle(ctx?: ExtensionContext): boolean {
		this.setVisible(this.userHidden || (this.activeTui?.terminal.columns ?? Infinity) < MIN_TERMINAL_WIDTH, ctx);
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
			this.activeTui.requestRender();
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
