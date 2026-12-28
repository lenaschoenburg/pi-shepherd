import { Markdown } from "@earendil-works/elanor-markdown/react";
import { mayMake, PI_WORKSPACE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project, ProjectView } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	homePath,
	type RouteShape,
	useAction,
	useHeld,
	useLinkHref,
	useLinks,
	useMe,
	useSelection,
	useThings,
	useWorkspace,
	type WorkspaceViewProps,
} from "@earendil-works/pi-roam/v1/web";
import { useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { app, codingProjects, Desk, projectView, sessions } from "./contract.ts";
import styles from "./desk.module.css";
import { Entry, Inbox } from "./inbox.tsx";
import { type Controls, Conversation, useControls } from "./interact.tsx";
import type { Board } from "./model.ts";
import { Reports, safeUrl } from "./reports.tsx";
import type { Connection } from "./web.tsx";

type Live = Board["projects"][number];
export const PROJECT_READ = ["info"] as const;
const READ = ["board"] as const;
const ROOT = ["makes"] as const;
export const projectRoute: RouteShape<string> = {
	parse: (parts) =>
		!parts.length || ["prs", "stacks", "agent", "library"].includes(parts[0])
			? { value: parts.join("/"), inner: [] }
			: undefined,
	format: (value) => (value ? value.split("/") : []),
};

// A display name can change, and the same path on an SSH machine is not this folder.
function useLocalFolder(workspace: WorkspaceId) {
	const defaults = useNearestDefaults(workspace);
	const devices = useThings(PI_WORKSPACE, { kind: ThisDevice });
	if (defaults.kind === "loading" || devices.kind === "loading") return undefined;
	if (defaults.kind !== "ready" || devices.kind !== "ready" || !devices.rows.length) return null;
	const choice = defaults.defaults?.location;
	return defaults.home === workspace && choice?.kind === "folder" && choice.location.machine === devices.rows[0].thing
		? choice.location.folder
		: null;
}

function ProjectLink({
	workspace,
	name,
	board,
	record,
}: {
	workspace: WorkspaceId;
	name: string;
	board: Board;
	record: (workspace: WorkspaceId, folder: string | null | undefined) => void;
}) {
	const folder = useLocalFolder(workspace);
	const links = useLinks();
	useLayoutEffect(() => record(workspace, folder), [workspace, folder, record]);
	if (!folder) return null;
	const live = board.projects.find((p) => p.folder === folder);
	const needs = live?.cards.filter((c) => c.tier === 0).length;
	return (
		<a
			className={styles.projectLink}
			href={links.href({ kind: "workspace", workspace }, { kind: "view", view: projectView })}
		>
			<strong>{name}</strong>
			<small>{folder}</small>
			<span>{live ? (live.coordinator?.blocked ?? "Connected") : "CLI disconnected"}</span>
			{live && (
				<small>
					{live.cards.length} work items
					{live.fleet?.entries.length ? ` · ${live.fleet.entries.length + live.fleet.omitted} active agents` : ""}
				</small>
			)}
			{!!needs && <b>Needs you · {needs}</b>}
		</a>
	);
}

export function Directory({ board, chat }: { board: Board; chat: (session: string) => void }) {
	const root = useWorkspace(PI_WORKSPACE, ROOT);
	const list = useSelection(codingProjects, { workspace: PI_WORKSPACE });
	const links = useLinks();
	const action = useAction();
	// Wait for location resolution before offering to create another workspace for the same folder.
	const [locations, setLocations] = useState<Record<string, string | null | undefined>>({});
	const record = useCallback(
		(workspace: WorkspaceId, folder: string | null | undefined) =>
			setLocations((old) => (old[workspace] === folder ? old : { ...old, [workspace]: folder })),
		[],
	);
	if (list.kind !== "ready") return <p>{list.kind === "failed" ? list.error : "Loading Roam projects…"}</p>;
	const make = root.kind === "ready" && mayMake(root.held.data.makes, Project) ? root.held.can.make : undefined;
	const create = async (p: Pick<Live, "name" | "folder">) => {
		if (!make || !p.folder) return;
		const made = await action.run((ctx) =>
			make.makeWorkspace({ kind: Project.name, name: p.name, input: { folder: p.folder, private: true } }, ctx),
		);
		if (made.kind === "done")
			links.open({ kind: "workspace", workspace: made.value.workspace }, { kind: "view", view: projectView });
	};
	const ready = !list.moreAfter && list.rows.every((row) => locations[row.row] !== undefined);
	const candidates: (Pick<Live, "name" | "folder"> & { session?: string })[] = board.projects.map((p) => ({
		name: p.name,
		folder: p.folder,
		session: p.coordinator && p.session,
	}));
	for (const folder of board.folders ?? []) {
		if (!candidates.some((p) => p.folder === folder)) candidates.push({ name: folder.split("/").at(-1)!, folder });
	}
	const remaining = candidates.filter((p) => !p.folder || !list.rows.some((row) => locations[row.row] === p.folder));
	return (
		<>
			<p>Open a Coding project on this device. Its folder connects it to the running project agent.</p>
			<div className={styles.tiles}>
				{list.rows.map((row) => (
					<ProjectLink key={row.row} workspace={row.row} name={row.name} board={board} record={record} />
				))}
			</div>
			{list.moreAfter && (
				<button type="button" disabled={action.pending} onClick={() => action.run((ctx) => list.more(ctx))}>
					More projects
				</button>
			)}
			{ready && remaining.length > 0 && (
				<section>
					<h2>Connect a project</h2>
					{remaining.map((p) => (
						<div className={styles.connect} key={p.session ?? p.folder ?? p.name}>
							<div>
								<strong>{p.name}</strong>
								<small>{p.folder ?? "Reload the Pi session when idle to connect its folder."}</small>
							</div>
							<div className={styles.actions}>
								{p.session && (
									<button type="button" onClick={() => chat(p.session!)}>
										Message agent
									</button>
								)}
								{p.folder && make && (
									<button
										className={styles.primary}
										type="button"
										disabled={action.pending}
										onClick={() => create(p)}
									>
										Create private project
									</button>
								)}
							</div>
						</div>
					))}
				</section>
			)}
			{!candidates.length && !list.rows.length && <p>Arm a CLI session to connect your first project.</p>}
			{action.error && <p role="alert">{action.error}</p>}
		</>
	);
}

type Props = WorkspaceViewProps<typeof PROJECT_READ, string>;
export function ProjectScreen(props: Props) {
	const me = useMe();
	if (me?.kind !== "person" || !me.owner) return <p>Shepherd is available to the owner.</p>;
	return <ProjectDesk key={props.workspace} {...props} />;
}
function ProjectDesk({ workspace, held, route }: Props) {
	const desk = useHeld(Desk, {}, READ);
	const folder = useLocalFolder(workspace);
	const links = useLinks();
	const href = useLinkHref();
	const action = useAction(held);
	const info = held.data.info;
	const rename = held.can.rename;
	const isDefault = info.opensWith?.kind === "view" && info.opensWith.view === projectView;
	const [tab] = route.value.split("/");
	return (
		<div className={styles.shell}>
			<div className={styles.content}>
				<div className={styles.actions}>
					<a href={href(homePath(["projects"], app))}>← Projects</a>
					<a href={links.href({ kind: "workspace", workspace }, { kind: "app", app: CodingApp })}>
						Show in Coding
					</a>
					<a href={links.href({ kind: "workspace", workspace }, { kind: "view", view: ProjectView })}>
						New Roam session
					</a>
					{rename && !info.opensWith && (
						<button
							type="button"
							disabled={action.pending}
							onClick={() =>
								action.run((ctx) =>
									rename.setOpensWith({ opensWith: { kind: "view", view: projectView } }, ctx),
								)
							}
						>
							Open here by default
						</button>
					)}
					{isDefault && <small>Default view</small>}
				</div>
				{action.error && <p role="alert">{action.error}</p>}
				<header className={styles.projectHeader}>
					<div>
						<h1>{info.name}</h1>
						<small>{folder}</small>
					</div>
					<nav>
						{[
							["", "Overview"],
							["agent", "Agent"],
							["prs", "Pull requests"],
							["stacks", "Stacks"],
							["library", "Library"],
						].map(([id, title]) => (
							<button key={title} type="button" aria-pressed={tab === id} onClick={() => route.go(id)}>
								{title}
							</button>
						))}
					</nav>
				</header>
				{folder === null ? (
					<p>Set the Coding project’s folder to a local project on this device.</p>
				) : desk.kind === "failed" ? (
					<p>{desk.error}</p>
				) : !folder || desk.kind !== "ready" || !desk.held.data.board ? (
					<p>Connecting…</p>
				) : (
					<ProjectBody key={folder} workspace={workspace} folder={folder} held={desk.held} route={route} />
				)}
			</div>
		</div>
	);
}

function ProjectBody({
	held,
	workspace,
	folder,
	route,
}: {
	held: Connection;
	folder: string;
	workspace: WorkspaceId;
	route: Props["route"];
}) {
	const board = useMemo(() => JSON.parse(held.data.board) as Board, [held.data.board]);
	const matches = board.projects.filter((p) => p.folder === folder);
	const project = matches.length === 1 ? matches[0] : undefined;
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const edit = (p: Live, text: string) => setDrafts((old) => ({ ...old, [p.session]: text }));
	const discuss = (p: Live, topic: string) => {
		if (!drafts[p.session]) edit(p, topic);
		route.go("agent");
	};
	const { controls, status } = useControls(held, (p, c) => discuss(p, c.number ? `For ${c.repo}#${c.number}: ` : ""));
	const conversation = project?.coordinator ? (
		<Conversation
			key={project.session}
			project={project}
			controls={controls}
			draft={drafts[project.session] ?? ""}
			edit={(text) => edit(project, text)}
		/>
	) : null;
	const last = project?.coordinator?.recent[0];
	const tab = route.value.split("/")[0];
	const library = (
		<Reports
			held={held}
			folder={folder}
			path={route.value.slice(8)}
			go={(path) => route.go(path ? `library/${path}` : "library")}
			discuss={project?.coordinator ? (path) => discuss(project, `Regarding ~/Projects/${path}: `) : undefined}
		/>
	);
	return (
		<>
			{status}
			{!project && (
				<p>
					{matches.length
						? "Multiple sessions claim this folder. Choose one owner in Pi."
						: "CLI disconnected. Arm Shepherd in this folder to see its live work."}
				</p>
			)}
			{tab === "library" ? (
				library
			) : tab === "agent" ? (
				conversation
			) : tab === "prs" || tab === "stacks" ? (
				project && (
					<Inbox
						board={{ projects: [project], unavailable: 0 }}
						scoped
						stacks={tab === "stacks"}
						controls={controls}
					/>
				)
			) : (
				<>
					<div className={styles.overview}>
						<section>
							<h2>Project agent</h2>
							<p>{project?.coordinator?.blocked ?? (project ? "Available" : "Offline")}</p>
							{conversation && (
								<button type="button" className={styles.primary} onClick={() => route.go("agent")}>
									Message {project?.name}
								</button>
							)}
							{last && (
								<div className={styles.excerpt}>
									{last.answer ? (
										<Markdown text={last.answer} urlTransform={safeUrl} />
									) : (
										<p>{last.question}</p>
									)}
								</div>
							)}
							{project?.fleet && (project.fleet.entries.length > 0 || project.fleet.omitted > 0) && (
								<>
									<h2>Active agents</h2>
									{project.fleet.entries.map((child) => (
										<p key={child.key}>
											<strong>{child.role || child.agent}</strong>
											<br />
											<small>
												{[
													child.role && child.agent,
													child.model,
													`Started ${new Date(child.startedAt).toLocaleTimeString()}`,
												]
													.filter(Boolean)
													.join(" · ")}
											</small>
										</p>
									))}
									{project.fleet.omitted > 0 && <small>+ {project.fleet.omitted} more in Pi</small>}
								</>
							)}
							<Sessions workspace={workspace} />
						</section>
						<section>
							<WorkSummary project={project} controls={controls} open={() => route.go("prs")} />
						</section>
					</div>
					{library}
				</>
			)}
		</>
	);
}
function WorkSummary({ project, controls, open }: { project?: Live; controls: Controls; open: () => void }) {
	if (!project)
		return (
			<>
				<h2>Project library</h2>
				<p>Saved plans and reports are available without the CLI.</p>
			</>
		);
	if (!project.cards.length)
		return (
			<>
				<h2>No open work</h2>
				<p>Send a task to the project agent or start a conversation about a document.</p>
			</>
		);
	const attention = project.cards.filter((c) => !c.tier);
	const working = project.cards.filter((c) => c.flow?.state === "working" && c.tier !== 0);
	const other = project.cards
		.filter((c) => c.tier !== 0 && c.flow?.state !== "working")
		.slice(0, Math.max(0, 3 - attention.length - working.length));
	const groups = [
		{ title: "Needs you", cards: attention },
		{ title: "Running now", cards: working },
		{ title: "Work in progress", cards: other },
	];

	return (
		<>
			{groups
				.filter((g) => g.cards.length)
				.map(({ title, cards }) => (
					<div key={title}>
						<h2>
							{title} <small>{cards.length}</small>
						</h2>
						{cards.map((card) => (
							<Entry key={`${project.session}:${card.id}`} card={card} project={project} controls={controls} />
						))}
					</div>
				))}
			<button type="button" onClick={open}>
				All work · {project.cards.length} →
			</button>
		</>
	);
}

function Sessions({ workspace }: { workspace: WorkspaceId }) {
	const list = useSelection(sessions, { workspace });
	const links = useLinks();
	const action = useAction();
	if (list.kind !== "ready" || !list.rows.length) return null;
	return (
		<>
			<h2>Roam sessions</h2>
			{list.rows.map((row) => (
				<p key={row.row}>
					<a href={links.href({ kind: "workspace", workspace: row.row }, { kind: "app", app: CodingApp })}>
						{row.name}
					</a>{" "}
					· {row.attention === "none" ? "idle" : row.attention}
				</p>
			))}
			{list.moreAfter && (
				<button type="button" disabled={action.pending} onClick={() => action.run((ctx) => list.more(ctx))}>
					More sessions
				</button>
			)}
		</>
	);
}
