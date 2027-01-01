import type { Tool } from "../types";
import { visible } from "./visible";

type Status = Tool["status"];

type ToolKind = "explore" | "search" | "list" | "run" | "edit" | "subagent" | "agent" | "tool";

/** A tool in structured output. */
type ToolNode = {
	id: string;
	name: string;
	status: Status;
	agent?: Tool["agent"];
	caption?: string;
	recap?: string;
	args?: string;
	input?: Record<string, unknown>;
	result?: string;
	images?: string[];
	at?: string;
	children?: ToolNode[];
	requests?: Tool["requests"];
	unrun?: true;
};

type ToolGroup = {
	id: string;
	uid: string;
	/** What the tools did, are doing, failed at and were stopped at; empty when there is none of these. */
	summary: string;
	/** The newest caption among the group's tools. */
	caption?: string;
	tools: ToolNode[];
	/** Set on a row of a log, which marks that `failed` of its steps did, and whose summary leaves out that one did. */
	log?: { failed: number };
};

/** Tools that modify existing files. */
const EDIT_TOOLS = new Set([
	"str_replace_editor",
	"edit",
	"edit_file",
	"apply_diff",
	"apply_patch",
	"full_file_rewrite",
]);

/** Tools that create new files. */
const CREATE_TOOLS = new Set(["create", "create_file", "write", "write_to_file", "write_file"]);

const EDIT_KEYS = new Set([
	...EDIT_TOOLS,
	...CREATE_TOOLS,
	"editFile",
	"writeFile",
	"createFile",
	"strReplaceEditor",
	"fullFileRewrite",
	"writeToFile",
	"applyDiff",
	"applyPatch",
	"patch",
].map(compact));
const CREATE_KEYS = new Set([
	...CREATE_TOOLS,
	"createFile",
	"writeFile",
	"writeToFile",
].map(compact));
const READ_KEYS = new Set(
	["cat", "open", "read", "readFile", "view", "viewFile", "viewRange", "NotebookRead"].map(compact),
);
/** Tools whose one argument is a command. */
const COMMAND_KEYS = new Set(["bash", "powershell", "local_shell", "exec", "execute", "run", "shell", "terminal"].map(compact));
const SEARCH_KEYS = new Set(["grep", "rg", "ripgrep", "search"].map(compact));
const LIST_KEYS = new Set(["find", "findFiles", "glob", "list", "listFiles", "ls"].map(compact));
const RUN_KEYS = new Set([
	...COMMAND_KEYS,
	"read_bash",
	"write_bash",
	"stop_bash",
	"list_bash",
	"read_powershell",
	"write_powershell",
	"stop_powershell",
	"list_powershell",
].map(compact));
const SUBAGENT_KEYS = new Set(["task", "subagent"].map(compact));
const AGENT_KEYS = new Set(
	["agent", "agents", "readAgent", "writeAgent", "listAgents"].map(compact),
);

const SUMMARY_FIELDS = [
	"path",
	"file",
	"command",
	"query",
	"pattern",
	"comment",
	"body",
	"url",
	"question",
	"title",
	"message",
	"name",
	"toolName",
	"serverName",
	"action",
	"operation",
	"intent",
	"prompt",
	"description",
	"shellId",
	"database",
	"sql",
	"summary",
] as const;

/** Convert a Tool tree into a ToolNode tree. */
function toToolNode(t: Tool): ToolNode {
	let node: ToolNode = { id: t.id, name: t.name, status: t.status };
	if (t.agent) node.agent = t.agent;
	if (t.caption) node.caption = visible(t.caption);
	if (t.recap) node.recap = t.recap;
	node.input = t.arguments;
	let args = summarizeArgs(t.arguments);
	if (args) node.args = args;
	if (t.result?.content) node.result = t.result.content;
	if (t.result?.images?.length) node.images = t.result.images;
	if (t.children?.length) node.children = t.children.map(toToolNode);
	if (t.requests) node.requests = t.requests;
	if (t.result?.at) node.at = t.result.at;
	if (t.unrun) node.unrun = true;
	return node;
}

function isLoading(status: Status | "running"): boolean {
	return status === "pending" || status === "start" || status === "running";
}

/** A verb for a step under way, one that did its work, and any other. */
type Verb = [doing: string, done: string, plain: string];

