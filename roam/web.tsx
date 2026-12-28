import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	type AppProps,
	appView,
	type Held,
	homePath,
	LayersIcon,
	pageHold,
	type RouteShape,
	useAction,
	useHeld,
	useMe,
} from "@earendil-works/pi-roam/v1/web";
import { type HomeTileProps, homePart } from "@earendil-works/pi-roam/v1/web/home";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { app, Desk, messages, Pulse } from "./contract.ts";
import styles from "./desk.module.css";
import type { Board, Card } from "./model.ts";
import { deskPlugin } from "./plugin.ts";
import { Reports } from "./reports.tsx";

const route: RouteShape<string> = {
	parse: (parts) =>
		parts.length === 0 || ["stacks", "reports"].includes(parts[0])
			? { value: parts.join("/"), inner: [] }
			: undefined,
	format: (value) => (value ? value.split("/") : []),
};

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	appView(self, { id: app, title: messages.message("title"), icon: LayersIcon, component: Workspace, route });
	homePart(self, { slot: "tile", part: deskPlugin.id("tile"), component: Tile });
	pageHold(self, InputPulse);
});

function useOwner() {
	const me = useMe();
	return me?.kind === "person" && me.owner;
}
function Tile({ onTile }: HomeTileProps) {
	const owner = useOwner();
	const hold = useHeld(Desk, owner ? {} : undefined, READ);
	const data = hold.kind === "ready" ? hold.held.data.board : "";
	const count = data
		? (JSON.parse(data) as Board).projects.flatMap((p) => p.cards).filter((c) => c.tier === 0).length
		: 0;
	useLayoutEffect(
		() =>
			onTile(
				owner
					? {
							title: count ? `Shepherd · ${count} need you` : "Shepherd",
							path: homePath([], app),
							glyph: {
								columns: 5,
								cells: [
									[0, 0, "blue"],
									[0, 1, "blue"],
									[0, 2, "blue"],
									[1, 2, "blue"],
									[2, 2, "blue"],
									[2, 3, "coral"],
									[2, 4, "coral"],
									[3, 2, "blue"],
									[4, 2, "blue"],
								],
							},
						}
					: null,
			),
		[owner, onTile, count],
	);
	return null;
}

// A connected browser must not by itself keep a build VM awake.
const NO_READ = [] as const;
function InputPulse() {
	const hold = useHeld(Pulse, useOwner() ? {} : undefined, NO_READ);
	const call = hold.kind === "ready" ? hold.held.plain.input : undefined;
	const { run } = useAction();
	useEffect(() => {
		if (!call) return;
		let last = 0;
		const input = (e: Event) => {
			if (e.isTrusted && Date.now() - last > 15000) {
				last = Date.now();
				void run((ctx) => call(ctx));
			}
		};
		const events = ["pointerdown", "keydown", "wheel", "touchstart"];
		for (const event of events) window.addEventListener(event, input, { capture: true, passive: true });
		return () => {
			for (const event of events) window.removeEventListener(event, input, true);
		};
	}, [call, run]);
	return null;
}

const READ = ["board"] as const;
export type Connection = Held<typeof Desk, typeof READ>;
function Workspace({ route }: AppProps<string>) {
	const hold = useHeld(Desk, useOwner() ? {} : undefined, READ);
	if (hold.kind !== "ready")
		return (
			<p>
				{hold.kind === "failed"
					? hold.error
					: hold.kind === "loading"
						? "Connecting…"
						: "Shepherd is available to the owner."}
			</p>
		);
	const tab = route.value.split("/")[0];
	return (
		<div className={styles.shell}>
			<div className={styles.content}>
				<header>
					<h1>Shepherd</h1>
					<nav>
						{[
							["", "Inbox"],
							["stacks", "Stacks"],
							["reports", "Reports"],
						].map(([value, label]) => (
							<button key={label} type="button" aria-pressed={tab === value} onClick={() => route.go(value)}>
								{label}
							</button>
						))}
					</nav>
				</header>
				{tab === "reports" ? (
					<Reports
						held={hold.held}
						path={route.value.slice(8)}
						go={(path) => route.go(path ? `reports/${path}` : "reports")}
					/>
				) : (
					<Inbox held={hold.held} stacks={tab === "stacks"} />
				)}
			</div>
		</div>
	);
}

