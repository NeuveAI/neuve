import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { available, routingRef } from "@ace/channel/models";
import { SharedWork } from "@neuve/records-core/shared-work";
import {
	chooseRoute, endpointRef, loopback, policyModels, retryNotice, routeCandidate, routingVersion, ruleWarnings, sameRoute,
	type Endpoint, type RouteCandidate, type RouteRef, type RoutingConfig, type RoutingTask,
} from "@neuve/runtime/routing";
import {
	checkEndpointKey, checkedRouting, endpointModel, endpointRetryAt, endpointSecret, resolveEndpointKey, routingSettings, writeRouting,
} from "@neuve/runtime/routing-store";
import type { DiscoveredModel, RoutingModel, RoutingRequest, RoutingView } from "./protocol";
import * as accounts from "./accounts";
import { discover, probe } from "./endpoint";
import { endpointKeyChanged, KEYCHAIN_WAITING, settled } from "./keys";
import { log } from "./log";
import { defaultModel, modelOverride } from "./manage";
import { runtimeHooks } from "./runtime-hooks";
import { routingUsage } from "./routing-usage";

const identity = (model: RouteRef) => JSON.stringify([model.provider, model.modelId]);
const changes = new SharedWork<{ intent: string; view: RoutingView }>();
const listings = new SharedWork<DiscoveredModel[]>();
const conflict = "Routing changed. Reload the current settings before saving.";

async function catalog(config: RoutingConfig) {
	const status = settled();
	const native = status.models;
	const offered = await available(native).catch(() => undefined);
	const choices = new Map<string, RouteCandidate>();
	const names = new Map<string, string>();
	for (const item of offered ?? []) {
		const model = native.getModel(item.provider, item.modelId);
		if (!model) continue;
		choices.set(identity(item), routeCandidate(model, {account: item.account, efforts: getSupportedThinkingLevels(model), retryAt: endpointRetryAt(item)}));
		names.set(identity(item), model.name);
	}
	const hooks = runtimeHooks().host?.routing;
	for (const candidate of hooks?.chat() ?? []) choices.set(identity(candidate), candidate);
	const fromChat = (ref: RouteRef) => routingRef(ref, choices.values());
	const override = () => {
		const ref = modelOverride();
		return ref && fromChat(ref);
	};
	const preferred = await defaultModel(native, () => hooks?.defaultModel(), ref => {
		const candidate = choices.get(identity(fromChat(ref)));
		return !!candidate && candidate.available !== false;
	}).then(fromChat).catch(() => undefined);
	const reviews = hooks?.reviewModels(config) ?? [];
	const endpoints = new Map(config.endpoints.map(e => [identity(endpointRef(e)), e]));
	const options = new Map<string, RoutingModel>();
	for (const ref of [...choices.values(), ...reviews, ...config.endpoints.map(endpointRef)]) {
		const id = identity(ref);
		const endpoint = endpoints.get(id);
		const chat = choices.get(id);
		const review = reviews.find(row => sameRoute(row, ref));
		const account = chat?.account ?? review?.account;
		options.set(id, {
			provider: ref.provider, modelId: ref.modelId,
			name: endpoint ? endpointModel(endpoint).name : names.get(id) ?? ref.modelId,
			local: endpoint?.location === "local", available: !!chat && chat.available !== false,
			review: !!review?.review && review.available !== false,
			...(account ? {account} : {}),
		});
	}
	return {choices, options, preferred, override, waiting: status.waiting(), listingFailed: !offered};
}

function ensureEditable(version: string) {
	const state = routingSettings();
	if (state.managed) throw new Error("An administrator manages routing.");
	if (routingVersion(state.config) !== version) throw new Error(conflict);
	return state.config;
}

