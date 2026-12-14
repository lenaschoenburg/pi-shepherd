import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context as PiContext,
	Model,
	Models,
	Provider,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";

/**
 * Minimal subset of Pi 1.10's `ctx.modelRegistry` required to back `pi-durable`.
 * Bridging directly to Pi's live `ModelRegistry` automatically inherits OAuth
 * token refresh (GitHub Copilot, OpenRouter), custom `models.json` entries
 * (like `gpt-6.3-astra`), and any registered providers without duplicating auth.
 */
export interface PiModelRegistryLike {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): readonly Model<Api>[];
	getAvailable(): readonly Model<Api>[];
	getProvider(id: string): Provider | undefined;
	getProviderAuth?(id: string): Promise<unknown>;
	getModelsOfType?(type: string, provider?: string): readonly unknown[];
	getModelOfType?(type: string, provider: string, id: string): unknown;
	getAvailableOfType?(type: string, provider?: string): readonly unknown[];
	refresh?(): void | Promise<void>;
	stream(model: Model<Api>, context: PiContext, options?: Record<string, unknown>): AssistantMessageEventStream;
	streamSimple(model: Model<Api>, context: PiContext, options?: SimpleStreamOptions): AssistantMessageEventStream;
	complete(model: Model<Api>, context: PiContext, options?: Record<string, unknown>): Promise<AssistantMessage>;
	classify?(model: unknown, context: unknown, options?: Record<string, unknown>): Promise<unknown>;
	generateImages?(model: unknown, context: unknown, options?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Adapt Pi's live `ctx.modelRegistry` to the complete `@earendil-works/pi-ai`
 * `Models` interface consumed by `@earendil-works/pi-durable` (including all
 * methods bound by `withClientIdentity()`).
 */
export function bridgePiModelRegistry(getRegistry: () => PiModelRegistryLike): Models {
	const bridge = {
		getProviders(): readonly Provider[] {
			const mr = getRegistry();
			const seen = new Map<string, Provider>();
			for (const model of mr.getAll()) {
				if (!seen.has(model.provider)) {
					const provider = mr.getProvider(model.provider);
					if (provider) seen.set(model.provider, provider);
				}
			}
			return [...seen.values()];
		},
		getProvider(id: string): Provider | undefined {
			return getRegistry().getProvider(id);
		},
		getModels(provider?: string): readonly Model<Api>[] {
			const all = getRegistry().getAll();
			return provider ? all.filter((m) => m.provider === provider) : all;
		},
		getModel(provider: string, modelId: string): Model<Api> | undefined {
			return getRegistry().find(provider, modelId);
		},
		getModelsOfType(type: string, provider?: string): readonly unknown[] {
			const mr = getRegistry();
			return mr.getModelsOfType ? mr.getModelsOfType(type, provider) : type === "chat" ? bridge.getModels(provider) : [];
		},
		getModelOfType(type: string, provider: string, id: string): unknown {
			const mr = getRegistry();
			return mr.getModelOfType ? mr.getModelOfType(type, provider, id) : type === "chat" ? mr.find(provider, id) : undefined;
		},
		getAllModels(provider?: string): readonly Model<Api>[] {
			return bridge.getModels(provider);
		},
		async refresh(): Promise<{ aborted: boolean; errors: ReadonlyMap<string, Error> }> {
			const mr = getRegistry();
			if (mr.refresh) await mr.refresh();
			return { aborted: false, errors: new Map() };
		},
		async checkAuth(providerId: string): Promise<{ configured: boolean }> {
			const mr = getRegistry();
			const auth = mr.getProviderAuth ? await mr.getProviderAuth(providerId) : undefined;
			return { configured: Boolean(auth) };
		},
		async getAvailable(provider?: string): Promise<readonly Model<Api>[]> {
			const avail = getRegistry().getAvailable();
			return provider ? avail.filter((m) => m.provider === provider) : avail;
		},
		async getAvailableOfType(type: string, provider?: string): Promise<readonly unknown[]> {
			const mr = getRegistry();
			return mr.getAvailableOfType ? mr.getAvailableOfType(type, provider) : type === "chat" ? bridge.getAvailable(provider) : [];
		},
		async getAllAvailable(provider?: string): Promise<readonly Model<Api>[]> {
			return bridge.getAvailable(provider);
		},
		async getAuth(providerId: string): Promise<unknown> {
			const mr = getRegistry();
			return mr.getProviderAuth ? mr.getProviderAuth(providerId) : undefined;
		},
		async login(): Promise<never> {
			throw new Error("Interactive login is managed by the host Pi session (/login)");
		},
		async logout(): Promise<void> {
			throw new Error("Logout is managed by the host Pi session (/logout)");
		},
		stream<T extends Api>(
			model: Model<T>,
			context: PiContext,
			options?: Record<string, unknown>,
		): AssistantMessageEventStream {
			return getRegistry().stream(model as Model<Api>, context, options);
		},
		streamSimple(
			model: Model<Api>,
			context: PiContext,
			options?: SimpleStreamOptions,
		): AssistantMessageEventStream {
			return getRegistry().streamSimple(model, context, options);
		},
		complete<T extends Api>(
			model: Model<T>,
			context: PiContext,
			options?: Record<string, unknown>,
		): Promise<AssistantMessage> {
			return getRegistry().complete(model as Model<Api>, context, options);
		},
		async completeSimple(
			model: Model<Api>,
			context: PiContext,
			options?: SimpleStreamOptions,
		): Promise<AssistantMessage> {
			const stream = getRegistry().streamSimple(model, context, options);
			return stream.result();
		},
		streamDeferred(model: Model<Api>, handle: unknown, options?: Record<string, unknown>) {
			const provider = getRegistry().getProvider(model.provider);
			if (!provider?.fetchDeferred) {
				throw new Error(`Provider ${model.provider} does not support deferred streaming`);
			}
			return provider.fetchDeferred(model, handle as never, options as never);
		},
		async fetchDeferred(model: Model<Api>, handle: unknown, options?: Record<string, unknown>) {
			const stream = bridge.streamDeferred(model, handle, options);
			return stream.result();
		},
		async cancelDeferred(model: Model<Api>, handle: unknown, options?: Record<string, unknown>) {
			const provider = getRegistry().getProvider(model.provider);
			if (provider?.cancelDeferred) {
				await provider.cancelDeferred(model, handle as never, options as never);
			}
		},
		async generateImages(model: unknown, context: unknown, options?: Record<string, unknown>) {
			const mr = getRegistry();
			if (!mr.generateImages) throw new Error("Host modelRegistry does not support generateImages");
			return mr.generateImages(model, context, options);
		},
		async classify(model: unknown, context: unknown, options?: Record<string, unknown>) {
			const mr = getRegistry();
			if (!mr.classify) throw new Error("Host modelRegistry does not support classify");
			return mr.classify(model, context, options);
		},
	};
	return bridge as unknown as Models;
}
