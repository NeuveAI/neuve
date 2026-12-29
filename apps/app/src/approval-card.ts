import type { ApprovalAsked, ApprovalPath, ApprovalRequest } from "@ace/channel/protocol";
import type { Tool as Step } from "@ace/ui";
import { recordTime } from "@ace/ui/time";
import { isRequestFor } from "@neuve/runtime/approval";

import type { Item, Tool } from "./transcript";

/**
 * What one request's card shows, drawn from what the request asks and nothing else. Every string
 * in it has its hidden characters made visible.
 */
export type ApprovalCardView = {
	request: string;
	title: string;
	/** This version can't read the whole request, so Allow is not offered. */
	unreadable?: true;
	/** The command, exactly as sent. */
	code?: { text: string; language?: string };
	/** Labelled values such as the folder, each path asked for, or the network. */
	rows: { key: string; value: string }[];
	/** Each file a file change names; `patch` is a unified diff with file headers. */
	changes: { kind: string; path: string; to?: string; patch: string }[];
	/** A server's message, verbatim. */
	text?: string;
	/** The runtime's reason, verbatim. */
	reason?: string;
	notes: string[];
	note?: string;
	/** The runtime's raw input as JSON. */
	details: string;
	/** The card cannot summarise the request, so the raw input is shown open. */
	partial: boolean;
};

/**
 * Control, format and line-separator characters other than newline and tab: escapes, backspace,
 * bidirectional overrides and isolates, zero-width characters. Each could make the text a person
 * reads differ from the text that runs.
 */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** In a path, which is one line, a newline or tab is hidden too. */
const HIDDEN_IN_PATH = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const escape = (char: string) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`;

/** The text with each hidden character written as `\u{XXXX}`, so a person sees it. */
export function visible(text: string) {
	return text.replace(HIDDEN, escape);
}

/** A path with every control character escaped, newlines and tabs included. */
export function visiblePath(text: string) {
	return text.replace(HIDDEN_IN_PATH, escape);
}

/** Whether any string or key in a JSON value holds a hidden character. */
function holdsHidden(value: unknown): boolean {
	if (typeof value === "string") return visible(value) !== value;
	if (Array.isArray(value)) return value.some(holdsHidden);
	if (typeof value === "object" && value !== null) {
		return Object.entries(value).some(([key, item]) => holdsHidden(key) || holdsHidden(item));
	}
	return false;
}

/** Codex's way to write a command: its shell's path, then all of the command as one word in quoted pieces. */
const WRAPPED = /^\/(?:\S*\/)?(?:ba|z)?sh -l?c ((?:[\w+./:@\]-]|'[^']*'|"(?:[^"\\$`]|\\["\\$`])*")+)$/;

/** The command itself, without the shell Codex names before it; as sent when it can't be unwrapped exactly. */
export function commandLine(command: string) {
	const word = WRAPPED.exec(command)?.[1];
	return visible(
		word?.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, single?: string, double?: string) => single ?? double!.replace(/\\(.)/g, "$1"))
			?? command,
	);
}

/** Files on one line, each name before its folder so a line cut to fit keeps the name. */
export function filesLine(paths: string[]) {
	return paths.map((path) => {
		const at = path.lastIndexOf("/");
		return visiblePath(at < 0 ? path : `${path.slice(at + 1)} in ${path.slice(0, at) || "/"}`);
	}).join(", ");
}

/** The viewer's word for a person: "you", their current name, or the one stored with what they did. */
export type Name = (author: string, label?: string) => string;

const CLOSED = {
	"turn-ended": "the turn ended",
	"runtime-resolved": "Codex closed it",
	restarted: "the channel restarted",
} as const;

function closed(state: Extract<ApprovalRequest["state"], { kind: "closed" }>, name: Name): string {
	if (state.reason === "message") return `${name(state.by, state.label)} sent a message instead`;
	if (state.reason === "stopped") return state.by === undefined ? "stopped" : `stopped by ${name(state.by, state.label)}`;
	return CLOSED[state.reason];
}

