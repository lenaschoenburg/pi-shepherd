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
	blocked?: string;
	recent: Exchange[];
}
export interface Project {
	name: string;
	armedProjects?: number;
	coordinator?: Coordinator;
	cards: Card[];
}
export interface Board {
	projects: (Project & { session: string })[];
	unavailable: number;
}
export interface Report {
	path: string;
	title: string;
	figures: string[];
}
