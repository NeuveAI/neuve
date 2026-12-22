import type { Request as ChannelRequest } from "@ace/channel/protocol";
import type { HostRequest } from "./extension-protocol";
import type { HostedPrincipal } from "./host";
import type { Listing, Project } from "./protocol";
import { runtimeHooks } from "./runtime-hooks";

export type HostedSession = { principal: HostedPrincipal; project: Project; checkout: string };

export function active({ principal }: HostedSession): boolean {
	return !principal.revoked.aborted && principal.valid();
}

export function hostedListing(session: HostedSession, channel: Listing): Listing {
	return { ...channel, root: session.project.path, project: session.project.path };
}

/** A host's personal provider accounts are never a fallback for a hosted run. */
export function hostedModels() {
	return (runtimeHooks().host?.models() ?? []).map(({ provider, modelId, efforts }) => ({ provider, modelId, efforts }));
}

const channelOps = new Set<string>([
	"info", "models", "watch", "history", "wait", "typing", "say", "react", "edit", "delete",
	"chat", "ask", "select", "answer", "skip", "stop", "approval-answer", "share", "permissions", "rename",
	"plan", "plan-approve", "plan-comment", "plan-comment-reply", "plan-comment-edit", "plan-comment-remove",
	"plan-comments-send", "build-stop", "changes", "patch", "tool-image", "chat-file",
] satisfies ChannelRequest["op"][]);

/** Check the complete request before extension dispatch can act on its own fields. */
export function permitsHosted(session: HostedSession, request: HostRequest, host: string): boolean {
	switch (request.op) {
		case "hello":
		case "projects":
		case "channels":
		case "release":
			return true;
		case "models":
			return !request.host || request.host === host;
		case "create":
			if (request.project !== session.project.path || request.cloud || request.lane || request.items) return false;
			break;
		case "channel":
			if (!channelOps.has(request.request.op)) return false;
			break;
		default:
			return false;
	}
	const operation = request.op === "create" ? request : request.request;
	const model = "model" in operation && operation.model;
	return !model || hostedModels().some(ref => ref.provider === model.provider && ref.modelId === model.modelId);
}
