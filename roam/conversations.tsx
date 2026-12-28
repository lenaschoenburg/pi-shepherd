import { MyMarks, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp, ProjectView } from "@earendil-works/pi-roam/v1/coding";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { PrivateChoice, useAction, useHeld, useLinks, usePageSlot, useSelection } from "@earendil-works/pi-roam/v1/web";
import { firstOffered, ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { useState } from "react";
import { HISTORY_LIMIT, primary, primarySessions, StartConversation, sessions } from "./contract.ts";
import styles from "./desk.module.css";
import { type Board, coordinatorWarning } from "./model.ts";
import { Topic } from "./transcript.tsx";

const NONE = [] as const;
type Live = Board["projects"][number];

/** Only a direct, unarchived child explicitly chosen by this person is the project conversation. */
export function useMainThread(workspace: WorkspaceId, folder: string) {
	const list = useSelection(primarySessions, { workspace });
	const links = useLinks();
	const [, setTopic] = usePageSlot(Topic);
	const main = list.kind === "ready" && !list.moreAfter && list.rows.length === 1 ? list.rows[0] : undefined;
	function discuss(text: string) {
		if (!main) return;
		setTopic({ session: main.row, workspace, folder, text });
		links.open({ kind: "workspace", workspace: main.row }, { kind: "app", app: CodingApp });
	}
	return { list, main, discuss };
}

export function Conversations({
	workspace,
	folder,
	project,
	thread,
	full,
	manage,
	legacy,
}: {
	workspace: WorkspaceId;
	folder: string;
	project?: Live;
	thread: ReturnType<typeof useMainThread>;
	full: boolean;
	manage: () => void;
	legacy: () => void;
}) {
	const links = useLinks();
	const marks = useHeld(MyMarks, {}, NONE);
	const list = useSelection(sessions, { workspace });
	const action = useAction();
	const { list: chosen, main } = thread;
	if (chosen.kind !== "ready" || list.kind !== "ready" || marks.kind !== "ready")
		return <p>{[chosen, list, marks].find((h) => h.kind === "failed")?.error ?? "Loading conversations…"}</p>;
	const open = (row: WorkspaceId) =>
		links.open({ kind: "workspace", workspace: row }, { kind: "app", app: CodingApp });
	const mark = (row: WorkspaceId, value: boolean) =>
		action.run((ctx) => marks.held.plain.set({ workspace: row, row, mark: primary.name, value }, ctx));
	const selected = chosen.rows.length > 0;
	const warning = project && coordinatorWarning(project);
	return (
		<>
			<h2>Project conversation</h2>
			{project?.native && (
				<p role={warning ? "alert" : undefined}>
					{warning ?? "Shepherd sends PR events here even when the browser is closed."}
				</p>
			)}
			{project?.native && project.native.session !== main?.row ? (
				<button type="button" onClick={() => open(project.native!.session as WorkspaceId)}>
					Open the pinned coordinator →
				</button>
			) : main ? (
				<>
					<button className={styles.primary} type="button" onClick={() => open(main.row)}>
						Continue in Roam →
					</button>
					<p>
						{main.name} · {main.attention === "none" ? "idle" : main.attention}
					</p>
				</>
			) : selected ? (
				<p>Multiple main conversations. Unset the extra ones below before continuing.</p>
			) : (
				<>
					<p>Keep ongoing work in one native Roam thread. Start fresh or bring over reviewed CLI history.</p>
					{full ? (
						<Start
							workspace={workspace}
							folder={folder}
							project={project}
							onMade={async (row) => {
								const result = await mark(row, true);
								if (result.kind === "done") open(row);
							}}
						/>
					) : (
						<button type="button" className={styles.primary} onClick={manage}>
							Set up conversation
						</button>
					)}
				</>
			)}
			{full && (
				<section>
					<h2>Conversations</h2>
					<p>
						Use a separate conversation for an independent investigation. It shares the folder, not the chat
						history or an isolated worktree.
					</p>
					<a href={links.href({ kind: "workspace", workspace }, { kind: "view", view: ProjectView })}>
						New side conversation →
					</a>
					{list.rows.map((row) => {
						const isMain = chosen.rows.some((r) => r.row === row.row);
						return (
							<div className={styles.connect} key={row.row}>
								<div>
									<a
										href={links.href(
											{ kind: "workspace", workspace: row.row },
											{ kind: "app", app: CodingApp },
										)}
									>
										{row.name}
									</a>
									<small>
										{isMain ? "Main · " : ""}
										{row.attention === "none" ? "idle" : row.attention}
									</small>
								</div>
								{!project?.native && (isMain || !selected) && (
									<button type="button" disabled={action.pending} onClick={() => mark(row.row, !isMain)}>
										{isMain ? "Unset as main" : "Use as main"}
									</button>
								)}
							</div>
						);
					})}
					{list.moreAfter && (
						<button type="button" disabled={action.pending} onClick={() => action.run((ctx) => list.more(ctx))}>
							More conversations
						</button>
					)}
				</section>
			)}
			{!full && selected && (
				<button type="button" onClick={manage}>
					All conversations · {list.rows.length}
					{list.moreAfter ? "+" : ""}
				</button>
			)}
			{action.error && (
				<p role="alert">Could not update the main conversation. Check the list before retrying. {action.error}</p>
			)}
			{project?.coordinator && (
				<section>
					<h2>Original CLI session</h2>
					<p>
						{project.coordinator.blocked ?? "Available"} · Still runs Shepherd delivery. Its history is separate.
					</p>
					<button type="button" onClick={legacy}>
						Open CLI chat
					</button>
				</section>
			)}
		</>
	);
}

function Start({
	workspace,
	folder,
	project,
	onMade,
}: {
	workspace: WorkspaceId;
	folder: string;
	project?: Live;
	onMade: (id: WorkspaceId) => Promise<void>;
}) {
	const start = useHeld(StartConversation, { workspace }, NONE);
	const models = useSessionModels(workspace, "new");
	const nearest = useNearestDefaults(workspace);
	const [picked, setPicked] = useState<ModelChoice>();
	const [privateChoice, setPrivate] = useState<boolean>();
	const isPrivate = privateChoice ?? (nearest.kind !== "ready" || !nearest.defaults?.shared);
	const rows = models.kind === "ready" ? models.rows : undefined;
	const model = picked ?? (nearest.kind === "ready" ? nearest.defaults?.model : null) ?? firstOffered(rows);
	const action = useAction();
	const [text, setText] = useState<string>();
	const [notice, setNotice] = useState("");
	const [attempted, setAttempted] = useState(false);
	if (start.kind !== "ready") return <p>{start.kind === "failed" ? start.error : "Connecting…"}</p>;
	const preview = async () => {
		if (!project) return;
		const result = await action.run((ctx) => start.held.plain.preview({ session: project.session }, ctx));
		if (result.kind === "done") {
			setText(result.value);
			setNotice(result.value ? "" : "No completed turns available. You can paste a handoff instead.");
		} else setNotice("Preview unavailable. Reload the CLI extension when idle or paste a handoff instead.");
	};
	const create = async () => {
		if (attempted) return;
		setAttempted(true);
		const result = await action.run((ctx) =>
			start.held.plain.create({ folder, text: text ?? "", model, shared: !isPrivate }, ctx),
		);
		if (result.kind !== "done") {
			setNotice("Creation unconfirmed. Check the session list before trying again.");
			return;
		}
		if (!result.value.imported) {
			setNotice("The session was created, but the import was not confirmed. Inspect it below. Nothing was sent.");
			return;
		}
		await onMade(result.value.session);
	};
	return (
		<div>
			<ModelPicker models={rows} value={model} onChange={setPicked} addProvidersAt={workspace} />
			{models.kind === "ready" && !firstOffered(models.rows) && (
				<p>Connect a model provider in Roam before sending your first message. No CLI credentials are copied.</p>
			)}
			<PrivateChoice checked={isPrivate} onChange={setPrivate} />
			{!isPrivate && (
				<p>Anyone with access through the project can see the conversation, including imported history.</p>
			)}
			<p>No model call until you send a message. Nothing is removed from Pi.</p>
			{!project?.coordinator?.canPreview ? (
				<p>
					To preview CLI history, run /reload in the project’s idle Pi session with Shepherd on. Or paste a handoff
					below.
				</p>
			) : (
				project.coordinator.blocked && (
					<p>{project.coordinator.blocked}. Preview will be available when the CLI is idle.</p>
				)
			)}
			{text === undefined ? (
				<div className={styles.actions}>
					{project?.coordinator?.canPreview && (
						<button
							type="button"
							disabled={attempted || action.pending || !!project.coordinator?.blocked}
							onClick={preview}
						>
							Preview CLI import
						</button>
					)}
					<button type="button" disabled={attempted || action.pending} onClick={() => setText("")}>
						Paste handoff
					</button>
					<button type="button" disabled={attempted || action.pending} onClick={create}>
						Start empty
					</button>
				</div>
			) : (
				<>
					<h2>Review imported history</h2>
					<p>
						Only the text below will be saved. A CLI preview includes the latest compaction summary when
						available, completed exchanges and recent Shepherd PR outcomes. It omits file inventories, raw
						triggers and tool logs. Remove sensitive details before continuing. The next message sends this
						context to the model.
					</p>
					<textarea
						className={styles.importText}
						aria-label="History to import"
						value={text}
						disabled={attempted || action.pending}
						onChange={(e) => setText(e.target.value)}
					/>
					<p>
						<small>
							{text.length.toLocaleString()} / {HISTORY_LIMIT.toLocaleString()} characters
							{text.length > HISTORY_LIMIT ? " · Shorten the handoff before importing." : ""}
						</small>
					</p>
					<div className={styles.actions}>
						<button
							type="button"
							disabled={attempted || action.pending}
							onClick={() => {
								setText(undefined);
								setNotice("");
							}}
						>
							Cancel
						</button>
						<button
							className={styles.primary}
							type="button"
							disabled={attempted || action.pending || !text.trim() || text.length > HISTORY_LIMIT}
							onClick={create}
						>
							{isPrivate ? "Import into new private session" : "Import with project access"}
						</button>
					</div>
				</>
			)}
			{(notice || action.error) && (
				<p role="alert">
					{notice} {action.error}
				</p>
			)}
		</div>
	);
}