async function view(): Promise<RoutingView> {
	const {config, managed} = routingSettings();
	const {options, choices, override: currentOverride, waiting, listingFailed} = await catalog(config);
	const warnings = ruleWarnings(config.policy);
	if (listingFailed) warnings.push("Some providers could not list their models. Check their credentials.");
	if (waiting) warnings.push(KEYCHAIN_WAITING);
	try {
		const override = currentOverride();
		if (override) {
			const model = options.get(identity(override));
			warnings.push(model?.available
				? "ACE_MODEL selects " + model.name + " before routing for new chats."
				: "The model named by ACE_MODEL is unavailable.");
		}
	} catch {
		warnings.push("Check the model named by ACE_MODEL.");
	}
	for (const [id, model] of choices) {
		const notice = retryNotice(model.retryAt, Date.now());
		if (notice) warnings.push((options.get(id)?.name ?? model.modelId) + " · " + notice);
	}
	for (const model of policyModels(config.policy)) {
		if (!options.has(identity(model))) warnings.push("Unavailable model “" + model.modelId + "”. Choose a replacement.");
	}
	return {config, managed, version: routingVersion(config), models: [...options.values()], warnings};
}

async function preview(config: RoutingConfig, task: RoutingTask) {
	if (task.purpose === "review") {
		const routing = runtimeHooks().host?.routing;
		if (!routing) throw new Error("Start the Neuve workspace to preview a review.");
		return routing.previewReview(config, task);
	}
	const {choices, preferred: hostDefault, override} = await catalog(config);
	const {policy} = config;
	const pin = policy.enabled && task.purpose !== "caption" && task.purpose !== "recap" ? override() : undefined;
	const preferred = policy.enabled && (policy.defaultModel || policy.automatic.length) ? undefined : hostDefault;
	const refs = pin ? [pin] : [...policyModels(policy), ...(preferred ? [preferred] : [])];
	const candidates = refs.map(ref => choices.get(identity(ref)) ?? {...ref, available: false});
	return chooseRoute({config, task, candidates, pin, preferred, now: Date.now(), statuses: accounts.frame().accounts});
}

/** A destination without a name is a new server, which never borrows a saved key. */
type Destination = Pick<Endpoint, "baseUrl" | "auth"> & { id?: string };
async function credential(config: RoutingConfig, target: Destination, supplied?: string) {
	if (target.auth === "none") {
		if (supplied) throw new Error("Select key authentication to supply an API key.");
		return;
	}
	if (supplied) return checkEndpointKey(supplied);
	const same = target.id !== undefined && config.endpoints.find(e => e.id === target.id && e.baseUrl === target.baseUrl && e.auth === "key");
	const key = same && await resolveEndpointKey(same);
	if (!key) throw new Error("Enter an API key for this destination.");
	return key;
}

