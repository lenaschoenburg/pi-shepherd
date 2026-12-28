import { Markdown } from "@earendil-works/elanor-markdown/react";
import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import styles from "./desk.module.css";
import type { Board, Card, Choice, DeskRequest } from "./model.ts";
import type { Connection } from "./web.tsx";

type Session = Board["projects"][number];
export type Controls = {
	pending: boolean;
	submit: (project: Session, request: DeskRequest, label: string) => Promise<boolean>;
	discuss: (project: Session, card: Card) => void;
};

export function useControls(held: Connection, discuss: Controls["discuss"]) {
	const action = useAction(held);
	const [notice, setNotice] = useState("");
	const submit: Controls["submit"] = async (project, request, label) => {
		const result = await action.run((ctx) => held.plain.act({ session: project.session, ...request }, ctx));
		if (result.kind === "busy") return false;
		if (result.kind === "done" && result.value === "ok") {
			setNotice(`${project.name} · ${label}`);
			return true;
		}
		setNotice(
			result.kind === "done" && result.value === "changed"
				? "The session or decision changed. Review the current state before trying again."
				: "Delivery unconfirmed. Check the project in Pi before trying again.",
		);
		return false;
	};
	return {
		controls: { pending: action.pending, submit, discuss },
		status: notice && (
			<div className={styles.notice}>
				<output>{notice}</output>
				<button type="button" onClick={() => setNotice("")}>
					Dismiss
				</button>
			</div>
		),
	};
}

export function Decisions({ controls, project, card }: { controls: Controls; project: Session; card: Card }) {
	const [choice, setChoice] = useState<Choice>();
	const [message, setMessage] = useState("");
	const [sent, setSent] = useState(false);
	const gate = card.gate;
	if (!gate) return null;
	const privateInput = choice && ["answer", "revise", "retry"].includes(choice.action);
	const submit = async () => {
		if (!choice || sent) return;
		const ok = await controls.submit(
			project,
			{ action: choice.action, id: gate.flowId, token: gate.token, message: privateInput ? message : "" },
			`${card.tag} · ${choice.label} sent to the runner. Check the next update for the outcome.`,
		);
		setSent(ok);
		setChoice(undefined);
		if (ok) setMessage("");
	};
	if (sent) return <p>Decision sent. Waiting for the flow to update…</p>;
	return (
		<div className={styles.decisions}>
			<div className={styles.actions}>
				{gate.choices.map((c) => (
					<button
						type="button"
						key={c.action}
						disabled={controls.pending}
						aria-pressed={choice?.action === c.action}
						onClick={() => setChoice(c)}
					>
						{c.label}…
					</button>
				))}
			</div>
			{choice &&
				(privateInput ? (
					<div>
						<p>{choice.preview}</p>
						<textarea
							aria-label="Private guidance"
							placeholder={choice.action === "retry" ? "Optional guidance" : "Private message to the agent"}
							maxLength={8000}
							value={message}
							disabled={controls.pending}
							onChange={(e) => setMessage(e.target.value)}
						/>
						<div className={styles.actions}>
							<button type="button" disabled={controls.pending} onClick={() => setChoice(undefined)}>
								Cancel
							</button>
							<button
								type="button"
								className={styles.primary}
								disabled={controls.pending || (!message.trim() && choice.action !== "retry")}
								onClick={submit}
							>
								{choice.label}
							</button>
						</div>
					</div>
				) : (
					<Confirm
						choice={choice}
						pending={controls.pending}
						cancel={() => setChoice(undefined)}
						submit={submit}
					/>
				))}
		</div>
	);
}

function Confirm({
	choice,
	pending,
	cancel,
	submit,
}: {
	choice: Choice;
	pending: boolean;
	cancel: () => void;
	submit: () => void;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const dialog = ref.current;
		dialog?.showModal();
		return () => dialog?.close();
	}, []);
	return (
		<dialog
			className={styles.confirm}
			aria-label={choice.label}
			ref={ref}
			onCancel={(event) => {
				event.preventDefault();
				if (!pending) cancel();
			}}
		>
			<h2>{choice.label}</h2>
			<pre dir="ltr">{choice.preview}</pre>
			<div className={styles.actions}>
				<button type="button" disabled={pending} onClick={cancel}>
					Cancel
				</button>
				<button type="button" className={styles.primary} disabled={pending} onClick={submit}>
					{choice.label}
				</button>
			</div>
		</dialog>
	);
}