/**
 * What became of a request, or that it still waits. The time names its day unless that is
 * the day of `shown`. An unreadable request's stored reason is a placeholder, so it gives none.
 */
export function answerOf(request: ApprovalRequest, name: Name, shown?: number): Pick<Step.Request, "answer" | "allowed" | "why" | "at"> {
	const { state } = request;
	if (state.kind === "open") return { answer: "Waiting for an answer" };
	const at = state.at === undefined ? {} : { at: recordTime(state.at, shown) };
	return state.kind === "answered"
		? { answer: `${state.decision === "allow" ? "Allowed" : "Denied"} by ${name(state.by, state.label)}`, ...(state.decision === "allow" ? { allowed: true } : {}), ...at }
		: { answer: "Not answered", ...(request.unreadable ? {} : { why: closed(state, name) }), ...at };
}

/**
 * A file's change as a unified diff with file headers, which the diff view needs. An added or
 * deleted file's `diff` is its whole content (Codex sends it so), always shown as lines added or
 * removed, whatever they look like: a `.patch` file being added is never read as a patch. Only an
 * update's `diff` is a diff; it gets headers when it has none.
 */
function patch(path: string, kind: string, diff: string) {
	if (!diff) return diff;
	if (kind === "update" && /^(?:diff --git |--- )/.test(diff)) return diff;
	const name = (side: "a" | "b") => path.startsWith("/") ? path : `${side}/${path}`;
	const before = kind === "add" ? "/dev/null" : name("a");
	const after = kind === "delete" ? "/dev/null" : name("b");
	return `--- ${before}\n+++ ${after}\n${kind === "update" ? diff : whole(kind, diff)}`;
}

/** A whole file's content as the one hunk that adds it, or removes it. */
function whole(kind: string, content: string) {
	const lines = content.replace(/\n$/, "").split("\n");
	const sign = kind === "add" ? "+" : "-";
	const range = kind === "add" ? `-0,0 +1,${lines.length}` : `-1,${lines.length} +0,0`;
	return `@@ ${range} @@\n${lines.map((line) => sign + line).join("\n")}`;
}

// "No access", not "Deny", so a path row is never read as the answer beside the Deny button.
const ACCESS = { read: "Read", write: "Write", deny: "No access" } as const;
const CHANGE = { add: "Added", delete: "Deleted", update: "Changed" } as const;

function target(value: ApprovalPath): string {
	switch (value.kind) {
		case "path":
			return visiblePath(value.path);
		case "glob":
			return `${visiblePath(value.pattern)} (pattern)`;
		case "project-roots":
			return value.subpath === undefined
				? "This chat's working folders"
				: `${visiblePath(value.subpath)} in this chat's working folders`;
		case "root":
			return "/ (the whole disk)";
		case "minimal":
			return "The system's minimal folders";
		case "tmpdir":
			return "The temporary folder ($TMPDIR)";
		case "slash-tmp":
			return "/tmp";
	}
}

type Parts = Pick<ApprovalCardView, "title" | "code" | "rows" | "changes" | "text" | "note"> & { notes?: string[] };

