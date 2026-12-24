import {
	createAssistantMessageEventStream, createProvider, normalizeContext, Type,
	type AssistantMessage, type Context, type Models, type MutableModels,
	type OpenAICompletionsOptions, type ProviderStreams, type StreamOptions,
} from "@earendil-works/pi-ai";
import * as completions from "@earendil-works/pi-ai/api/openai-completions";
import { z } from "zod";
import { SharedWork } from "@neuve/records-core/shared-work";
import { Endpoint, endpointRef, retryNotice, routingVersion, type RoutingConfig } from "@neuve/runtime/routing";
import {
	endpointFetch, endpointHeaders, endpointModel, endpointRetryAt, endpointSchema, endpointTools, endpointUsage, enforceRoute, hostedModels, hostedRouting, readRouting, resolveEndpointKey, routingSettings,
} from "@neuve/runtime/routing-store";
import type { DiscoveredModel } from "./protocol";

const chunk = z.looseObject({ model: z.string().trim().min(1).max(256) });
const printable = /^[^\p{Cc}\p{Cs}]+$/u;
const MAX_MODELS = 4096;
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const cursor = z.string().min(1).max(256).regex(printable);
const windowSize = Endpoint.shape.contextWindow.optional().catch(undefined);
const page = z.object({
	data: z.array(z.object({
		id: z.string().trim().min(1).max(256).regex(printable),
		max_model_len: windowSize,
		context_length: windowSize,
		top_provider: z.object({
			context_length: windowSize,
			max_completion_tokens: Endpoint.shape.maxOutputTokens.optional().catch(undefined),
		}).optional().catch(undefined),
	})),
	has_more: z.unknown().optional(),
	last_id: z.unknown().optional(),
});
const unreachable = "Cannot list models. Check the URL and key, or enter the model manually.";
type Catalog = Map<string, DiscoveredModel>;
const listings = new SharedWork<Catalog, {cause: unknown; partial: Catalog}>();

function smallest(...limits: (number | undefined)[]) {
	const known = limits.filter(value => value !== undefined);
	return known.length ? Math.min(...known) : undefined;
}

/** The byte budget covers all pages, including bodies without a Content-Length. */
async function bounded(response: Response, budget: {left: number}) {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let text = "";
	for (let part = await reader.read(); !part.done; part = await reader.read()) {
		budget.left -= part.value.byteLength;
		if (budget.left < 0) {
			await reader.cancel().catch(() => undefined);
			return;
		}
		text += decoder.decode(part.value, {stream: true});
	}
	return text + decoder.decode();
}

function json(text: string): unknown {
	try { return JSON.parse(text); } catch { return null; }
}

/** Follow only an encoded cursor at this server's API prefix. Never follow a URL in a reply. */
async function readPages(catalog: Catalog, baseUrl: string, key: string | undefined, transport: typeof fetch, signal: AbortSignal) {
	const timeout = AbortSignal.timeout(10_000);
	const deadline = AbortSignal.any([signal, timeout]);
	const stopped = (): unknown => signal.aborted ? signal.reason
		: new Error(timeout.aborted ? "The server did not list its models in time. Enter the model manually." : unreachable);
	const cursors = new Set<string>();
	const budget = {left: MAX_LIST_BYTES};
	let count = 0;
	let after: string | undefined;
	do {
		if (deadline.aborted) throw stopped();
		const result = await transport(baseUrl + "/models" + (after === undefined ? "" : "?after=" + encodeURIComponent(after)), {
			headers: key ? {authorization: "Bearer " + key} : {},
			redirect: "error", credentials: "omit", signal: deadline,
		}).catch(() => undefined);
		if (!result) throw stopped();
		if (!result.ok) {
			await result.body?.cancel().catch(() => undefined);
			if (result.status === 404) throw new Error("The server has no model list at this URL. Include its API prefix, such as /v1, or enter the model manually.");
			if (result.status !== 401 && result.status !== 403) throw new Error(unreachable);
			throw new Error(key ? "The server refused the API key. Check the key, or enter the model manually." : "The server asks for an API key. Choose key authentication and enter one.");
		}
		const text = await bounded(result, budget).catch(() => { throw stopped(); });
		if (text === undefined) throw new Error("The server's model list is too large. Enter the model manually.");
		const body = json(text);
		if (body && typeof body === "object" && "data" in body && Array.isArray(body.data) && body.data.length > MAX_MODELS - count)
			throw new Error("The server lists more than " + MAX_MODELS + " models. Enter the model manually.");
		const parsed = page.safeParse(body);
		if (!parsed.success) throw new Error("Expected a list of model names. Enter the model manually.");
		const {data, has_more, last_id} = parsed.data;
		count += data.length;
		for (const {id, max_model_len, context_length, top_provider} of data) {
			// A gateway's serving provider can impose a tighter limit than the model itself.
			const known = catalog.get(id);
			const contextWindow = smallest(known?.contextWindow, max_model_len, context_length, top_provider?.context_length);
			const maxOutputTokens = smallest(known?.maxOutputTokens, top_provider?.max_completion_tokens);
			catalog.set(id, {id, ...(contextWindow && {contextWindow}), ...(maxOutputTokens && {maxOutputTokens})});
		}
		after = undefined;
		if (has_more === true) {
			const next = cursor.safeParse(last_id ?? data.at(-1)?.id);
			if (!data.length || !next.success || cursors.has(next.data)) throw new Error("The server's model list does not page correctly. Enter the model manually.");
			cursors.add(next.data);
			after = next.data;
		}
	} while (after !== undefined);
}

