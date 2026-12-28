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
	gate?: { flowId: string; action: "answer" | "revise"; token: string };
}
export interface Project {
	name: string;
	armedProjects?: number;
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