/** Every field of what is asked, each in its own place on the card. */
function parts(asked: ApprovalAsked, toolName: string | undefined): Parts {
	switch (asked.kind) {
		case "command":
			return {
				title: "Asked to run a command",
				code: { text: visible(asked.command), language: "bash" },
				rows: [
					{ key: "Folder", value: visiblePath(asked.folder) },
					...(asked.network
						? [{ key: "Network", value: `${visible(asked.network.host)} (${asked.network.protocol})` }]
						: []),
				],
				changes: [],
			};
		case "file-change":
			return {
				title: `Asked to change ${
					asked.changes === null ? "files" : asked.changes.length === 1 ? "a file" : `${asked.changes.length} files`
				}`,
				rows: [],
				changes: (asked.changes ?? []).map((change) => ({
					kind: CHANGE[change.kind],
					path: visiblePath(change.path),
					...(change.kind === "update" && change.newPath !== undefined ? { to: visiblePath(change.newPath) } : {}),
					patch: visible(patch(visiblePath(change.path), change.kind, change.diff)),
				})),
				notes: asked.changes === null ? ["The change itself was not sent with this request."] : [],
			};
		case "wider-access":
			return {
				title: "Asked for more access",
				rows: [
					...asked.paths.map((path) => ({ key: ACCESS[path.access], value: target(path.target) })),
					...(asked.paths.length ? [] : [{ key: "Paths", value: "None" }]),
					...(asked.network === null ? [] : [{ key: "Network", value: asked.network ? "On" : "Off" }]),
					...(asked.folder === undefined ? [] : [{ key: "Folder", value: visiblePath(asked.folder) }]),
					...(asked.globDepthLimit === undefined ? [] : [{ key: "Pattern depth", value: `${asked.globDepthLimit}` }]),
				],
				changes: [],
				note: "For this turn only.",
			};
		case "server-prompt":
			return {
				title: `Asked by ${visible(asked.server)}`,
				rows: asked.url === undefined ? [] : [{ key: "Link", value: visiblePath(asked.url) }],
				changes: [],
				text: visible(asked.message),
			};
		case "unrecognised":
			return { title: `Asked to use ${toolName === undefined ? "a tool" : visible(toolName)}`, rows: [], changes: [] };
	}
}

export const HIDDEN_NOTE = "This request holds hidden characters, shown here as \\u{…}.";

/** The paths a request names, which show on one line each. */
function paths(asked: ApprovalAsked): string[] {
	switch (asked.kind) {
		case "command":
			return [asked.folder];
		case "file-change":
			return (asked.changes ?? []).flatMap((change) => [change.path, ...(change.kind === "update" && change.newPath !== undefined ? [change.newPath] : [])]);
		case "wider-access":
			return [
				...asked.paths.flatMap(({ target }) =>
					target.kind === "path" ? [target.path] : target.kind === "glob" ? [target.pattern] : target.kind === "project-roots" && target.subpath !== undefined ? [target.subpath] : []
				),
				...(asked.folder === undefined ? [] : [asked.folder]),
			];
		case "server-prompt":
			return asked.url === undefined ? [] : [asked.url];
		case "unrecognised":
			return [];
	}
}

export function approvalView(request: ApprovalRequest): ApprovalCardView {
	const { notes = [], ...shown } = parts(request.asked, request.toolName);
	const hidden = holdsHidden(request.asked) || holdsHidden(request.input)
		|| paths(request.asked).some((path) => visiblePath(path) !== path);
	return {
		request: request.requestId,
		...shown,
		...(request.unreadable && { unreadable: true, title: "This version can’t read this request" }),
		...(request.asked.reason === undefined ? {} : { reason: visible(request.asked.reason) }),
		notes: [...(hidden ? [HIDDEN_NOTE] : []), ...notes],
		details: visible(JSON.stringify(request.input, null, 2)),
		partial: request.asked.kind === "unrecognised",
	};
}

/** What a request is about, in the few words its row has room for. */
export function subject({ asked, unreadable }: ApprovalRequest): string | undefined {
	if (unreadable) return undefined;
	switch (asked.kind) {
		case "command":
			return commandLine(asked.command);
		case "file-change":
			return asked.changes ? filesLine(asked.changes.map(({ path }) => path)) : undefined;
		case "wider-access":
			return [
				...asked.paths.map((path) => `${ACCESS[path.access]} ${target(path.target)}`),
				...(asked.network ? ["Network"] : []),
			].join(", ");
		case "server-prompt":
			return visible(asked.message);
		case "unrecognised":
			return undefined;
	}
}

