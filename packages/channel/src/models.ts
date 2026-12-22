import { type Api, type CreateModelsOptions, getSupportedThinkingLevels, type Model, type Models, type MutableModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { accountForProvider } from "@neuve/runtime/account";
import { destinationRefusal, endpointRef, isEndpoint, type RouteCandidate, type RoutingConfig } from "@neuve/runtime/routing";

import type { ModelOption, ModelRef } from "./protocol";

// Pi's legacy ChatGPT route uses a sign-in Ace cannot manage.
const LEGACY_CHATGPT_PROVIDER = "openai-codex";

export function createCatalogue(options: CreateModelsOptions): MutableModels {
	const models = builtinModels(options);
	models.deleteProvider(LEGACY_CHATGPT_PROVIDER);
	return models;
}

/** One inaccessible provider must not hide another provider's usable models. */
export async function available(models: Models, routeModel?: Omit<ModelOption, "efforts">): Promise<ModelOption[]> {
	const results = await Promise.allSettled(
		models.getProviders().map((provider) => models.getAvailable(provider.id)),
	);
	const found = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
	const failed = results.find((result) => result.status === "rejected");
	if (!found.length && failed?.status === "rejected") throw failed.reason;
	return found.map((model) => {
		const account = accountForModel(model, routeModel);
		return {
			provider: model.provider,
			modelId: model.id,
			efforts: getSupportedThinkingLevels(model),
			...(account === undefined ? {} : { account }),
		};
	});
}

export function accountForModel(model: Model<Api>, routeModel?: Omit<ModelOption, "efforts">) {
	return accountForProvider(model.provider)
		?? (routeModel?.provider === model.provider && routeModel.modelId === model.id ? routeModel.account : undefined);
}

export async function usable(models: Models, model: ModelRef): Promise<boolean> {
	const found = await models.getAvailable(model.provider);
	return found.some((value) => value.id === model.modelId);
}

export function sameModel(left: ModelRef | undefined, right: ModelRef | undefined): boolean {
	return left?.provider === right?.provider && left?.modelId === right?.modelId;
}

/** Agent pickers require tools. The full catalog still serves captions and recaps. */
export function agentModels<T extends ModelRef>(models: T[], { endpoints, policy }: RoutingConfig): T[] {
	const allowed = new Map<string, string>();
	for (const endpoint of endpoints) {
		if (!endpoint.verified?.tools) continue;
		const ref = endpointRef(endpoint);
		if (!destinationRefusal(policy, ref, endpoint)) allowed.set(ref.provider, ref.modelId);
	}
	return models.filter(model => !isEndpoint(model.provider) || allowed.get(model.provider) === model.modelId);
}

/** Translate a picker's provider only when its native account actually offers this model. */
export function routingRef(ref: ModelRef, candidates: Iterable<RouteCandidate>): ModelRef {
	for (const candidate of candidates) {
		if (candidate.chatProvider === ref.provider && candidate.modelId === ref.modelId) {
			return { provider: candidate.provider, modelId: ref.modelId };
		}
	}
	return ref;
}

/** Resolve an automatic choice only when admitting an agent invocation. */
export async function choose(models: Models): Promise<ModelRef> {
	// Registering a server never opts it into Automatic.
	const selected = (await available(models)).find(model => !isEndpoint(model.provider));
	if (!selected) {
		throw new Error(
			"Select a model from a connected server or add a provider key in Settings. You can still chat without an agent.",
		);
	}
	return { provider: selected.provider, modelId: selected.modelId };
}
