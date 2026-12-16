import type { ModelRef } from "@ace/channel/protocol";
import type { RouteDecision } from "@ace/host/protocol";

/** The server name in a connected server's route, `endpoint:<name>:<fingerprint>`, or undefined for any other route. */
export function serverName(provider: string): string | undefined {
	if (!provider.startsWith("endpoint:")) return;
	return provider.slice("endpoint:".length).split(":")[0] || undefined;
}

/**
 * How a person reads a route. A server's route reads as its served model and server name, such as
 * `llama · studio`, so one model on two servers stays apart. The fingerprint stays internal.
 */
export function routeLabel(model: ModelRef): string {
	const server = serverName(model.provider);
	return server ? `${model.modelId} · ${server}` : model.modelId;
}

/** The picker's text for a listed row. A connected server's row is named by its server, any other row as listed. */
export function pickerChoice(row: ModelRef & { name: string }) {
	const server = serverName(row.provider);
	return {
		id: `${row.provider}/${row.modelId}`,
		name: server ? routeLabel(row) : row.name,
		vendor: server ?? row.provider,
	};
}

/** A stored pick no listed row offers, named without its fingerprint. */
export function storedChoice(id: string) {
	const [provider = "", ...rest] = id.split("/");
	const modelId = rest.join("/");
	const server = serverName(provider);
	return {
		id,
		name: server ? `${routeLabel({ provider, modelId })} (earlier setup)` : modelId,
		vendor: server ?? "",
	};
}

/** Automatic's entry, naming what it would run now. */
export function automaticName(automatic?: ModelRef) {
	return automatic ? `Automatic (${routeLabel(automatic)})` : "Automatic";
}

/** What made a routing decision, in the words the routing page and a chat's details share. */
export const DECISION_SOURCES: Record<RouteDecision["source"], string> = {
	pin: "Chosen for this chat",
	session: "Kept from this session",
	rule: "Matched a rule",
	automatic: "Picked by Automatic",
	default: "Default model",
	hold: "On hold",
};

/** A decision's cause with the rule it came through, such as `Matched a rule · Local recaps`. */
export function decisionSource(decision: Pick<RouteDecision, "source" | "rule">) {
	const source = DECISION_SOURCES[decision.source];
	if (!decision.rule) return source;
	return decision.source === "rule" ? `${source} · ${decision.rule}` : `${source} · from ${decision.rule}`;
}
