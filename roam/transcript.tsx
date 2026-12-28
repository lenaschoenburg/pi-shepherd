import { PI_WORKSPACE, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { plugin, useHeld, useLinks, useMe, usePageSlot, useThings, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useConversationLocation, useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type ComposerButtonProps,
	type EntryRendererProps,
	type SidePartProps,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { Desk, projectView } from "./contract.ts";
import styles from "./desk.module.css";
import { Inbox } from "./inbox.tsx";
import { useControls } from "./interact.tsx";
import type { Board } from "./model.ts";

const web = plugin("shepherd.desk");
export const Topic = web.pageSlot<
	{ session: WorkspaceId; workspace: WorkspaceId; folder: string; text: string } | undefined
>("topic", { initial: undefined });
export const Panel = web.sidePart<undefined>("inbox");
const INFO = ["info"] as const;
const READ = ["board"] as const;

export function History({ entry }: EntryRendererProps<string>) {
	return (
		<details className={styles.history}>
			<summary>Imported CLI history · reference only</summary>
			<p>{typeof entry.data === "string" ? entry.data : "History unavailable"}</p>
		</details>
	);
}

// Use only the native composer's insertion API. No automatic send, no replacing an existing draft.
export function ComposerPart(props: ComposerButtonProps) {
	const me = useMe();
	return me?.kind === "person" && me.owner && props.where.session ? (
		<SessionButtons {...props} session={props.where.session} />
	) : null;
}
function useProjectPlace(session: SessionId, conversation: ComposerButtonProps["where"]["conversation"]) {
	const info = useWorkspace(session, INFO);
	const parent = info.kind === "ready" ? info.held.data.info.parent : undefined;
	const project = useWorkspace(parent ?? undefined, INFO);
	const location = useConversationLocation(session, undefined);
	const devices = useThings(PI_WORKSPACE, { kind: ThisDevice });
	const defaults = useNearestDefaults(parent ?? PI_WORKSPACE);
	if (
		!parent ||
		project.kind !== "ready" ||
		project.held.data.info.kind !== Project.name ||
		location.kind !== "ready" ||
		location.key !== conversation ||
		!location.chosen ||
		devices.kind !== "ready" ||
		location.chosen.machine !== devices.rows[0]?.thing ||
		defaults.kind !== "ready" ||
		defaults.home !== parent
	)
		return;
	const preset = defaults.defaults?.location;
	if (preset?.kind !== "folder" || preset.location.machine !== location.chosen.machine) return;
	return { parent, folder: location.chosen.folder, projectFolder: preset.location.folder };
}
function SessionButtons({ insert, where, session }: ComposerButtonProps & { session: SessionId }) {
	const [topic, setTopic] = usePageSlot(Topic);
	const side = useSessionSide();
	const place = useProjectPlace(session, where.conversation);
	const nested = place && place.projectFolder !== place.folder;
	const desk = useHeld(Desk, nested ? {} : undefined, READ);
	if (!place) return null;
	if (
		nested &&
		(desk.kind !== "ready" ||
			!desk.held.data.board ||
			!panelProjects(JSON.parse(desk.held.data.board), place, session).length)
	)
		return null;
	const target =
		topic?.session === session && topic.workspace === place.parent && topic.folder === place.folder
			? topic
			: undefined;
	return (
		<div className={styles.chips}>
			{side && (
				<button type="button" onClick={() => side.open(Panel)}>
					Shepherd
				</button>
			)}
			{target && (
				<>
					<button
						type="button"
						title={target.text}
						onClick={() => {
							insert(target.text);
							setTopic(undefined);
						}}
					>
						Insert project reference
					</button>
					<button type="button" onClick={() => setTopic(undefined)}>
						Dismiss
					</button>
				</>
			)}
		</div>
	);
}

function panelProjects(board: Board, place: { folder: string; projectFolder: string }, session: string) {
	const matches = board.projects.filter((p) => p.folder === place.projectFolder);
	if (place.folder === place.projectFolder || matches.length !== 1) return matches.length === 1 ? matches : [];
	const project = matches[0];
	const cards = project.cards.filter((c) => c.flow?.session === session && c.flow.folder === place.folder);
	return cards.length ? [{ ...project, cards }] : [];
}

export function ProjectPanel({ session, conversation }: SidePartProps<undefined>) {
	const me = useMe();
	const place = useProjectPlace(session, conversation);
	const enabled = me?.kind === "person" && me.owner;
	const desk = useHeld(Desk, enabled && place ? {} : undefined, READ);
	const links = useLinks();
	const [, setTopic] = usePageSlot(Topic);
	const { controls, status } = useControls(
		desk.kind === "ready" ? desk.held : undefined,
		(_p, c) => {
			if (place)
				setTopic({
					session,
					workspace: place.parent,
					folder: place.folder,
					text: c.number ? `For ${c.repo}#${c.number}: ` : `For branch ${c.head}: `,
				});
		},
		() => "Prepare reference in chat",
	);
	if (!enabled) return <p>Shepherd is available to the owner.</p>;
	if (!place) return <p>Open the main conversation in its local Coding project folder to use Shepherd.</p>;
	const { parent } = place;
	if (desk.kind !== "ready" || !desk.held.data.board) return <p>Connecting…</p>;
	const board = JSON.parse(desk.held.data.board) as Board;
	const matches = panelProjects(board, place, session);
	return (
		<div className={styles.shell}>
			<div className={styles.content}>
				<h2>Shepherd</h2>
				{status}
				{parent && (
					<a href={links.href({ kind: "workspace", workspace: parent }, { kind: "view", view: projectView })}>
						Project overview →
					</a>
				)}
				{matches.length === 1 ? (
					<Inbox board={{ projects: matches, unavailable: 0 }} scoped stacks={false} controls={controls} />
				) : (
					<p>No single live project agent for this conversation’s folder.</p>
				)}
			</div>
		</div>
	);
}