const groups = ["Needs you", "Merge candidates", "In progress", "Awaiting review"];
function Inbox({ held, stacks }: { held: Connection; stacks: boolean }) {
	const [filter, setFilter] = useState("");
	const [query, setQuery] = useState("");
	const board = useMemo(() => (held.data.board ? (JSON.parse(held.data.board) as Board) : null), [held.data.board]);
	if (!board) return <p>Reading sessions…</p>;
	const { projects, unavailable } = board;
	const expected = Math.max(projects.length, ...projects.map((p) => p.armedProjects ?? 0));
	const active = projects.some((p) => p.session === filter) ? filter : "";
	const entries = projects
		.filter((p) => !active || active === p.session)
		.flatMap((p) => p.cards.map((card) => ({ p, card })))
		.filter(({ card }) => !stacks || !card.id.startsWith("item:"))
		.filter(({ card: c }) =>
			[c.title, c.tag, c.label, c.head, c.hint, c.detail]
				.join(" ")
				.toLowerCase()
				.includes(query.trim().toLowerCase()),
		);
	const count = entries.filter((e) => !e.card.tier).length;
	return (
		<>
			{!!unavailable && <p role="alert">Some sessions could not be read. Check Pi on the build host.</p>}
			{expected > projects.length && (
				<p role="alert">
					Showing {projects.length} of {expected} armed projects. Reload the remaining Pi sessions when idle.
				</p>
			)}
			{!projects.length ? (
				<p>No armed sessions connected. Open a project in Pi and turn Shepherd on.</p>
			) : (
				<>
					<div className={styles.filters}>
						<select aria-label="Project" value={active} onChange={(e) => setFilter(e.target.value)}>
							<option value="">Connected projects · {projects.length}</option>
							{projects.map((p) => (
								<option key={p.session} value={p.session}>
									{p.name}
								</option>
							))}
						</select>
						<input
							type="search"
							aria-label="Find a PR"
							placeholder="Find a PR, branch or reviewer"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
					</div>
					{!entries.length ? (
						<p>{query ? "No matching work." : "No active work in this view."}</p>
					) : stacks ? (
						projects.map((p) => {
							const cards = entries.filter((e) => e.p === p).map((e) => e.card);
							return cards.length ? (
								<section key={p.session}>
									<h2>
										{p.name} <small>{cards.length}</small>
									</h2>
									{stackOrder(cards).map(({ card, depth }) => (
										<div
											key={card.id}
											className={styles.branch}
											style={{ marginInlineStart: `${Math.min(depth, 6)}em` }}
										>
											<Entry held={held} project={p} card={card} stack />
										</div>
									))}
								</section>
							) : null;
						})
					) : (
						<>
							{!count && !unavailable && expected === projects.length && (
								<p>No decisions pending in this view.</p>
							)}
							{groups.map((title, tier) => {
								const rows = entries.filter((e) => e.card.tier === tier);
								return rows.length ? (
									<section key={title}>
										<h2>
											{title} <small>{rows.length}</small>
										</h2>
										{rows.map(({ p, card }) => (
											<Entry key={`${p.session}:${card.id}`} held={held} project={p} card={card} />
										))}
									</section>
								) : null;
							})}
						</>
					)}
				</>
			)}
		</>
	);
}

function stackOrder(cards: Card[]) {
	const result: { card: Card; depth: number }[] = [];
	const seen = new Set<Card>();
	const parent = (c: Card) => cards.find((p) => p.repo === c.repo && p.head && p.head === c.base);
	const visit = (card: Card, depth: number) => {
		if (seen.has(card)) return;
		seen.add(card);
		result.push({ card, depth });
		for (const c of cards) if (parent(c) === card) visit(c, depth + 1);
	};
	for (const c of cards) if (!parent(c)) visit(c, 0);
	for (const c of cards) visit(c, 0);
	return result;
}

function Entry({
	held,
	project,
	card: c,
	stack,
}: {
	held: Connection;
	project: Board["projects"][number];
	card: Card;
	stack?: boolean;
}) {
	const base = project.cards.find(
		(p) => p.repo === c.repo && p.head && p.head === c.base && !p.id.startsWith("item:"),
	);
	const [notice, setNotice] = useState("");
	return (
		<details className={styles.entry} data-tier={c.tier}>
			<summary>
				<div>
					<small>
						{stack ? `From ${base?.tag ?? c.base}` : project.name} · {c.tag}
					</small>
					<strong>{c.title}</strong>
				</div>
				<div>
					<b>{c.label}</b>
					<small>{c.hint}</small>
				</div>
			</summary>
			<div className={styles.inspect}>
				{c.number && (
					<a target="_blank" rel="noreferrer" href={`https://github.com/${c.repo}/pull/${c.number}`}>
						Open {c.repo}#{c.number} ↗
					</a>
				)}
				<p>
					{c.head} → {c.base} {c.sha && `· ${c.sha}`}
				</p>
				{c.checks && (
					<p>
						CI: {c.checks}
						{c.review && ` · ${c.review}`}
					</p>
				)}
				{c.failed?.map((f) => (
					<p key={f}>{f}</p>
				))}
				{c.detail && <p className={styles.detail}>{c.detail}</p>}
				{c.draft && (
					<blockquote>
						Draft · not posted<p className={styles.detail}>{c.draft}</p>
					</blockquote>
				)}
				{c.gate && (
					<Guide
						key={c.gate.token}
						held={held}
						session={project.session}
						id={c.gate.flowId}
						gate={c.gate}
						notify={setNotice}
					/>
				)}
				{!c.tier && <small>Review public actions in the project’s Pi session.</small>}
				{notice && <output>{notice}</output>}
			</div>
		</details>
	);
}

function Guide({
	held,
	session,
	id,
	gate,
	notify,
}: {
	held: Connection;
	session: string;
	id: string;
	gate: NonNullable<Card["gate"]>;
	notify: (message: string) => void;
}) {
	const [message, setMessage] = useState("");
	const [sent, setSent] = useState(false);
	const action = useAction(held);
	const submit = async () => {
		const result = await action.run((ctx) => held.plain.guide({ session, id, message, token: gate.token }, ctx));
		if (result.kind === "done") {
			notify(result.value);
			setSent(true);
		}
	};
	return (
		<div>
			<textarea
				disabled={action.pending || sent}
				aria-label="Private guidance"
				placeholder="Private guidance to the agent"
				value={message}
				maxLength={8000}
				onChange={(e) => setMessage(e.target.value)}
			/>
			<button type="button" disabled={!message.trim() || action.pending || sent} onClick={submit}>
				{gate.action === "answer" ? "Send private answer" : "Request revision"}
			</button>
			<p>The agent will resume and may push changes. This message is not a GitHub reply.</p>
			{action.error && <p role="alert">{action.error}</p>}
		</div>
	);
}
