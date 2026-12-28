/** Host one Shepherd extension, without a terminal, CLI conversation, or second model loop. */
import { checkDeliveryCheckout } from "./flow/github.ts";
import { loadProjectFlowConfig } from "./flow/config.ts";
import type { FlowController } from "./flow/controller.ts";
import type { DeliverySession } from "./flow/types.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import type { Fleet } from "../roam/model.ts";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { pins } from "../roam/route.ts";
import type { IndexedMessage } from "./dream.ts";
import shepherd from "./index.ts";
import { PreNapCompactPeer } from "./sentinel/pre-nap-compact.ts";
import { getStoreDir, loadStore, resolveProjectRoot } from "./store.ts";

const dir = join(getStoreDir(), "desk");
const stat = lstatSync(dir);
const instance = process.argv[2] ?? "";
const pin = pins(dir).routes.get(instance);
if (instance && pin) process.chdir(pin.folder);
if (
	!stat.isDirectory() ||
	stat.uid !== process.getuid?.() ||
	stat.mode & 0o077 ||
	!pin ||
	pin.folder !== process.cwd() ||
	resolveProjectRoot(process.cwd()).root !== pin.folder
) {
	throw new Error("Expected a private Shepherd desk and a pin for this project");
}
const peer = new PreNapCompactPeer({ baseDir: getStoreDir(), onCompactRequest: async () => ({ status: "busy" }) });
if (peer.listLiveSessions().some((s) => s.armed && s.projectRoot === pin.folder))
	throw new Error("Disarm the existing project runner first");
const name = join(dir, pin.session);
const paused = `${name}.paused`;
const outbox = `${name}.pending`;
const socket = `${name}.runner`;
type Wake = { requestId: string; text: string; itemId?: number };
const pending: Wake[] = existsSync(outbox) ? JSON.parse(readFileSync(outbox, "utf8")) : [];
function save() {
	writeFileSync(`${outbox}.tmp`, JSON.stringify(pending), { mode: 0o600 });
	renameSync(`${outbox}.tmp`, outbox);
}
// Fetch the incremental text projection only during a harvest. No local transcript mirror.
let history: { id: string; after: number; resolve: (messages: IndexedMessage[]) => void } | undefined;
function messages(after: number): Promise<IndexedMessage[]> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			history = undefined;
			reject(new Error("Roam history unavailable"));
		}, 60_000);
		history = {
			id: randomUUID(),
			after,
			resolve: (rows) => {
				clearTimeout(timeout);
				history = undefined;
				resolve(rows);
			},
		};
	});
}
const release = basename(dirname(import.meta.dirname));
const activity: { fleet?: Fleet; failed?: boolean; unconfirmed?: boolean; release?: string } = {
	release: /^[0-9a-f]{7,40}$/.test(release) ? release : undefined,
};
let offered: string | undefined;
let working = true;
let stopped = false;
let seen = 0;
let executing = false;
let controller: FlowController | undefined;
let delivery: DeliverySession | undefined;
async function checkout(worktree: string, branch: string, repo: string) {
	const folder = realpathSync(resolve(pin!.folder, worktree));
	if (folder === pin!.folder) throw new Error("Use a separate worktree");
	await checkDeliveryCheckout(folder, branch, repo);
	return folder;
}
const connected = () => seen > 0 && Date.now() - seen < 20_000;
const loader = new DefaultResourceLoader({
	cwd: pin.folder,
	agentDir: getAgentDir(),
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
	extensionFactories: [
		(pi) =>
			shepherd(
				{
					...pi,
					sendMessage(message) {
						if (typeof message.content !== "string") throw new Error("Expected a text wake");
						const { itemId, flowId, eventId, filePath } = message.details as {
							itemId?: number;
							flowId?: string;
							eventId?: string;
							filePath?: string;
						};
						const key = JSON.stringify([pin.session, message.customType, itemId, flowId, eventId, filePath]);
						const requestId = `shepherd:${createHash("sha256").update(key).digest("hex")}`;
						if (!pending.some((w) => w.requestId === requestId)) {
							pending.push({ requestId, text: message.content, itemId });
							save();
						}
					},
				},
				{
					session: pin.session,
					connect: (flows) => { controller = flows; },
					delivery: () => delivery,
					name: instance || undefined,
					activity,
					messages,
					connected,
					busy: () => working || executing || !!pending.length || !connected(),
					paused: () => existsSync(paused),
					setPaused: (value) =>
						value ? writeFileSync(paused, "", { mode: 0o600 }) : rmSync(paused, { force: true }),
				},
			),
	],
});
await loader.reload();
const { session } = await createAgentSession({
	resourceLoader: loader,
	sessionManager: SessionManager.inMemory(),
	noTools: "builtin",
});
const runner = session.extensionRunner;
const tool = runner.getAllRegisteredTools().find((t) => t.definition.name === "shepherd")?.definition;
if (!tool) throw new Error("Shepherd was not loaded");
writeFileSync(`${name}.schema`, JSON.stringify(tool.parameters), { mode: 0o600 });
// Pi reports extension startup failures to a listener rather than rejecting bindExtensions.
let startupError: Error | undefined;
await session.bindExtensions({
	onError: (error) => {
		if (error.event === "session_start") startupError = new Error(error.error);
		else console.error(error.error);
	},
});
if (startupError) throw startupError;

