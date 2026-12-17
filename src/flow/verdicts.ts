export interface SimplifyVerdict {
	verdict: "UPDATED" | "NO_CUTS";
	summary: string;
}

export interface ReviewVerdict {
	verdict: "HAPPY" | "NEEDS_CHANGES";
	summary: string;
}

export interface TriageVerdict {
	classification: "NO_ACTION" | "SIMPLE_NIT" | "SUBSTANTIAL";
	summary: string;
	draftReply: string;
}

export type BotFixOutcome = "FIXED" | "RERAN_FLAKE" | "UNRELATED_FLAKE" | "WAIT_CI";

export type CiTriageOutcome = "CODE_FIX_NEEDED" | "RERAN_FLAKE" | "UNRELATED_FLAKE" | "WAIT_CI";

export interface DescribeRefreshVerdict {
	status: "UPDATED" | "UNCHANGED";
	description: string;
}

/** Deterministically strip internal workflow verdict markers or outer headers from a PR description. */
export function sanitizePrDescription(raw: string): string {
	return raw
		.split(/\r?\n/)
		.filter(
			(line) =>
				!/^\s*(?:SIMPLIFY_VERDICT|REVIEW_VERDICT|TRIAGE_CLASSIFICATION|PR_DESCRIPTION_STATUS)\s*:/i.test(line),
		)
		.join("\n")
		.replace(/^##\s*Description\s*\r?\n+/i, "")
		.replace(/\r?\n+##\s*Related issues[\s\S]*$/i, "")
		.trim();
}

export function parseRefreshDescriptionVerdict(raw: string): DescribeRefreshVerdict {
	const match = raw.match(/PR_DESCRIPTION_STATUS:\s*(UPDATED|UNCHANGED)/i);
	if (!match || match[1]!.toUpperCase() === "UNCHANGED") {
		return { status: "UNCHANGED", description: "" };
	}
	const after = raw.slice(match.index! + match[0].length);
	const description = sanitizePrDescription(after);
	if (!description) return { status: "UNCHANGED", description: "" };
	return { status: "UPDATED", description };
}

export function parseSimplifyVerdict(text: string): SimplifyVerdict {
	const match = text.match(/SIMPLIFY_VERDICT:\s*(UPDATED|NO_CUTS)/i);
	const verdict = match && match[1]!.toUpperCase() === "NO_CUTS" ? "NO_CUTS" : "UPDATED";
	return { verdict, summary: text.trim().slice(0, 24_000) };
}

export function parseReviewVerdict(text: string): ReviewVerdict {
	const match = text.match(/REVIEW_VERDICT:\s*(HAPPY|NEEDS_CHANGES)/i);
	// Default conservatively to NEEDS_CHANGES if marker is missing so silent failures can't slip through
	const verdict = match && match[1]!.toUpperCase() === "HAPPY" ? "HAPPY" : "NEEDS_CHANGES";
	return { verdict, summary: text.trim().slice(0, 32_000) };
}

function finalMarker<T extends string>(text: string, marker: string, allowed: readonly T[]): T | undefined {
	let verdict: T | undefined;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.replace(/^[*`\s]+|[*`\s]+$/g, "").toUpperCase();
		if (!line.startsWith(`${marker}:`)) continue;
		const token = line.slice(marker.length + 1).trim();
		const match = allowed.find(value => token === value);
		if (!match || (verdict && verdict !== match)) return;
		verdict = match;
	}
	return verdict;
}

export function parseCiTriageVerdict(text: string) {
	return {
		verdict: finalMarker<CiTriageOutcome>(text, "CI_TRIAGE_VERDICT", ["CODE_FIX_NEEDED", "RERAN_FLAKE", "UNRELATED_FLAKE", "WAIT_CI"]),
		summary: text.trim().slice(0, 16_000),
	};
}

export function parseBotFixVerdict(text: string) {
	return finalMarker<BotFixOutcome>(text, "BOT_FIX_VERDICT", ["FIXED", "RERAN_FLAKE", "UNRELATED_FLAKE", "WAIT_CI"]);
}

export function parseTriageVerdict(text: string): TriageVerdict {
	const markers = text.split(/\r?\n/).filter(line => /TRIAGE_CLASSIFICATION:/i.test(line));
	const raw = markers.length === 1 ? markers[0]!.trim().match(/^TRIAGE_CLASSIFICATION:\s*(NO_ACTION|SIMPLE_NIT|SUBSTANTIAL)$/i)?.[1]?.toUpperCase() : undefined;
	const classification: TriageVerdict["classification"] =
		raw === "NO_ACTION" ? "NO_ACTION" : raw === "SIMPLE_NIT" ? "SIMPLE_NIT" : "SUBSTANTIAL";

	const summaryMatch = text.match(/TRIAGE_SUMMARY:\s*([\s\S]*?)(?:DRAFT_REPLY:|$)/i);
	const draftMatch = text.match(/DRAFT_REPLY:\s*([\s\S]*)$/i);

	return {
		classification,
		summary: (summaryMatch?.[1] ?? text).trim().slice(0, 8_000),
		draftReply: (draftMatch?.[1] ?? "").trim().slice(0, 8_000),
	};
}
