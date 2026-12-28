import { method, obj, Server, str } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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