/** Discovery and qualification share an in-flight read only for the same URL and credentials. */
function listModels(baseUrl: string, key: string | undefined, transport: typeof fetch, signal?: AbortSignal) {
	return listings.run({
		scope: "discover", key: routingVersion([baseUrl, key ?? null]),
		...(signal ? { signal } : {}),
		run: async shared => {
			const catalog: Catalog = new Map();
			try {
				await readPages(catalog, baseUrl, key, transport, shared);
				return {kind: "succeeded", value: catalog};
			} catch (cause) {
				return {kind: "failed", error: {cause, partial: catalog}};
			}
		},
	});
}

/** List each model once with its smallest reported limits, or report why the list is incomplete. */
export async function discover(baseUrl: string, key?: string, transport = fetch, signal?: AbortSignal): Promise<DiscoveredModel[]> {
	const {outcome} = await listModels(baseUrl, key, transport, signal);
	if (outcome.kind === "failed") throw outcome.error.cause;
	return [...outcome.value.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
	// A catalog is optional. A deployed limit already seen still applies if a later page fails.
	const {outcome} = await listModels(endpoint.baseUrl, endpoint.auth === "key" ? key : undefined, transport, deadline);
	if (deadline.aborted) throw new Error("Endpoint check cancelled or timed out.");
	const listed = (outcome.kind === "succeeded" ? outcome.value : outcome.error.partial).get(endpoint.modelId);
	if (listed?.contextWindow && endpoint.contextWindow > listed.contextWindow) {
		throw new Error("The server reports a context window of " + listed.contextWindow + " tokens. Enter that limit or less.");
	}
	if (listed?.maxOutputTokens && endpoint.maxOutputTokens > listed.maxOutputTokens) {
		throw new Error("The server reports an output limit of " + listed.maxOutputTokens + " tokens. Enter that limit or less.");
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

const catalogs = new WeakMap<Models, () => RoutingConfig>();

export function installEndpoints(models: MutableModels, available: EndpointAvailable = async endpoint => !!await resolveEndpointKey(endpoint), hosted = false) {
	let version: string | undefined;
	const registered = new Set<string>();
	const refresh = () => {
		const config = hosted ? hostedRouting() : readRouting();
		const { endpoints } = config;
		const next = routingVersion(endpoints);
		if (next === version) return config;
		for (const id of registered) models.deleteProvider(id);
		registered.clear();
		for (const endpoint of endpoints) {
			if (!endpoint.verified) continue;
			const value = provider(endpoint, available, hosted);
			models.setProvider(value);
			registered.add(value.id);
		}
		version = next;
		return config;
	};
	catalogs.set(models, refresh);
	refresh();
	return models;
}

export function refreshEndpoints(models: Models) {
	return catalogs.get(models)?.() ?? readRouting();
}
