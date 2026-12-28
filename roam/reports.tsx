import { Markdown } from "@earendil-works/elanor-markdown/react";
import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import styles from "./desk.module.css";
import type { Report } from "./model.ts";
import type { Connection } from "./web.tsx";

export function Reports({
	held,
	path,
	go,
	folder,
	discuss,
}: {
	held: Connection;
	path: string;
	go: (path: string) => void;
	folder?: string;
	discuss?: (path: string) => void;
}) {
	const [reports, setReports] = useState<Report[]>();
	const [compare, setCompare] = useState("");
	const { overlap, error } = useAction(held);
	const library = held.plain.library;
	useEffect(() => {
		let current = true;
		void overlap((ctx) => library({}, ctx)).then((r) => {
			if (current && r.kind === "done")
				setReports((JSON.parse(r.value) as Report[]).filter((r) => !folder || r.folder === folder));
		});
		return () => {
			current = false;
		};
	}, [overlap, library, folder]);
	if (!reports) return <p>{error ?? "Reading the Projects repository…"}</p>;
	const selected = reports.find((r) => r.path === path);
	if (selected) {
		const other = reports.find((r) => r.path === compare && r !== selected);
		return (
			<>
				<div className={styles.filters}>
					<button type="button" onClick={() => go("")}>
						← Library
					</button>
					{discuss && (
						<button type="button" onClick={() => discuss(path)}>
							Discuss with agent
						</button>
					)}
					<select
						aria-label="Compare reports"
						value={other?.path ?? ""}
						onChange={(e) => setCompare(e.target.value)}
					>
						<option value="">Compare with…</option>
						{reports
							.filter((r) => r !== selected)
							.map((r) => (
								<option key={r.path} value={r.path}>
									{r.title}
								</option>
							))}
					</select>
				</div>
				<div className={other ? styles.compare : undefined}>
					<Reader key={path} held={held} report={selected} />
					{other && <Reader key={other.path} held={held} report={other} />}
				</div>
			</>
		);
	}
	if (!reports.length) return <p>No committed project documents in ~/Projects for this folder.</p>;
	const group = (r: Report) =>
		!folder ? r.path.split("/")[0] : r.path.split("/").length === 2 ? "Plans and notes" : "Experiment reports";
	const projects = [...new Set(reports.map(group))];
	return (
		<>
			{path && <p>Document not found.</p>}
			{!folder && <p>Committed reports and project notes from ~/Projects.</p>}
			{projects.map((project) => (
				<section key={project}>
					<h2>{project}</h2>
					<div className={styles.tiles}>
						{reports
							.filter((r) => group(r) === project)
							.map((r) => (
								<button key={r.path} type="button" onClick={() => go(r.path)}>
									<strong>{r.title}</strong>
									<small>
										{r.figures.length
											? `${r.figures.length} figure${r.figures.length > 1 ? "s" : ""}`
											: r.path.slice(r.path.indexOf("/") + 1)}
									</small>
								</button>
							))}
					</div>
				</section>
			))}
		</>
	);
}

function Reader({ held, report }: { held: Connection; report: Report }) {
	const [figures, setFigures] = useState(false);
	return (
		<article>
			<p>
				<small>{report.path}</small>
			</p>
			{!!report.figures.length && (
				<button type="button" aria-pressed={figures} onClick={() => setFigures(!figures)}>
					{figures ? "Show report" : `Show figures · ${report.figures.length}`}
				</button>
			)}
			{figures ? (
				<div className={styles.figures}>
					{report.figures.map((f) => (
						<Document key={f} held={held} path={f} />
					))}
				</div>
			) : (
				<Document held={held} path={report.path} />
			)}
		</article>
	);
}

export function safeUrl(url: string, kind: string) {
	return kind === "link" && url.startsWith("https://") ? url : null;
}
function Document({ held, path }: { held: Connection; path: string }) {
	const [value, setValue] = useState<string>();
	const dialog = useRef<HTMLDialogElement>(null);
	const { overlap, error } = useAction(held);
	const read = held.plain.read;
	useEffect(() => {
		let current = true;
		void overlap((ctx) => read({ path }, ctx)).then((r) => {
			if (current && r.kind === "done") setValue(r.value);
		});
		return () => {
			current = false;
		};
	}, [overlap, read, path]);
	if (value === undefined) return <p>{error ?? "Loading…"}</p>;
	if (path.endsWith(".png"))
		return (
			<figure>
				<figcaption>{path.split("/").at(-1)}</figcaption>
				<button type="button" aria-label={`Enlarge ${path}`} onClick={() => dialog.current?.showModal()}>
					<img alt={path} src={`data:image/png;base64,${value}`} />
				</button>
				<dialog ref={dialog} aria-label={path}>
					<button type="button" onClick={() => dialog.current?.close()}>
						Close
					</button>
					<img alt={path} src={`data:image/png;base64,${value}`} />
				</dialog>
			</figure>
		);
	return <Markdown text={value.replace(/^!\[[^\]]*\]\([^\n]*\)\s*$/gm, "")} urlTransform={safeUrl} />;
}
