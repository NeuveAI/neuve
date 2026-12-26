import { isJsonValue, type Context, type JsonRepresentation } from "@earendil-works/chord";
import { getSupportedThinkingLevels, type Api, type AssistantMessage, type Message, type Model, type Models } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens, estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { createInitialSystemMessage, toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { AgentDoc, CompactionTask, configure, defineDoc, defineExtension, GenerationTask, hook,
	type ConversationId, type Harness, type HarnessOptions, type InputSubmissionDraft, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import { chooseRoute, emptyRouting, isEndpoint, policyModels, routeCandidate, routingActive,
	type RouteCandidate, type RouteDecision, type RoutingConfig, type RoutingInput, type RoutingTask } from "@neuve/runtime/routing";

import type { AccountStatus } from "@neuve/runtime/status";
import { accountForProvider } from "@neuve/runtime/account";
import { selectableEfforts } from "./effort";
import { accountForModel, agentModels, available, choose, routingRef, sameModel, usable } from "./models";
import { aceTool, ChatModesDoc, planTools } from "./plan-mode";
import { deferredPluginTool } from "./plugin-search";
import { ChannelRefusal, type AgentRole, type ChatMode, type Effort, type ModelOption, type ModelRef, type PendingModel } from "./protocol";
import { type Attached, checkContext } from "./room";

export type StoredDecision = JsonRepresentation<RouteDecision>;
const storable = (decision: RouteDecision): decision is StoredDecision => isJsonValue(decision);

type ModelState = {
	pending?: PendingModel;
	decision?: StoredDecision;
	/** A parent supplies a preference for a new agent, never a continuation. */
	inherited?: boolean;
	/** The owner asked for Automatic before supplying the task. */
	automatic?: boolean;
};

export const PendingModelDoc = defineDoc<ModelState>({
	kind: "neuve.pending-model", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({}), checkpointWhen: () => true,
});

export const OwnerInputDoc = defineDoc<{ input?: { requestId: string; text: string; localOwner?: true } }>({
	kind: "neuve.model-owner-input", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({}),
});

export type ModelSelection = Attached & PendingModel & { automatic?: boolean; task?: RoutingTask | undefined; initial?: boolean };
export type SelectedModel = { model: ModelRef; effort: Effort; pending?: PendingModel };

function hasImages(messages: readonly Message[]) {
	return messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image"));
}

/** A native turn can span many calls. Only the last request describes the active context. */
export function measuredContext(message: AssistantMessage) {
	const tokens = message.diagnostics?.findLast(item => item.type === "neuve.context-usage")?.details?.["tokens"];
	return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

function estimateInputTokens(messages: readonly Message[], model: ModelRef | undefined) {
	for (let i = messages.length - 1; model && i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		if (message.api !== "neuve-runtime" || message.provider !== model.provider || message.model !== model.modelId) break;
		if (message.stopReason === "error" || message.stopReason === "aborted") continue;
		const measured = measuredContext(message);
		if (!measured) continue;
		// Let pi check that the prefix still applies and count later messages without changing billable usage.
		messages = messages.with(i, { ...message, usage: { ...message.usage, totalTokens: measured } });
		break;
	}
	return estimateContextTokens(messages).tokens;
}

function routeOrThrow(decision: RouteDecision): ModelRef {
	if (decision.model) return decision.model;
	throw new ChannelRefusal("routing_hold", `${decision.reason} Check the provider and routing settings or choose another model in a new chat.`);
}

const endpoint = (model: ModelRef | undefined) => model !== undefined && isEndpoint(model.provider);

export async function ownerInput(tx: Tx, chat: ConversationId): Promise<string | undefined> {
	return (await activeInput(tx, chat, true))?.text;
}

export async function activeInput(tx: Tx, chat: ConversationId, includeQueued = false) {
	const { input } = await tx.doc(OwnerInputDoc, chat);
	if (!input) return;
	// The settings commit precedes submit. Only a submission Pi accepted can authorize a tool.
	const submission = await tx.submissionByRequest(chat, input.requestId);
	if (submission?.type !== "input") return;
	const { run } = await tx.doc(LiveDoc, chat);
	if (run && ((includeQueued && submission.status === "queued") || run.inputs.includes(submission.id))) return input;
}

export type ModelSettingsOptions = {
	models: Models;
	/** The host's current preference, consulted only for a chat's first agent invocation. */
	defaultModel?(): Promise<ModelRef>;
	modelOverride?(): ModelRef | undefined;
	routeModel?: Omit<ModelOption, "efforts"> | undefined;
	accountStatuses?(): readonly AccountStatus[];
	/** Read at admission and dispatch so policy changes apply to running chats too. */
	routing?(): RoutingConfig;
	endpointRetryAt?(model: ModelRef): number | undefined;
	ownTools?(provider: string): boolean;
};

export class ModelSettings {
	constructor(
		private readonly options: ModelSettingsOptions,
		readonly role: (chat: ConversationId) => AgentRole | undefined,
		readonly defaultEffort: Effort = "off",
		private readonly environmentFor?: HarnessOptions["env"],
	) {}

	get models() { return this.options.models; }
	accountStatuses() { return this.options.accountStatuses?.() ?? []; }
	#config() { return this.options.routing?.() ?? emptyRouting(); }

	async #legacy(): Promise<ModelRef> {
		const preferred = await this.options.defaultModel?.();
		return preferred && (endpoint(preferred) || await usable(this.models, preferred).catch(() => false)) ? preferred : choose(this.models);
	}

	async automatic(mode?: ChatMode): Promise<ModelRef> {
		return (await this.#resolve(undefined, this.defaultEffort, {}, { task: this.#task(mode) })).model;
	}

	async #preferred(config: RoutingConfig) {
		if (config.policy.enabled && (config.policy.defaultModel || config.policy.automatic.length)) return;
		return (this.options.defaultModel?.() ?? choose(this.models)).catch(() => undefined);
	}

	async auxiliary(purpose: "caption" | "recap", inputTokens: number, outputTokens: number,
		captured?: Models, chat?: ModelRef) {
		const config = this.#config();
		let target: ModelRef | undefined;
		let decision: StoredDecision | undefined;
		if (routingActive(config.policy)) {
			// A manual endpoint choice does not authorize sending its transcript to a host default.
			const preferred = endpoint(chat) ? undefined : await this.#preferred(config);
			decision = await this.#decide(config, { purpose, inputTokens, outputTokens, tools: false }, { preferred });
			target = decision.model && this.#chatModel(decision.model);
		} else {
			if (endpoint(chat)) return;
			target = captured && await choose(captured).catch(() => undefined);
			if (!target || !await usable(this.models, target).catch(() => false)) {
				target = await choose(this.models).catch(() => undefined);
			}
		}
		if (!target) return;
		const transport = captured && await usable(captured, target).catch(() => false)
			? captured : this.models;
		const model = transport.getModel(target.provider, target.modelId);
		if (!model) return;
		this.verify(model, [], { maxTokens: outputTokens }, false);
		const account = this.#account(model);
		return {
			transport, model, ...(decision ? { decision } : {}), ...(account ? { account } : {}),
			...(this.#subscription(account) ? { subscription: true as const } : {}),
		};
	}

	async listed() {
		const config = this.#config();
		return agentModels(await available(this.models, this.options.routeModel), config);
	}

	#account(model: Model<Api>) {
		return accountForModel(model, this.options.routeModel) ?? (model.api === "neuve-runtime" ? model.provider : undefined);
	}

	#subscription(account?: string) {
		return account && this.accountStatuses().some(status => status.name === account && status.kind.endsWith("-subscription"));
	}

	#candidate(model: Model<Api>) {
		return routeCandidate(model, {
			account: this.#account(model), efforts: getSupportedThinkingLevels(model),
			retryAt: this.options.endpointRetryAt?.({ provider: model.provider, modelId: model.id }),
		});
	}

	/** Preserve the channel's provider for continuation. A same-named API is a different destination. */
	#chatModel(ref: ModelRef): ModelRef {
		const name = accountForProvider(ref.provider);
		return name && this.models.getModel(name, ref.modelId)?.api === "neuve-runtime"
			? { provider: name, modelId: ref.modelId } : ref;
	}

	/** Pi reports hook failures and continues. Check the actual request at the transport boundary. */
	readonly verify = (model: Model<Api>, messages: Message[], options: Parameters<Models["streamSimple"]>[2], tools: boolean) => {
		const config = this.#config();
		if (!routingActive(config.policy) && !isEndpoint(model.provider)) return;
		if (!this.models.getModel(model.provider, model.id)) throw new Error("The selected model is no longer available.");
		const task: RoutingTask = {
			purpose: "chat", tools, images: hasImages(messages),
			inputTokens: estimateInputTokens(messages, { provider: model.provider, modelId: model.id }),
			...(options?.reasoning ? { effort: options.reasoning } : {}),
		};
		if (isEndpoint(model.provider)) task.outputTokens = Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens);
		const bound = this.#candidate(model);
		routeOrThrow(chooseRoute({ config, task, candidates: [bound], statuses: this.accountStatuses(), bound, now: Date.now() }));
	};

	readonly extension = defineExtension({
		name: "neuve-routing",
		hooks: [hook(GenerationTask, {
			afterResponse: async (message, api, context) => {
				const { decision } = await api.snapshot(PendingModelDoc, api.conversationId, context) ?? {};
				if (decision) Object.assign(message, { neuveRoute: decision });
				const id = decision?.model?.modelId ?? message.model;
				const model = this.models.getModel(message.provider, id);
				const account = model && this.#account(model);
				if (account) Object.assign(message, { neuveAccount: account });
				if (this.#subscription(account)) Object.assign(message, { neuveSubscription: true });
			},
		}), hook(CompactionTask, {
			beforeCompact: async (request, api, context) => {
				if (request.reason !== "threshold") return;
				// Pi cannot summarize system instructions or tools. A summary can outgrow a short opening request.
				const source = request.messages.filter(message => message.role !== "system");
				if (source.length !== 1 || source[0]?.role !== "user") return;
				const agent = await api.snapshot(AgentDoc, api.conversationId, context);
				const ref = agent?.model;
				if (!ref || !isEndpoint(ref.provider)) return;
				const model = this.models.getModel(ref.provider, ref.modelId);
				if (model && estimateMessageTokens(source[0]) <= model.maxTokens) return { decline: true };
			},
		})],
	});

	async checkPin(model: ModelRef, parent?: ModelRef) {
		const config = this.#config();
		if (!routingActive(config.policy) && !endpoint(model) && !endpoint(parent)) return;
		routeOrThrow(await this.#decide(config, this.#task(), { pin: model, current: parent }));
	}

	#task(mode?: ChatMode, chat?: ConversationId): RoutingTask {
		const role = chat !== undefined && this.role(chat);
		return {
			purpose: mode === "plan" ? "plan" : role ? "implement" : "chat",
			...(role ? { role } : {}), tools: true,
		};
	}

	async check(harness: Harness, chat: ConversationId, selection: ModelSelection, context: Context,
		input: InputSubmissionDraft, mode?: ChatMode): Promise<ModelSelection> {
		const [state, doc] = await Promise.all([
			harness.snapshot(AgentDoc, chat, context),
			harness.snapshot(PendingModelDoc, chat, context),
		]);
		const config = this.#config();
		const target = selection.model ?? doc?.pending?.model ?? state?.model;
		const routed = routingActive(config.policy) || doc?.decision || endpoint(target);
		if (routed || config.endpoints.length) {
			const conversation = await harness.conversation(chat, context);
			const history = (await conversation?.context(context))?.messages ?? [];
			const task = this.#task(mode ?? (await harness.snapshot(ChatModesDoc, context))?.chats[chat], chat);
			task.inputTokens = estimateInputTokens(history, target) + estimateTextAndImageContentTokens(input.content);
			// Pi writes the first tool declarations after admission. Include them before choosing a window.
			if (conversation && !history.some(message => message.role === "system")) {
				const agent = await conversation.agent(context);
				const tools = agent.tools.filter(tool => !deferredPluginTool(tool) &&
					(task.purpose === "plan" ? planTools.has(tool.name) : aceTool(tool.name, !this.role(chat))));
				// Only render Ace's own sections before binding. Pi runs extension hooks during generation.
				const sections = agent.extensions.find(extension => extension.name === "ace-channel")?.sections ?? [];
				const target = { conversationId: chat, read: harness, ...(agent.cwd ? { cwd: agent.cwd } : {}) };
				const env = sections.length ? await this.environmentFor?.(target, context) : undefined;
				const parts = [agent.instructions];
				for (const section of sections) {
					const text = await section.render({ ...target, agent, env, shown: {} }, context);
					if (text) parts.push(text);
				}
				const prompt = createInitialSystemMessage(parts.filter(Boolean).join("\n\n"), tools.map(toToolDeclaration));
				if (prompt) task.inputTokens += estimateMessageTokens(prompt);
			}
			if (hasImages(history) || typeof input.content !== "string" && input.content.some(block => block.type === "image")) task.images = true;
			selection = { ...selection, task, initial: !history.length };
		}
		await this.#resolve(state?.model, state?.thinkingLevel ?? "off", doc ?? {}, selection, config);
		return selection;
	}

	async select(tx: Tx, chat: ConversationId, selection: ModelSelection, admitting = false): Promise<SelectedModel> {
		const state = await tx.doc(AgentDoc, chat);
		const doc = await tx.doc(PendingModelDoc, chat);
		const { pending } = doc;
		const effort = state.thinkingLevel ?? "off";
		const explicit = !!selection.model || selection.effort !== undefined || selection.automatic === true;
		const busy = !!(await tx.doc(LiveDoc, chat)).run;
		if (!selection.task && this.options.routing) {
			selection = { ...selection, task: this.#task((await tx.doc(ChatModesDoc)).chats[chat], chat) };
		}
		const { decision, ...desired } = await this.#resolve(state.model, effort, doc, selection);
		if (decision && state.model && desired.model.provider !== state.model.provider && !doc.inherited
			&& (busy || (await tx.scanEntries({ conversationId: chat }, 1)).items.length)) {
			throw new ChannelRefusal("routing_hold", "This provider needs a new chat. Start one and share only the context you want it to receive.");
		}
		// A steer or queued wake runs on the current model even when the owner has a pending choice.
		if (decision && admitting && busy && state.model && !sameModel(state.model, desired.model)) {
			await this.#resolve(state.model, effort, {}, { task: selection.task });
		}
		if (decision && selection.automatic && !selection.model && (!admitting || busy)) doc.automatic = true;
		else if (selection.model || (admitting && !busy)) delete doc.automatic;
		if (!busy && !admitting && pending?.model && state.model
			&& !selection.model && !selection.automatic && selection.effort !== undefined) {
			await configure(tx, chat, { thinkingLevel: desired.effort });
			const change = { model: { ...pending.model } };
			doc.pending = change;
			return { model: { ...state.model }, effort: desired.effort, pending: change };
		}
		if (!busy && (admitting || explicit || !pending)) {
			if (!sameModel(state.model, desired.model) || effort !== desired.effort) {
				await configure(tx, chat, { model: desired.model, thinkingLevel: desired.effort });
			}
			delete doc.pending;
			if (decision && (decision.source !== "session" || !doc.decision || effort !== desired.effort)) doc.decision = decision;
			if (!decision) delete doc.decision;
			delete doc.inherited;
			return desired;
		}
		const model = explicit ? (!sameModel(state.model, desired.model) ? desired.model : undefined) : pending?.model;
		const level = explicit ? (effort !== desired.effort ? desired.effort : undefined) : pending?.effort;
		const change = model !== undefined || level !== undefined ? {
			...(model === undefined ? {} : { model: { ...model } }),
			...(level === undefined ? {} : { effort: level }),
		} : undefined;
		if (explicit) {
			if (change) doc.pending = change;
			else delete doc.pending;
		}
		return state.model
			? { model: { ...state.model }, effort, ...(change ? { pending: change } : {}) }
			: desired;
	}

	async #resolve(current: ModelRef | undefined, effort: Effort, state: ModelState, selection: ModelSelection,
		config = this.#config()) {
		const pending = state.pending ?? {};
		const automatic = selection.automatic || state.automatic;
		const inherited = state.inherited && config.policy.enabled && !pending.model;
		// A model named when the owner created an empty chat is its first explicit choice.
		const initial = selection.initial && !state.decision && !state.inherited && (config.policy.enabled || endpoint(current));
		const pin = selection.model ?? (automatic ? undefined : pending.model ?? (initial ? current : undefined));
		const bound = pin || automatic || inherited ? undefined : current;
		const managed = routingActive(config.policy) || state.decision
			|| endpoint(current) || endpoint(pin);
		let decision: StoredDecision | undefined;
		let model = pin ?? bound;
		if (!managed && (!model || !selection.model && !await usable(this.models, model).catch(() => false))) {
			model = await this.#legacy();
		}
		if (managed || endpoint(model)) {
			const task = { ...selection.task ?? this.#task() };
			const required = selection.effort ?? pending.effort ?? (inherited || bound && state.decision ? effort : undefined);
			if (required) task.effort = required;
			if (selection.images?.length) task.images = true;
			const preferred = pin || bound ? undefined : inherited ? current : model ?? await this.#preferred(config);
			// An owner can replace a remembered model before the first turn. select checks for a run or transcript.
			const serverChoice = endpoint(selection.model) && !state.inherited && !task.role;
			decision = await this.#decide(config, task, { pin, bound, preferred, current: serverChoice ? undefined : current });
			model = this.#chatModel(routeOrThrow(decision));
		}
		if (!model) throw new Error("Choose a model before invoking the agent.");
		const offered = decision || !selection.model || await usable(this.models, model);
		const selected = this.models.getModel(model.provider, model.modelId);
		if (!selected) throw new Error(`Model ${model.provider}/${model.modelId} is not offered. Choose another model.`);
		if (!offered) {
			const name = this.models.getProvider(model.provider)?.name ?? model.provider;
			throw new Error(`The ${name} API key is missing. Add it in Provider settings to invoke an agent. Chat is still available.`);
		}
		checkContext(selected, selection);
		const levels = selectableEfforts(getSupportedThinkingLevels(selected));
		const supports = (level: Effort) => levels.includes(level);
		if (selection.effort !== undefined && !supports(selection.effort)) {
			const listed = levels.filter(level => level !== "off");
			throw new Error(
				`Unsupported reasoning effort ${selection.effort} for ${model.provider}/${model.modelId}: ${listed.length ? `it lists ${listed.join(", ")}` : "it lists no effort levels"}, and off.`,
			);
		}
		const wanted = pending.effort ?? effort;
		const level = selection.effort ?? (supports(wanted) ? wanted : supports(this.defaultEffort) ? this.defaultEffort : "off");
		if (decision) decision.task.effort = level;
		return { model: { provider: model.provider, modelId: model.modelId }, effort: level, decision };
	}

	async #decide(config: RoutingConfig, task: RoutingTask, {
		pin, bound, preferred, current,
	}: Pick<RoutingInput, "pin" | "bound" | "preferred"> & { current?: ModelRef | undefined }) {
		const { policy } = config;
		if (!bound && !pin && policy.enabled && task.purpose !== "caption" && task.purpose !== "recap") {
			pin = this.options.modelOverride?.();
		}
		const fixed = bound ?? pin;
		const targets = fixed ? [fixed] : [preferred, ...policyModels(policy)];
		const groups = Map.groupBy(targets.filter((target): target is ModelRef => !!target), target => this.#chatModel(target).provider);
		const sandboxed = current && this.options.ownTools?.(current.provider);
		const candidates = await Promise.all([...groups].map(async ([provider, refs]) => {
			const allowed = !sandboxed || this.options.ownTools?.(provider);
			const offered = allowed ? await this.models.getAvailable(provider).catch(() => []) : [];
			const byId = new Map(offered.map(model => [model.id, model]));
			return [...new Set(refs.map(target => target.modelId))].map((modelId): RouteCandidate => {
				const model = byId.get(modelId);
				return model ? this.#candidate(model) : { provider, modelId, available: false };
			});
		}));
		const choices = candidates.flat();
		const decision = chooseRoute({
			config, task, candidates: choices, statuses: this.accountStatuses(), now: Date.now(),
			pin: pin && routingRef(pin, choices), bound: bound && routingRef(bound, choices),
			preferred: preferred && routingRef(preferred, choices),
		});
		if (!storable(decision)) throw new Error("The routing decision could not be recorded.");
		return decision;
	}
}