type Edit = Extract<RoutingRequest, {version: string}>;
async function edit(request: Edit, signal: AbortSignal, changed: () => void) {
	const config = ensureEditable(request.version);
	const {policy} = config;
	let next: RoutingConfig;
	let remove: Endpoint | undefined;
	let restore: (() => Promise<unknown>) | undefined;
	if (request.op === "routing-policy") {
		const {options} = await catalog(config);
		for (const ref of policyModels(request.policy)) {
			if (!options.has(identity(ref))) throw new Error("Select a configured model for every rule, default and Automatic choice.");
		}
		for (const rule of request.policy.rules) {
			if (rule.below && !options.get(identity(rule.below.model))?.account) throw new Error("Choose an account with reported limits for the remaining capacity condition.");
		}
		next = {...config, policy: request.policy};
	} else {
		const id = request.op === "routing-endpoint" ? request.endpoint.id : request.endpointId;
		const existing = config.endpoints.find(e => e.id === id);
		if (request.op === "routing-endpoint" && request.createOnly && existing)
			throw new Error("A server with this name is already connected. Choose another name.");
		let replacement: Endpoint | undefined;
		let key: string | undefined;
		if (request.op === "routing-endpoint") {
			const endpoint = request.endpoint;
			if (policy.localOnly && endpoint.location !== "local") throw new Error("Only local inference is allowed.");
			checkedRouting({...config, endpoints: [...config.endpoints.filter(e => e.id !== id), endpoint]});
			key = await credential(config, endpoint, request.key);
			const verified = await probe(endpoint, key, fetch, signal);
			replacement = {...endpoint, verified};
		} else if (!existing) throw new Error("Endpoint not found. Reload routing.");
		if (existing && (!replacement || !sameRoute(endpointRef(existing), endpointRef(replacement))) &&
			policyModels(policy).some(ref => sameRoute(ref, endpointRef(existing)))) {
			throw new Error("Remove this endpoint from the default, Automatic and rules before changing its deployment.");
		}
		const endpoints = config.endpoints.filter(e => e.id !== id);
		if (replacement) endpoints.push(replacement);
		next = {...config, endpoints};
		if (existing?.auth === "key" && (replacement?.auth !== "key" || existing.baseUrl !== replacement.baseUrl)) remove = existing;
		if (replacement && key && request.op === "routing-endpoint" && request.key) {
			checkedRouting(next);
			const secret = endpointSecret(replacement);
			const previous = existing?.auth === "key" && !remove ? await resolveEndpointKey(existing) : undefined;
			signal.throwIfAborted();
			ensureEditable(request.version);
			await Bun.secrets.set({...secret, value: key}).catch(() => {
				throw new Error("Cannot save the endpoint key. Unlock the keychain and retry.");
			});
			endpointKeyChanged(replacement);
			restore = () => previous ? Bun.secrets.set({...secret, value: previous}) : Bun.secrets.delete(secret);
		}
	}
	try {
		signal.throwIfAborted();
		ensureEditable(request.version);
		writeRouting(next);
	} catch (error) {
		await restore?.().catch(() => {
			throw new Error("Routing could not be saved or the prior key restored. Check the keychain before retrying.");
		});
		throw error;
	}
	try {
		log("info", "routing.changed", {operation: request.op, before: request.version, after: routingVersion(next)});
		if (remove) {
			await Bun.secrets.delete(endpointSecret(remove)).catch(() => {
				throw new Error("The endpoint changed but the old key could not be removed from the keychain.");
			});
			endpointKeyChanged(remove);
		}
	} finally {
		changed();
	}
	return view();
}

/** The gateway checks host ownership and local access before any keychain or usage read. */
export async function routingRequest(request: RoutingRequest, changed: () => void, signal?: AbortSignal) {
	switch (request.op) {
		case "routing": return view();
		case "routing-limits": return accounts.frame().accounts.map(({name, limits, signIn}) => ({name, limits, state: signIn.state}));
		case "routing-usage": return routingUsage();
		case "routing-preview": {
			const {config, managed} = routingSettings();
			if (managed && request.policy && routingVersion(request.policy) !== routingVersion(config.policy))
				throw new Error("An administrator manages routing.");
			return preview({...config, policy: request.policy ?? config.policy}, request.task);
		}
		case "routing-discover": {
			const {config, managed} = routingSettings();
			if (managed) throw new Error("An administrator manages routing.");
			if (config.policy.localOnly && !loopback(new URL(request.baseUrl))) throw new Error("Only local inference is allowed.");
			const key = await credential(config, {id: request.endpointId, baseUrl: request.baseUrl, auth: request.auth}, request.key);
			// Identical listings share one request. The run key is derived from the credential, so it is never logged.
			const {outcome} = await listings.run({
				scope: "discover", key: routingVersion([request.baseUrl, request.auth, key ?? null]), signal,
				run: async shared => ({kind: "succeeded", value: await discover(request.baseUrl, key, fetch, shared)}),
			});
			if (outcome.kind === "failed") throw outcome.error;
			return request.details ? outcome.value : outcome.value.map(model => model.id);
		}
		default: {
			// Only one edit can consume a configuration version. Identical callers share its result.
			const intent = routingVersion(request);
			const {outcome} = await changes.run({
				scope: "routing", key: request.version, signal,
				run: async shared => {
					const view = await edit(request, shared, changed);
					return {kind: "succeeded", value: {intent, view}};
				},
			});
			if (outcome.kind === "failed") throw outcome.error;
			if (outcome.value.intent !== intent) throw new Error(conflict);
			return outcome.value.view;
		}
	}
}
