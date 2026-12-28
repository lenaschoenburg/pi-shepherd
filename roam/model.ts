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
	review?: string;
	detail?: string;
	draft?: string;
	gate?: { flowId: string; token: string; choices: Choice[] };
	flow?: { state: "working" | "waiting" | "paused" | "attention"; step: string; startedAt?: number };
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
	native?: { session: string; state: "connected" | "waiting" | "paused" };
	cards: Card[];
}
export interface Board {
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
