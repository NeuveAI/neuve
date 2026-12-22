import {
	createAssistantMessageEventStream, createProvider, normalizeContext, Type,
	type AssistantMessage, type Context, type Models, type MutableModels,
	type OpenAICompletionsOptions, type ProviderStreams, type StreamOptions,
} from "@earendil-works/pi-ai";
import * as completions from "@earendil-works/pi-ai/api/openai-completions";
import { z } from "zod";
import { type Endpoint, endpointRef, retryNotice, routingVersion, sameRoute } from "@neuve/runtime/routing";
import {
	endpointFetch, endpointHeaders, endpointModel, endpointRetryAt, endpointSchema, endpointTools, endpointUsage, enforceRoute, hostedModels, resolveEndpointKey, routingSettings,
} from "@neuve/runtime/routing-store";

const chunk = z.looseObject({ model: z.string().trim().min(1).max(256) });
const names = z.object({data: z.array(z.object({
	id: z.string().trim().min(1).max(256).regex(/^[^\p{Cc}]+$/u),
	max_model_len: z.int().positive().optional().catch(undefined),
})).max(4096)});

async function listModels(baseUrl: string, key: string | undefined, transport: typeof fetch, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(10_000);
	const result = await transport(baseUrl + "/models", {
		headers: key ? {authorization: "Bearer " + key} : {},
		redirect: "error", credentials: "omit", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	}).catch(() => undefined);
	if (!result?.ok) throw new Error("Cannot list models. Check the URL and key, or enter the model manually.");
	const list = names.safeParse(await result.json().catch(() => null));
	if (!list.success) throw new Error("Expected a list of model names. Enter the model manually.");
	return list.data.data;
}

export async function discover(baseUrl: string, key?: string, transport = fetch) {
	return [...new Set((await listModels(baseUrl, key, transport)).map(model => model.id))].sort();
}

function observation() {
	const tools = endpointTools();
	const usage = endpointUsage();
	let modelId: string | undefined;
	let changed = false;
	return {
		usage,
		observe(data: unknown) {
			tools.observe(data);
			usage.observe(data);
			const parsed = chunk.safeParse(data);
			if (parsed.success) {
				modelId ??= parsed.data.model;
				if (modelId !== parsed.data.model) changed = true;
			}
		},
		get modelId() { return changed ? undefined : modelId; },
		problem: tools.problem,
	};
}

function optionsFor(endpoint: Endpoint, options: StreamOptions, key: string | undefined, {
	effort = endpoint.verified?.reasoningEffort, beforeSend,
}: { effort?: "none" | undefined; beforeSend?: () => void }): StreamOptions {
	if (!key && endpoint.auth === "key") throw new Error("Add the endpoint key and retry.");
	return {
		...options, apiKey: key ?? "keyless", headers: endpointHeaders(endpoint),
		fetch: endpointFetch(endpoint, options.fetch, undefined, beforeSend), maxRetries: 0, cacheRetention: "none",
		maxTokens: Math.min(options.maxTokens ?? endpoint.maxOutputTokens, endpoint.maxOutputTokens),
		async onPayload(payload, model) {
			const body = (await options.onPayload?.(payload, model)) ?? payload;
			if (body && typeof body === "object" && "tools" in body && Array.isArray(body.tools)) {
				for (const item of body.tools) {
					if (item.function?.parameters) item.function.parameters = endpointSchema(item.function.parameters);
				}
			}
			return effort ? {...Object(body), reasoning_effort: effort} : body;
		},
	};
}

const question = (content: string) => ({role: "user" as const, content, timestamp: Date.now()});
const hasText = (message: AssistantMessage) => message.stopReason === "stop" && message.content.some(c => c.type === "text" && c.text.trim());
const tool = {
	name: "echo", description: "Return the given value.", parameters: Type.Object({value: Type.String()}),
};
const format = { type: "json_schema", json_schema: {
	name: "check", strict: true, schema: {
		type: "object", properties: {ok: {type: "boolean", enum: [true]}}, required: ["ok"], additionalProperties: false,
	},
}};

