import {
	bool,
	int,
	marked,
	method,
	obj,
	opt,
	PersonId,
	Server,
	Session,
	SessionId,
	str,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ModelChoiceOrNull, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { HISTORY_LIMIT } from "./model.ts";
import { deskPlugin } from "./plugin.ts";

export const projectView = deskPlugin.view("project");
export const codingProjects = deskPlugin.selection("projects", {
	kinds: [Project],
	depth: "everything",
	sort: [{ by: "madeAt", dir: "asc" }],
});
export const sessions = deskPlugin.selection("sessions", {
	kinds: [SessionWorkspace],
	depth: "here",
	sort: [{ by: "touchedAt", dir: "desc" }],
});

export const primary = deskPlugin.mark("primary", bool(), false);
export const allMainThreads = deskPlugin.selection("all-main-threads", {
	kinds: [SessionWorkspace],
	depth: "everything",
	where: marked(primary, true),
	sort: [{ by: "madeAt", dir: "asc" }],
});
export const primarySessions = deskPlugin.selection("primary-sessions", {
	kinds: [SessionWorkspace],
	depth: "here",
	where: marked(primary, true),
	sort: [{ by: "madeAt", dir: "asc" }],
});
export const historyEntry = deskPlugin.entry<string>("cli-history");
export { HISTORY_LIMIT };
const history = str({ max: HISTORY_LIMIT });
export const StartConversation = deskPlugin.remote("start-conversation", {
	version: 1,
	params: { workspace: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		preview: method(obj({ session: str({ max: 36 }) }), history),
		create: method(
			obj({ text: history, folder: str({ max: 4096 }), model: ModelChoiceOrNull, shared: opt(bool()) }),
			obj({ session: SessionId, imported: bool() }),
		),
	},
});
export const SeedConversation = deskPlugin.remote("seed-conversation", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: { seed: method(obj({ text: history })) },
});

export const DreamHistory = deskPlugin.remote("dream-history", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: { read: method(obj({ main: str(), owner: PersonId, after: int({ min: 0 }) }), str()) },
});

// Read and place only the named assignment, without exposing the PR transcript.
export const DeliveryTurn = deskPlugin.remote("delivery-turn", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: {
		check: method(
			obj({ main: str(), ticket: str({ max: 80 }), folder: str(), step: str(), prompt: opt(str({ max: 1000000 })) }),
			str(),
		),
	},
});

export const DeliveryTool = deskPlugin.remote("delivery-tool", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		write: method(obj({ coordinator: str({ max: 36 }), conversation: str() })),
		report: method(obj({ conversation: str(), ticket: str({ max: 80 }), result: str({ max: 180000 }) })),
	},
});

export const CoordinatorTool = deskPlugin.remote("coordinator-tool", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { invoke: method(obj({ conversation: str(), args: str({ max: 240000 }) }), str()) },
});

export const app = deskPlugin.app("desk");
export const messages = deskPlugin.messages({ en: { title: "Shepherd" } });
export const Pulse = deskPlugin.remote("pulse", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { input: method() },
});
export const Desk = deskPlugin.remote("workspace", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { board: str() },
	methods: {
		act: method(
			obj({
				session: str({ max: 36 }),
				id: str({ max: 512 }),
				token: str({ max: 64 }),
				action: str({ max: 16 }),
				message: str({ max: 8000 }),
			}),
			str(),
		),
		library: method(obj({}), str()),
		read: method(obj({ path: str({ max: 1024 }) }), str()),
	},
});