export function Projects({
	board,
	session,
	open,
	controls,
	drafts,
	edit,
}: {
	board: Board;
	session?: string;
	open: (session?: string) => void;
	controls: Controls;
	drafts: Record<string, string>;
	edit: (session: string, message: string) => void;
}) {
	const project = board.projects.find((p) => p.session === session);
	if (!project)
		return (
			<>
				{session && <p>This session is no longer connected. Choose a current project.</p>}
				<p>Send work to a running Pi session. The agent keeps its existing context, tools and worktrees.</p>
				<div className={styles.tiles}>
					{board.projects.map((p) => (
						<button key={p.session} type="button" onClick={() => open(p.session)}>
							<strong>{p.name}</strong>
							<small>
								{p.coordinator?.blocked ?? (p.coordinator ? "Available" : "Reload Pi to connect")} ·{" "}
								{p.cards.filter((c) => !c.tier).length} pending decisions
							</small>
							{drafts[p.session] && <small>Unsent draft</small>}
						</button>
					))}
				</div>
				{!board.projects.length && <p>No armed projects connected.</p>}
			</>
		);
	return (
		<section>
			<button type="button" onClick={() => open()}>
				← All projects
			</button>
			<h2>{project.name}</h2>
			{project.coordinator ? (
				<Conversation
					key={project.session}
					project={project}
					controls={controls}
					draft={drafts[project.session] ?? ""}
					edit={(v) => edit(project.session, v)}
				/>
			) : (
				<p>Reload the Pi session when idle to enable messages.</p>
			)}
		</section>
	);
}

function safeLink(url: string, kind: string) {
	return kind === "link" && url.startsWith("https://") ? url : null;
}
function Conversation({
	project,
	controls,
	draft,
	edit,
}: {
	project: Session;
	controls: Controls;
	draft: string;
	edit: (value: string) => void;
}) {
	const chat = project.coordinator!;
	const [sent, setSent] = useState("");
	const disabled = controls.pending || sent === chat.token || !!chat.blocked;
	const send = async () => {
		if (disabled || !draft.trim()) return;
		if (
			await controls.submit(
				project,
				{ action: "send", id: "", token: chat.token, message: draft },
				"Message sent to Pi.",
			)
		) {
			setSent(chat.token);
			edit("");
		}
	};
	return (
		<>
			<textarea
				aria-label={`Message ${project.name}`}
				placeholder="Ask a question or give the project agent a task…"
				disabled={controls.pending}
				value={draft}
				maxLength={8000}
				onChange={(e) => edit(e.target.value)}
			/>
			<div className={styles.actions}>
				<button type="button" className={styles.primary} disabled={disabled || !draft.trim()} onClick={send}>
					Send to Pi
				</button>
				<small>
					{chat.blocked
						? `${chat.blocked} · nothing will be queued`
						: sent === chat.token
							? "Waiting for Pi…"
							: "This agent can run tools and change files. Use the inbox to confirm public decisions."}
				</small>
			</div>
			<h2>
				Recent requests <small>From Roam only · newest first</small>
			</h2>
			{!chat.recent.length && <p>No requests yet in the current context.</p>}
			{chat.recent.map((turn, i) => (
				<article className={styles.exchange} key={turn.at}>
					<small>{new Date(turn.at).toLocaleString()}</small>
					<p className={styles.detail}>{turn.question}</p>
					{turn.answer ? (
						<Markdown text={turn.answer} urlTransform={safeLink} />
					) : (
						<p>{i === 0 && chat.blocked ? "Waiting for an answer…" : "No final answer recorded. Check Pi."}</p>
					)}
				</article>
			))}
		</>
	);
}
