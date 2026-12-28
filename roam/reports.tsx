import { Markdown } from "@earendil-works/elanor-markdown/react";
import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import styles from "./desk.module.css";
import type { Report } from "./model.ts";
import type { Connection } from "./web.tsx";

export function Reports({ held, path, go }: { held: Connection; path: string; go: (path: string) => void }) {
	const [reports, setReports] = useState<Report[]>();
	const { overlap, error } = useAction(held);
	const library = held.plain.library;
	useEffect(() => {
		let current = true;
		void overlap((ctx) => library({}, ctx)).then((r) => {
			if (current && r.kind === "done") setReports(JSON.parse(r.value));
		});
		return () => {
			current = false;
		};
	}, [overlap, library]);
	if (!reports) return <p>{error ?? "Reading the Projects repository…"}</p>;
	const selected = reports.find((r) => r.path === path);
	if (selected)
		return (
			<article key={selected.path}>
				<button type="button" onClick={() => go("")}>
					← All reports
				</button>
				<p>
					<small>{path}</small>
				</p>
				<Document held={held} path={path} />
				{!!selected.figures.length && (
					<section>
						<h2>Figures</h2>
						<div className={styles.figures}>
							{selected.figures.map((f) => (
								<Document key={f} held={held} path={f} />
							))}
						</div>
					</section>
				)}
			</article>
		);
	const projects = [...new Set(reports.map((r) => r.path.split("/")[0]))];
	return (
		<>
			<p>{path ? "Report not found. " : ""}Committed reports and project notes from ~/Projects.</p>
			{projects.map((project) => (
				<section key={project}>
					<h2>{project}</h2>
					<div className={styles.tiles}>
						{reports
							.filter((r) => r.path.startsWith(`${project}/`))
							.map((r) => (
								<button key={r.path} type="button" onClick={() => go(r.path)}>
									<strong>{r.title}</strong>
									<small>
										{r.figures.length
											? `${r.figures.length} figure${r.figures.length > 1 ? "s" : ""}`
											: r.path.split("/").at(-1)}
									</small>
								</button>
							))}
					</div>
				</section>
			))}
		</>
	);
}

function safeUrl(url: string, kind: string) {
	return kind === "link" && url.startsWith("https://") ? url : null;
}
function Document({ held, path }: { held: Connection; path: string }) {
	const [value, setValue] = useState<string>();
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
				<img alt={path} src={`data:image/png;base64,${value}`} />
			</figure>
		);
	return <Markdown text={value.replace(/^!\[[^\]]*\]\([^\n]*\)\s*$/gm, "")} urlTransform={safeUrl} />;
}