/** Every field of a request but its raw input, as the plain lines its step opens to. */
function requestText(request: ApprovalRequest, view: ApprovalCardView, name: Name): string {
	const settled = answerOf(request, name);
	return [
		[view.title, `Asked: ${recordTime(request.openedAt)}`, ...view.notes],
		[request.asked.kind === "command" && commandLine(request.asked.command)],
		[...view.rows.map(({ key, value }) => `${key}: ${value}`), view.note],
		...view.changes.map(({ kind, path, to, patch }) => [`${kind}: ${path}`, to && `Moved to: ${to}`, patch]),
		[view.text],
		[view.reason && `Reason: ${view.reason}`],
		[[settled.why ? `${settled.answer}: ${settled.why}` : settled.answer, settled.at].filter(Boolean).join(", ")],
	].map((lines) => lines.filter(Boolean).join("\n")).filter(Boolean).join("\n\n");
}

/** Whether a request asked before its work could start and nobody allowed it. A command stopped at the network was already running. */
export function unstarted({ asked, state }: ApprovalRequest): boolean {
	return state.decision !== "allow"
		&& (asked.kind === "command" ? !asked.network : asked.kind === "file-change" || asked.kind === "unrecognised");
}

/** Whether `tool` never began: it has no result but an error, and every request about it left it unstarted. */
function refused(tool: Tool, about: ApprovalRequest[]): boolean {
	return !!about.length && (!tool.result || tool.result.error) && about.every(unstarted);
}

/**
 * The chat's items with each request on the step it is about, an open one while that step has no
 * result. A settled one about no step becomes a row of its own where it was asked. When `older` turns were left out of `items`, a request asked
 * before them belongs to one of those turns and is left out too.
 */
export function withRequests(items: Item[], requests: ApprovalRequest[], name: Name, older = false): Item[] {
	const start = older ? items[0]?.at ?? Infinity : 0;
	const shown = (request: ApprovalRequest, at: number): Step.Request => {
		const view = approvalView(request);
		return { id: request.requestId, ...answerOf(request, name, at), text: requestText(request, view, name), details: view.details, partial: view.partial };
	};
	const alone = new Set(requests.filter(({ openedAt }) => openedAt >= start));
	const out = items.map((item): Item => {
		if (item.kind !== "reply") return item;
		return {
			...item,
			tools: item.tools.map((tool) => {
				const about = [...alone].filter((request) => isRequestFor(request, tool.call) && !(tool.result && request.state.kind === "open"));
				for (const request of about) alone.delete(request);
				return about.length
					? {
						...tool,
						...(refused(tool, about) && { unrun: true }),
						requests: about.map((request) => shown(request, item.at)),
					}
					: tool;
			}),
		};
	});
	for (const request of alone) {
		if (request.state.kind === "open") continue;
		const { openedAt: at, requestId } = request;
		const later = out.findIndex((item) => item.at > at);
		const index = later < 0 ? out.length : later;
		const [before, next] = [out[index - 1], out[index]];
		const row = (shownAt: number): Tool => ({
			call: requestId,
			name: approvalView(request).title,
			args: { summary: subject(request) },
			result: { error: false, text: "" },
			requests: [shown(request, shownAt)],
			unrun: true,
		});
		if (before?.kind === "reply" && before.tools.length) {
			// A run's steps share one item, so the row goes before the first that ended after it was asked.
			const step = before.tools.findIndex(({ result }) => !result || (result.at ?? 0) > at);
			const tools = before.tools.toSpliced(step < 0 ? before.tools.length : step, 0, row(before.at));
			out[index - 1] = { ...before, tools };
			continue;
		}
		// A reply's time is when it began, so one with no steps was still being written when this was asked.
		const during = before?.kind === "reply";
		const reply = during ? before : next?.kind === "reply" ? next : undefined;
		const shownAt = during ? before.at : at;
		out.splice(during ? index - 1 : index, 0, {
			kind: "reply",
			key: `a${requestId}`,
			turn: reply?.turn,
			at: shownAt,
			model: reply?.model ?? "",
			text: "",
			tools: [row(shownAt)],
		});
	}
	return out;
}