/** The verbs that start the names Neuve gives its own tools. */
const OWN_VERBS: Record<string, Verb> = {
	Ask: ["Asking", "Asked", "Ask"],
	Build: ["Building", "Built", "Build"],
	Change: ["Changing", "Changed", "Change"],
	Check: ["Checking", "Checked", "Check"],
	Read: ["Reading", "Read", "Read"],
	Start: ["Starting", "Started", "Start"],
	Write: ["Writing", "Wrote", "Write"],
};
function plainName(key: string, does: ToolKind, name: string): string | undefined {
	if (CREATE_KEYS.has(key)) return "write";
	if (COMMAND_KEYS.has(key)) return "bash";
	if (key === "websearch") return "search the web for";
	if (does === "explore") return "read";
	if (does === "edit") return "edit";
	return does === "search" || does === "list" ? name.toLowerCase() : undefined;
}

/**
 * A step as its tool is named, before what it was given: `read`, `edit`, `write` and `bash` whatever
 * the runtime calls them. Neuve's own tools read as a sentence, with the verb in the tense of the
 * step's state: only work that succeeded is told as done.
 */
function stepTitle(
	tool: Pick<ToolNode, "name" | "agent"> & { status: Status | "running"; unrun?: boolean },
	args = "",
): string {
	let name = compact(tool.name);
	let tense = tool.unrun ? 2 : isLoading(tool.status) ? 0 : tool.status === "success" ? 1 : 2;
	let own = tool.name.replace(/^[A-Z][a-z]+(?= )/, word => OWN_VERBS[word]?.[tense] ?? word);
	if (!args) return own;
	return `${plainName(name, kind(tool), tool.name) ?? own} ${args}`;
}

/**
 * What the tools did, then what is under way, then how many failed and were stopped. A command that failed still ran.
 * The Work log marks a failure beside the words, so there, with `log`, it says how many failed only where that is more than one.
 */
function summarizeTools(tools: readonly ToolNode[], log = false): string {
	let steps = ran(tools);
	let running = steps.filter(tool => isLoading(tool.status));
	let failed = countFailed(tools);
	let done = steps.filter(tool => tool.status === "success" || (tool.status === "error" && kind(tool) === "run"));
	return [
		...phrases(done, ["Edited", "Explored", "Ran", "Used"]),
		...phrases(running, ["Editing", "Exploring", "Running", "Using"]),
		...(failed > (log ? 1 : 0) ? [`${plural(failed, "step")} failed`] : []),
		...stopped(tools),
	].map((part, index) => index && log ? part.charAt(0).toLowerCase() + part.slice(1) : part).join(", ");
}

function countFailed(tools: readonly ToolNode[]): number {
	return ran(tools).filter(tool => tool.status === "error").length;
}

function phrases(tools: readonly ToolNode[], [edit, explore, run, use]: [string, string, string, string]): string[] {
	let counts = countTools(tools);
	let discovery = [
		counts.explore && plural(counts.explore, "file"),
		counts.search && plural(counts.search, "search", "searches"),
		counts.list && plural(counts.list, "list"),
	].filter(Boolean);
	return [
		counts.edit && `${edit} ${plural(counts.edit, "file")}`,
		discovery.length && `${explore} ${discovery.join(", ")}`,
		counts.run && `${run} ${plural(counts.run, "command")}`,
		counts.subagent && `${use} ${plural(counts.subagent, "sub-agent")}`,
		counts.agent && `${use} ${plural(counts.agent, "agent tool")}`,
		counts.tool && `${use} ${plural(counts.tool, "tool")}`,
	].filter(part => typeof part === "string");
}

/** Whether `id` names this step or a permission request about it. */
function isStep(step: { id: string; requests?: Tool.Request[] }, id: string): boolean {
	return step.id === id || !!step.requests?.some(request => request.id === id);
}

/** What became of the permission requests among these tools, such as `1 denied by you`. */
function summarizeAnswers(tools: readonly ToolNode[]): string | undefined {
	let counts = new Map<string, number>();
	for (let { answer } of tools.flatMap(tool => tool.requests ?? [])) {
		counts.set(answer, (counts.get(answer) ?? 0) + 1);
	}
	return [...counts]
		.map(([answer, count]) => `${count} ${answer.charAt(0).toLowerCase()}${answer.slice(1)}`)
		.join(", ") || undefined;
}

