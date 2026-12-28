import { defineFacet, PI_WORKSPACE, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project } from "@earendil-works/pi-roam/v1/coding";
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
	useLinks,
	useMe,
	usePageSlot,
	useSelection,
	workspaceView,
} from "@earendil-works/pi-roam/v1/web";
import { type HomeTileProps, homePart } from "@earendil-works/pi-roam/v1/web/home";
import { composerPart, entryRenderer, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { allMainThreads, app, Desk, historyEntry, messages, Pulse, projectView } from "./contract.ts";
import styles from "./desk.module.css";
import { Inbox } from "./inbox.tsx";
import { Conversation, useControls } from "./interact.tsx";
import type { Board } from "./model.ts";
import { deskPlugin } from "./plugin.ts";
import { Directory, PROJECT_READ, ProjectScreen, projectRoute, useLocalFolder } from "./projects.tsx";
import { Reports } from "./reports.tsx";
import { ComposerPart, History, Panel, ProjectPanel, Topic } from "./transcript.tsx";

const route: RouteShape<string> = {
	parse: (parts) =>
		parts.length === 0 || ["stacks", "reports", "projects"].includes(parts[0])
			? { value: parts.join("/"), inner: [] }
			: undefined,
	format: (value) => (value ? value.split("/") : []),
};

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	entryRenderer(self, historyEntry, History);
	composerPart(self, { slot: "below", part: deskPlugin.id("reference"), component: ComposerPart });
	self.contribute(SessionParts, [
		sidePart({ token: Panel, title: messages.message("title"), icon: LayersIcon, component: ProjectPanel }),
	]);
	workspaceView(self, {
		id: projectView,
		title: messages.message("title"),
		kinds: [Project],
		read: PROJECT_READ,
		route: projectRoute,
		component: ProjectScreen,
	});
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
							title: count ? `Shepherd · ${count} pending` : "Shepherd",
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
	return <Connected held={hold.held} route={route} />;
}

function MainFolder({
	workspace,
	record,
}: {
	workspace: WorkspaceId;
	record: (id: WorkspaceId, folder: string | undefined | null) => void;
}) {
	const folder = useLocalFolder(workspace);
	useLayoutEffect(() => record(workspace, folder), [workspace, folder, record]);
	return null;
}

function Connected({ held, route }: { held: Connection; route: AppProps<string>["route"] }) {
	const [tab, session] = route.value.split("/");
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const edit = (key: string, value: string) => setDrafts((old) => ({ ...old, [key]: value }));
	const open = (key?: string) => route.go(key ? `projects/${key}` : "projects");
	const links = useLinks();
	const [, setTopic] = usePageSlot(Topic);
	const chosen = useSelection(allMainThreads, { workspace: PI_WORKSPACE });
	const [folders, setFolders] = useState<Record<string, string | null | undefined>>({});
	const record = useCallback(
		(id: WorkspaceId, folder: string | null | undefined) =>
			setFolders((old) => (old[id] === folder ? old : { ...old, [id]: folder })),
		[],
	);
	const rows = chosen.kind === "ready" && !chosen.moreAfter ? chosen.rows : [];
	const main = (folder?: string) => {
		const matches = rows.filter((row) => folder && folders[row.parent] === folder);
		return matches.length === 1 ? matches[0] : undefined;
	};
	const { controls, status } = useControls(
		held,
		(project, card) => {
			const text = card.number ? `For ${card.repo}#${card.number}: ` : `For branch ${card.head}: `;
			const target = main(project.folder);
			if (target && project.folder) {
				setTopic({ session: target.row, workspace: target.parent, folder: project.folder, text });
				links.open({ kind: "workspace", workspace: target.row }, { kind: "app", app: CodingApp });
				return;
			}
			if (!drafts[project.session]) edit(project.session, text);
			open(project.session);
		},
		(p) => (main(p.folder) ? "Discuss in Roam" : "Discuss in CLI"),
	);
	const board = useMemo(() => (held.data.board ? (JSON.parse(held.data.board) as Board) : null), [held.data.board]);
	const project = board?.projects.find((p) => p.session === session);
	return (
		<div className={styles.shell}>
			<div className={styles.content}>
				<header>
					<h1>Shepherd</h1>
					<nav>
						{[
							["", "Inbox"],
							["stacks", "Stacks"],
							["projects", "Projects"],
							["reports", "Reports"],
						].map(([value, label]) => (
							<button key={label} type="button" aria-pressed={tab === value} onClick={() => route.go(value)}>
								{label}
							</button>
						))}
					</nav>
				</header>
				{status}
				{rows.map((row) => (
					<MainFolder key={row.row} workspace={row.parent} record={record} />
				))}
				{tab === "reports" ? (
					<Reports
						held={held}
						path={route.value.slice(8)}
						go={(path) => route.go(path ? `reports/${path}` : "reports")}
					/>
				) : !board ? (
					<p>Reading sessions…</p>
				) : tab === "projects" ? (
					project?.coordinator ? (
						<section>
							<button type="button" onClick={() => open()}>
								← Projects
							</button>
							<h2>{project.name} · Original CLI session</h2>
							<Conversation
								key={project.session}
								project={project}
								controls={controls}
								draft={drafts[project.session] ?? ""}
								edit={(v) => edit(project.session, v)}
							/>
						</section>
					) : (
						<Directory board={board} chat={open} />
					)
				) : (
					<Inbox board={board} controls={controls} stacks={tab === "stacks"} />
				)}
			</div>
		</div>
	);
}