/** Explicit synthetic tests use the same pi adapter as chats. A failed optional capability stays unavailable. */
export async function probe(endpoint: Endpoint, key?: string, transport = fetch, signal?: AbortSignal): Promise<NonNullable<Endpoint["verified"]>> {
	const timeout = AbortSignal.timeout(90_000);
	const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
	// The catalog is optional. vLLM advertises the deployed window, which can be below the training limit.
	const models = await listModels(endpoint.baseUrl, endpoint.auth === "key" ? key : undefined, transport, deadline).catch(() => []);
	if (deadline.aborted) throw new Error("Endpoint check cancelled or timed out.");
	for (const model of models) {
		if (model.id === endpoint.modelId && model.max_model_len && endpoint.contextWindow > model.max_model_len) {
			throw new Error("The server reports a context window of " + model.max_model_len + " tokens. Enter that limit or less.");
		}
	}
	// A reasoning model can spend the whole small test allowance before answering. Only the synthetic
	// checks may try a different setting. Every capability must pass under the same wire options.
	const target = {...endpoint, verified: undefined};
	const first = await qualify(target, key, transport, deadline);
	if (first.limited) {
		const retry = await qualify(target, key, transport, deadline, "none");
		if (retry.modelId && retry.modelId !== first.modelId) throw new Error("The server changed its model during the check.");
		if (retry.verified && (!first.verified?.tools || retry.verified.tools)) return retry.verified;
	}
	if (!first.verified) throw new Error("No complete streamed text reply. Check the endpoint, model, key and token limits.");
	return first.verified;
}

async function qualify(endpoint: Endpoint, key: string | undefined, transport: typeof fetch, deadline: AbortSignal, effort?: "none") {
	const model = endpointModel(endpoint);
	let modelId: string | undefined;
	let measured = true;
	let limited = false;
	async function run(context: Context, options: OpenAICompletionsOptions = {}) {
		const seen = observation();
		const message = await completions.stream(model, normalizeContext(context), {
			...optionsFor(endpoint, {...options, signal: deadline, maxTokens: 192, fetch: transport}, key, {effort}),
			onProviderStreamEvent: seen.observe,
		}).result();
		if (deadline.aborted) throw new Error("Endpoint check cancelled or timed out.");
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (!seen.modelId || modelId && modelId !== seen.modelId) throw new Error("The server did not consistently identify its model.");
		modelId = seen.modelId;
		limited ||= message.stopReason === "length" && message.content.some(c => c.type === "thinking");
		// Each successful probe asks for generated text or a tool call.
		measured &&= seen.usage.complete && message.usage.output > 0 && seen.usage.matches(message.usage);
		if (!seen.problem(message)) return message;
	}
	const text = await run({messages: [question("Reply with just the word OK.")]});
	if (!text || !hasText(text) || !modelId) return {limited, modelId, verified: undefined};
	const ask = question("Call the echo tool exactly once with value \"blue\". Then reply with its returned value.");
	const call = await run({messages: [ask], tools: [tool]}, {temperature: 0});
	const calls = call?.content.filter(part => part.type === "toolCall");
	const action = calls?.[0];
	let tools = false;
	if (call?.stopReason === "toolUse" && calls?.length === 1 && action?.id && action.name === "echo" && action.arguments.value === "blue") {
		const result = await run({tools: [tool], messages: [ask, call, {
			role: "toolResult", toolCallId: action.id, toolName: action.name,
			content: [{type: "text", text: "blue"}], isError: false, timestamp: Date.now(),
		}]}, {temperature: 0});
		tools = !!result && hasText(result) && result.content.some(c => c.type === "text" && c.text.toLowerCase().includes("blue"));
	}
	const final = await run({messages: [question("Return only a JSON object matching the supplied response schema.")]}, {
		onPayload: body => ({...Object(body), response_format: format}),
	});
	let structured = false;
	if (final && hasText(final) && final.content.every(c => c.type !== "toolCall")) {
		const reply = final.content.map(c => c.type === "text" ? c.text : "").join("");
		try { structured = z.strictObject({ok: z.literal(true)}).safeParse(JSON.parse(reply)).success; }
		catch { /* An unconstrained text model can still run captions. */ }
	}
	const verified = {at: new Date().toISOString(), tools, structured, usage: measured, modelId,
		...(effort ? {reasoningEffort: effort} : {})};
	return {limited, modelId, verified};
}

export type EndpointAvailable = (endpoint: Endpoint) => Promise<boolean>;