async function reportActivity(busy: boolean, aborted = false) {
	if (busy === working && !aborted) return;
	working = busy;
	await runner.emit(busy && !aborted ? { type: "agent_start" } : { type: "agent_settled", aborted });
}

// Only the local Roam server calls this socket. Dashboard requests have their own narrow /act protocol.
const server = createServer(async (req, res) => {
	try {
		if (req.method !== "POST") throw new Error();
		let data = "";
		req.setEncoding("utf8");
		for await (const chunk of req) {
			data += chunk;
			if (data.length > (req.url === "/history" ? 2_000_000 : 256_000)) throw new Error();
		}
		const input = JSON.parse(data);
		if (
			JSON.stringify(input.pin) !== JSON.stringify(pin) ||
			JSON.stringify(pins(dir).routes.get(instance)) !== JSON.stringify(pin)
		)
			throw new Error();
		if (req.url === "/delivery" && controller) {
			if (input.op === "owners") return res.end(JSON.stringify(controller.deliveryOwners()));
			if (input.op === "list") return res.end(JSON.stringify(controller.nativeJobs(pin.session)));
			const result = await controller.nativeRequest(pin.session, input);
			return res.end(JSON.stringify(result));
		}
		if (req.url === "/prepare" && input.args?.action === "start" && Check(tool.parameters, input.args)) {
			const { worktree, branch, startPhase = "implement", prNumber, task } = input.args;
			if (executing || !worktree || !branch || (startPhase === "implement" && !task) ||
				!(prNumber ? ["bot_review_loop", "human_review_loop"] : ["implement", "simplify", "review"]).includes(startPhase)) throw new Error();
			const repo = input.args.repo?.trim() || loadProjectFlowConfig(pin.folder).repo;
			if (!repo || (prNumber !== undefined && (!Number.isSafeInteger(prNumber) || prNumber < 1))) throw new Error();
			return res.end(JSON.stringify({ folder: await checkout(worktree, branch, repo), repo }));
		}
		if (req.url === "/history" && history && input.id === history.id && Array.isArray(input.rows)) {
			history.resolve(input.rows);
			return res.end("ok");
		}
		if (req.url === "/tick" && typeof input.busy === "boolean") {
			seen = Date.now();
			activity.failed = input.failed === true;
			activity.fleet = input.fleet;
			const accepted = !!input.ack && pending[0]?.requestId === input.ack;
			if (accepted) {
				pending.shift();
				save();
				console.info("Roam accepted wake", input.ack);
			}
			// A second heartbeat without the matching ack means the previous send was
			// not confirmed. Retry the same request ID; do not report a completed turn.
			activity.unconfirmed = !!offered && pending[0]?.requestId === offered;
			const busy = input.busy || accepted || executing;
			const aborted = input.stopped === true && !stopped;
			stopped = input.stopped === true;
			await reportActivity(busy, aborted);
			if (history) return res.end(JSON.stringify({ history }));
			const next = pending[0];
			if (next?.itemId && !loadStore(pin.folder).items.some((i) => i.id === next.itemId && i.status === "open")) {
				pending.shift();
				activity.unconfirmed = false;
				save();
				return res.end("null");
			}
			if (busy || stopped || executing || existsSync(paused)) return res.end("null");
			offered = next?.requestId;
			return res.end(JSON.stringify(next ?? null));
		}
		if (req.url !== "/tool" || executing || !Check(tool.parameters, input.args)) throw new Error();
		executing = true;
		try {
			// Tools can run entirely between heartbeats. Pair this start with the next idle tick.
			await reportActivity(true);
			if (input.args.action === "reply" && (input.args.decision === "approve" || input.args.decision === "reply")) {
				throw new Error("Confirm public actions in the Shepherd panel");
			}
			if (input.args.action === "start") {
				const target = input.delivery;
				if (!target || !/^[0-9a-f-]{36}$/.test(target.session) || target.session === pin.session ||
					target.main !== "1" || target.workspace !== pin.workspace || target.coordinator !== pin.session ||
					await checkout(input.args.worktree, input.args.branch, input.args.repo) !== input.args.worktree) throw new Error("Invalid native delivery");
				delivery = target;
			}
			const id = randomUUID();
			const result = await tool.execute(
				id,
				input.args,
				undefined,
				undefined,
				runner.createToolContext(id, undefined),
			);
			console.info("Coordinator tool:", input.args.action);
			res.end(JSON.stringify({ output: result.content }));
		} catch (err) {
			res.end(JSON.stringify({ isError: true, output: [{ type: "text", text: String(err) }] }));
		} finally {
			delivery = undefined;
			executing = false;
		}
	} catch {
		res.writeHead(409).end();
	}
});
rmSync(socket, { force: true });
server.listen(socket, () => console.info("Shepherd runner ready"));
process.once("SIGTERM", async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await runner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
	process.exit(0);
});
