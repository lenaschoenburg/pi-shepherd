// Shared by the CLI exporter and the Roam preview, editor and worker.
export const HISTORY_LIMIT = 128_000;

// The only Shepherd data sent to the page. Never serialize a watch store, ledger or transcript.
export interface Card {
	id: string;
	tier: number;
	title: string;
	tag: string;
	label: string;
	hint: string;
	repo: string;
	number?: number;
	head?: string;
	base?: string;
	sha?: string;
	checks?: string;
	failed?: string[];
	replacementRuns?: number[];
	review?: string;
	detail?: string;
	draft?: string;
	gate?: { flowId: string; token: string; choices: Choice[] };
	flow?: {
		state: "working" | "waiting" | "paused" | "attention";
		step: string;
		startedAt?: number;
		session?: string;
		folder?: string;
	};
}
export interface Choice {
	action: "answer" | "revise" | "retry" | "pause" | "resume" | "ignore" | "approve" | "reply";
	label: string;
	preview: string;
}
export interface DeskRequest {
	id: string;
	token: string;
	action: string;
	message: string;
}
export interface Exchange {
	question: string;
	answer?: string;
	at: number;
}
export interface Coordinator {
	token: string;
	canPreview?: boolean;
	blocked?: string;
	recent: Exchange[];
}
export interface Fleet {
	entries: { key: string; agent: string; role?: string; model?: string; startedAt: number }[];
	omitted: number;
}
export interface Project {
	name: string;
	fleet?: Fleet;
	folder?: string;
	armedProjects?: number;
	coordinator?: Coordinator;
	native?: {
		session: string;
		state: "connected" | "waiting" | "paused";
		release?: string;
		failed?: boolean;
		unconfirmed?: boolean;
		unresolved?: number[];
	};
	cards: Card[];
}
export function coordinatorWarning({ native }: Project): string | undefined {
	if (!native) return;
	if (native.state === "paused") return "Shepherd is paused. Ask the coordinator to resume watching.";
	if (native.state === "waiting")
		return "Waiting for the native coordinator. Check the runner and session permissions.";
	if (native.unconfirmed)
		return "Wake delivery is unconfirmed. Shepherd will retry the same request; don't send a duplicate.";
	if (native.unresolved?.length)
		return `${native.failed ? "The last coordinator turn failed." : "The coordinator is idle."} Still open: event IDs ${native.unresolved.join(", ")}. Check what was done before asking it to continue.`;
	if (native.failed)
		return "The last coordinator turn failed. Check its conversation and open backlog before retrying.";
}

export interface Board {
	missing?: string[];
	folders?: string[];
	projects: (Project & { session: string })[];
	unavailable: number;
}
export interface Report {
	folder: string;
	path: string;
	title: string;
	figures: string[];
}
