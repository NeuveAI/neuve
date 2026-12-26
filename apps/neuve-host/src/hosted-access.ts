import type { ApprovalRequest, ModelRef, Request as ChannelRequest } from "@ace/channel/protocol";
import type { JSONType } from "zod";
import type { HostRequest } from "./extension-protocol";
import type { HostedPrincipal } from "./host";
import { inside } from "./host-config";
import { vmPreferences } from "./preferences";
import type { Listing, Project } from "./protocol";
import { runtimeHooks } from "./runtime-hooks";

export type HostedSession = { principal: HostedPrincipal; project: Project; checkout: string };

export function active({ principal }: HostedSession): boolean {
	return !principal.revoked.aborted && principal.valid();
}

export function hostedListing(session: HostedSession, channel: Listing): Listing {
	return { ...channel, root: session.project.path, project: session.project.path };
}

/** Follow only the runtime's path fields. Commands, patches and free-form tool arguments must stay verbatim. */
export function hostedApprovals(session: HostedSession, lanes: string | undefined, requests: ApprovalRequest[]): ApprovalRequest[] {
	const folder = (path: string) => {
		for (const root of [session.checkout, lanes]) {
			if (root && inside(path, root)) return session.project.path + path.slice(root.length);
		}
		return path;
	};
	function project(value: JSONType) {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) return value.forEach(project);
		for (const [field, child] of Object.entries(value)) {
			if (typeof child === "string" && ["folder", "cwd", "grantRoot", "path", "newPath", "move_path", "pattern", "subpath"].includes(field)) {
				value[field] = folder(child);
			} else if (Array.isArray(child) && (field === "read" || field === "write")) {
				value[field] = child.map(path => typeof path === "string" ? folder(path) : path);
			} else if (["changes", "kind", "paths", "target", "permissions", "fileSystem", "entries", "path", "value"].includes(field)) {
				project(child);
			}
		}
	}
	const result = structuredClone(requests);
	for (const { asked, input } of result) {
		project(asked);
		project(input);
	}
	return result;
}

/** Read the default and allowed models together so a policy change cannot mix two revisions. */
function teamPolicy() {
	const host = runtimeHooks().host;
	try {
		if (!host?.hosted) throw new Error();
		if (vmPreferences().enabled !== false) return host.models();
	} catch {
		throw new Error("Hosted models are unavailable. Try again later.");
	}
	throw new Error("The host has paused sandboxes. You can still chat with your team.");
}

export function hostedModels() {
	return teamPolicy().models.map(({ provider, modelId, efforts }) => ({ provider, modelId, efforts }));
}

/** Omitted choices still need a live team route. The worker checks the actual route again at dispatch. */
function requireModel(selected?: ModelRef): void {
	const { defaultModel, models } = teamPolicy();
	const model = selected ?? defaultModel;
	if (!models.some(ref => ref.provider === model.provider && ref.modelId === model.modelId)) {
		throw new Error("This model is no longer available. Choose a model offered by the hosted workspace.");
	}
}

const channelOps = new Set<string>([
	"info", "models", "watch", "history", "wait", "typing", "panel-pointer", "panel-change", "say", "react", "edit", "delete",
	"chat", "ask", "select", "answer", "skip", "stop", "approval-answer", "share", "permissions", "rename",
	"plan", "plan-approve", "plan-comment", "plan-comment-reply", "plan-comment-edit", "plan-comment-remove",
	"plan-comments-send", "build-stop", "changes", "patch",
] satisfies ChannelRequest["op"][]);

/** Check the complete request before extension dispatch can act on its own fields. */
export function requireHostedAccess(session: HostedSession, request: HostRequest, host: string): void {
	switch (request.op) {
		case "hello":
		case "projects":
		case "channels":
		case "release":
			return;
		case "models":
			if (!request.host || request.host === host) return;
			break;
		case "create":
			if (request.project !== session.project.path || request.cloud || request.lane || request.items) break;
			return requireModel(request.model);
		case "channel":
			if (!channelOps.has(request.request.op)) break;
			switch (request.request.op) {
				case "ask":
				case "select":
				case "chat":
					return requireModel(request.request.model);
				case "plan-approve":
				case "plan-comments-send":
					return requireModel();
				case "say":
					if (request.request.agents?.length) requireModel();
			}
			return;
	}
	throw new Error("This action is unavailable in the hosted workspace.");
}