function provider(endpoint: Endpoint, available: EndpointAvailable, hosted: boolean) {
	const model = endpointModel(endpoint);
	const ref = endpointRef(endpoint);
	function checkAccess() {
		const settings = routingSettings();
		if (hosted) hostedModels(settings);
		enforceRoute(ref, settings.config);
		const pause = retryNotice(endpointRetryAt(ref), Date.now());
		if (pause) throw new Error(pause);
	}
	const run: ProviderStreams["stream"] = (target, context, options = {}) => {
		if (target.id !== model.id) throw new Error("This endpoint does not offer that model.");
		const seen = observation();
		const stream = createAssistantMessageEventStream();
		let liteLlm = false;
		let sent = false;
		const opts = optionsFor(endpoint, options, endpoint.auth === "key" ? options.apiKey : undefined, {
			beforeSend() {
				checkAccess();
				sent = true;
			},
		});
		const source = completions.stream(model, context, {
			...opts,
			onPayload(payload, current) {
				// Reject before capture, inside the stream so the local refusal keeps its accounting marker.
				checkAccess();
				return opts.onPayload?.(payload, current);
			},
			onResponse: async (response, current) => {
				liteLlm = !!response.headers["x-litellm-call-id"];
				await options.onResponse?.(response, current);
			},
			onProviderStreamEvent: async (data, current) => {
				seen.observe(data);
				await options.onProviderStreamEvent?.(data, current);
			},
		});
		void (async () => {
			for await (const event of source) {
				if (event.type === "done" || event.type === "error") {
					const message = event.type === "done" ? event.message : event.error;
					if (!seen.usage.reconcile(message.usage, endpoint.rates)) {
						// Pi records missing usage as empty. The report flags it and excludes it from price estimates.
						message.usage = {
							input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
							cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
						};
					} else if (seen.usage.complete) {
						// Summary receipts discard content, so only the stream can confirm that a response was empty.
						if (!message.usage.output) Object.assign(message.usage, {neuvePromptOnly: true});
						// Pi represents missing rates and an explicit zero price with the same numeric total.
						if (endpoint.rates) Object.assign(message.usage.cost, {neuvePriced: true});
					}
					if (!sent) Object.assign(message.usage, {neuveUnsent: true});
					// Keep the gateway's USD amount separate from pi's per-category estimate.
					if (liteLlm && seen.usage.liteLlmCostUsd !== undefined)
						Object.assign(message.usage.cost, {neuveReportedUsd: seen.usage.liteLlmCostUsd});
				}
				if (event.type === "done") {
					const errorMessage = seen.modelId !== endpoint.verified?.modelId
						? "The server changed its model. Test the endpoint again." : seen.problem(event.message);
					stream.push(!errorMessage ? event : {type: "error", reason: "error", error: {
						...event.message, content: [], stopReason: "error", errorMessage,
					}});
				} else if (event.type === "error" && event.reason !== "aborted") {
					const content = event.error.content.filter(part => part.type !== "toolCall");
					let errorMessage = content.length < event.error.content.length
						? "The server stopped while sending a tool call. Ace did not run that call."
						: "The endpoint failed to return a complete response. Check its availability and limits.";
					if (!sent) errorMessage = "The endpoint changed or was removed, or this request could not be sent. Check routing.";
					try { errorMessage = retryNotice(endpointRetryAt(ref), Date.now()) ?? errorMessage; }
					catch { /* Report the original failure when no retry deadline can be read. */ }
					stream.push({...event, error: {...event.error, content, errorMessage}});
				} else stream.push(event);
			}
			stream.end();
		})();
		return stream;
	};
	return createProvider({
		id: model.provider, name: endpoint.id, models: [model],
		auth: {apiKey: {
			name: endpoint.id,
			check: async () => endpoint.auth === "none" || await available(endpoint) ? {type: "api_key", source: endpoint.auth} : undefined,
			resolve: async () => {
				const apiKey = await resolveEndpointKey(endpoint);
				return apiKey || endpoint.auth === "none" ? {source: endpoint.auth, auth: apiKey ? {apiKey} : {}} : undefined;
			},
		}},
		api: {stream: run, streamSimple: (target, context, options) => run(target, context, options)},
	});
}

type Settings = ReturnType<typeof routingSettings>;
const catalogs = new WeakMap<Models, (settings: Settings) => void>();

export function installEndpoints(models: MutableModels, available: EndpointAvailable = async endpoint => !!await resolveEndpointKey(endpoint), hosted = false) {
	let version: string | undefined;
	const registered = new Set<string>();
	const refresh = (settings: Settings) => {
		const { config, managed } = settings;
		const allowed = hosted ? managed ? hostedModels(settings).models : [] : undefined;
		const endpoints = allowed
			? config.endpoints.filter(endpoint => allowed.some(ref => sameRoute(ref, endpointRef(endpoint))))
			: config.endpoints;
		const next = routingVersion(endpoints);
		if (next === version) return;
		for (const id of registered) models.deleteProvider(id);
		registered.clear();
		for (const endpoint of endpoints) {
			if (!endpoint.verified) continue;
			const value = provider(endpoint, available, hosted);
			models.setProvider(value);
			registered.add(value.id);
		}
		version = next;
	};
	catalogs.set(models, refresh);
	refresh(routingSettings());
	return models;
}

export function refreshEndpoints(models: Models) {
	const current = routingSettings();
	catalogs.get(models)?.(current);
	return current.config;
}
