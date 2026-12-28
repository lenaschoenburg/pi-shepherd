import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import { useLinks } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import styles from "./desk.module.css";
import { type Controls, Decisions } from "./interact.tsx";
import { type Board, type Card, coordinatorWarning } from "./model.ts";

const groups = ["Needs you", "Merge candidates", "In progress", "Awaiting review"];
export function Inbox({
	board,
	controls,
	stacks,
	scoped,
}: {
	board: Board;
	controls: Controls;
	stacks: boolean;
	scoped?: boolean;
}) {
	const [filter, setFilter] = useState("");
	const [query, setQuery] = useState("");
	const { projects, unavailable } = board;
	const expected = scoped ? 1 : Math.max(projects.length, ...projects.map((p) => p.armedProjects ?? 0));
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
	const warnings = projects
		.filter((p) => !active || p.session === active)
		.map((p) => ({ p, warning: coordinatorWarning(p) }))
		.filter((row) => row.warning);
	return (
		<>
			{warnings.map(({ p, warning }) => (
				<p key={p.session} role="alert">
					{p.name}: {warning}
				</p>
			))}
			{board.missing?.length ? <p role="alert">Runner unavailable: {board.missing.join(", ")}.</p> : null}
			{!!unavailable && <p role="alert">Some sessions could not be read. Check Pi on the build host.</p>}
			{expected > projects.length && (
				<p role="alert">
					Showing {projects.length} of {expected} armed projects. Reload the remaining Pi sessions when idle.
				</p>
			)}
			{!projects.length ? (
				<p>No project runners connected.</p>
			) : (
				<>
					<div className={styles.filters}>
						{!scoped && (
							<select aria-label="Project" value={active} onChange={(e) => setFilter(e.target.value)}>
								<option value="">Connected projects · {projects.length}</option>
								{projects.map((p) => (
									<option key={p.session} value={p.session}>
										{p.name}
									</option>
								))}
							</select>
						)}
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
											<Entry controls={controls} project={p} card={card} stack />
										</div>
									))}
								</section>
							) : null;
						})
					) : (
						<>
							{!count &&
								!warnings.length &&
								!board.missing?.length &&
								!unavailable &&
								expected === projects.length && <p>No decisions pending in this view.</p>}
							{groups.map((title, tier) => {
								const rows = entries.filter((e) => e.card.tier === tier);
								return rows.length ? (
									<section key={title}>
										<h2>
											{title} <small>{rows.length}</small>
										</h2>
										{rows.map(({ p, card }) => (
											<Entry key={`${p.session}:${card.id}`} controls={controls} project={p} card={card} />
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

export function Entry({
	controls,
	project,
	card: c,
	stack,
}: {
	controls: Controls;
	project: Board["projects"][number];
	card: Card;
	stack?: boolean;
}) {
	const links = useLinks();
	const base = project.cards.find(
		(p) => p.repo === c.repo && p.head && p.head === c.base && !p.id.startsWith("item:"),
	);
	return (
		<details className={styles.entry} data-tier={c.tier}>
			<summary>
				<div>
					<small>
						{stack ? `From ${base?.tag ?? c.base}` : project.name} · {c.tag}
					</small>
					<strong>{c.title}</strong>
					{c.flow?.session && (
						<a
							href={links.href(
								{ kind: "workspace", workspace: c.flow.session as WorkspaceId },
								{ kind: "app", app: CodingApp },
							)}
						>
							{c.flow.state === "working" ? "● Follow live" : "Open PR session"} →
						</a>
					)}
				</div>
				<div>
					<b>{c.label}</b>
					{c.gate?.choices?.some((option) => option.action !== "pause") && (
						<small className={styles.decisionHint}>Action available</small>
					)}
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
				{c.flow && (
					<p>
						Delivery · {c.flow.step}
						{c.flow.state === "working" && c.flow.startedAt
							? ` · started ${new Date(c.flow.startedAt).toLocaleTimeString()}`
							: ""}
					</p>
				)}
				{c.replacementRuns?.map((id) => (
					<p key={id}>
						Cancelled run superseded ·{" "}
						<a target="_blank" rel="noreferrer" href={`https://github.com/${c.repo}/actions/runs/${id}`}>
							Open replacement run ↗
						</a>
					</p>
				))}
				{c.failed?.map((f) => (
					<p key={f}>{f}</p>
				))}
				{c.detail && <p className={styles.detail}>{c.detail}</p>}
				{c.draft && (
					<blockquote>
						Draft · not posted<p className={styles.detail}>{c.draft}</p>
					</blockquote>
				)}
				{c.gate?.choices && <Decisions key={c.gate.token} controls={controls} project={project} card={c} />}
				{project.coordinator && (
					<button type="button" onClick={() => controls.discuss(project, c)}>
						{controls.destination(project)} →
					</button>
				)}
			</div>
		</details>
	);
}