/** The steps that are known to have run. One that was stopped may never have begun. */
function ran(tools: readonly ToolNode[]): ToolNode[] {
	return tools.filter(tool => !tool.unrun && tool.status !== "stopped" && tool.status !== "unknown");
}

function stopped(tools: readonly ToolNode[]): string[] {
	let count = tools.filter(tool => !tool.unrun && tool.status === "stopped").length;
	return count ? [`${plural(count, "step")} stopped`] : [];
}

/** How long the work took and how many tool calls ran and were stopped, or that it only asked for permission. */
function summarizeWorkingTools(tools: readonly ToolNode[], start: number, end: number): string {
	let steps = ran(tools).length;
	let cut = stopped(tools);
	if (!steps && !cut.length && tools.some(tool => tool.requests)) return "Asked for permission";
	let seconds = Math.max(0, Math.round(end - start));
	let minutes = Math.floor(seconds / 60);
	let remaining = seconds % 60;
	let duration = seconds === 0
		? "less than a second"
		: minutes === 0
		? plural(seconds, "second")
		: `${plural(minutes, "minute")}${remaining ? ` ${plural(remaining, "second")}` : ""}`;
	return [`Worked for ${duration}`, ...(steps ? [`ran ${plural(steps, "tool call")}`] : []), ...cut].join(", ");
}

function captionTools(tools: readonly ToolNode[]): string | undefined {
	return tools.findLast((tool) => tool.caption)?.caption;
}

function editsFile(tool: ToolNode): boolean {
	return kind(tool) === "edit";
}

/** The files an edit names: each of its `paths`, or else the one it was given. */
function editedPaths(tool: ToolNode): string[] {
	let paths = tool.input?.paths;
	if (Array.isArray(paths)) return paths.filter(path => typeof path === "string");
	return tool.args ? [tool.args] : [];
}

function createsFile(tool: ToolNode): boolean {
	return CREATE_KEYS.has(compact(tool.name));
}

/** Extract a display string from tool arguments. */
function summarizeArgs(args: Record<string, unknown>): string | undefined {
	for (let key of SUMMARY_FIELDS) {
		let value = args[key];
		if (typeof value === "string" && value) return value;
		if (Array.isArray(value)) {
			let text = value.filter(v => typeof v === "string").join(", ");
			if (text) return text;
		}
	}
	return undefined;
}

function compact(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function kind(tool: Pick<ToolNode, "name" | "agent">): ToolKind {
	let name = compact(tool.name);
	if (tool.agent?.kind === "subagent" || SUBAGENT_KEYS.has(name)) return "subagent";
	if (AGENT_KEYS.has(name)) return "agent";
	if (EDIT_KEYS.has(name)) return "edit";
	if (READ_KEYS.has(name)) return "explore";
	if (SEARCH_KEYS.has(name)) return "search";
	if (LIST_KEYS.has(name)) return "list";
	if (RUN_KEYS.has(name)) return "run";
	return "tool";
}

function countTools(tools: readonly ToolNode[]): Record<ToolKind, number> {
	let counts: Record<ToolKind, number> = {
		explore: 0,
		search: 0,
		list: 0,
		run: 0,
		edit: 0,
		subagent: 0,
		agent: 0,
		tool: 0,
	};
	let paths = {
		explore: new Set<string>(),
		edit: new Set<string>(),
	};

	for (let tool of tools) {
		let k = kind(tool);
		counts[k]++;
		if (k === "explore" && tool.args) paths.explore.add(tool.args);
		if (k === "edit") for (let path of editedPaths(tool)) paths.edit.add(path);
	}

	return {
		...counts,
		explore: paths.explore.size || counts.explore,
		edit: paths.edit.size || counts.edit,
	};
}

function plural(count: number, one: string, many = one + "s"): string {
	return `${count} ${count === 1 ? one : many}`;
}

export {
	isStep,
	captionTools,
	countFailed,
	createsFile,
	editedPaths,
	editsFile,
	isLoading,
	kind,
	stepTitle,
	summarizeAnswers,
	summarizeTools,
	summarizeWorkingTools,
	toToolNode,
};
export type { Status, ToolGroup, ToolKind, ToolNode };
