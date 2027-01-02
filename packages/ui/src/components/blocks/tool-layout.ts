import { layout, prepare } from "@chenglou/pretext";

import type { Tool } from "../../types";
import { languages, patchFile } from "../../lib/highlighter";
import { controlHeight } from "../../lib/control-height";
import { isLoading, kind, stepTitle } from "../../lib/tool-summary";
import { width as textWidth } from "../../lib/truncate";
import { visible } from "../../lib/visible";
import { FONT, LINE_HEIGHT, MONO, SMALL_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { diff as diffBlock } from "./diff";

/** A step's measures in px: its row, and the space round its output. */
const CHAT = { row: 26, padX: 7, gap: 6, icon: 16, font: FONT, line: LINE_HEIGHT, resultX: 16, resultY: 10 };
/** The same under a group's row in a log, whose steps are set in the code font. */
const LOG: typeof CHAT = { row: 26, padX: 8, gap: 8, icon: 14, font: `12.5px ${MONO}`, line: SMALL_LINE_HEIGHT, resultX: 12, resultY: 8 };
/** The same of each row of a log: a group's, what is written, and a step that stands alone. */
const LOG_ROW: typeof CHAT = { ...LOG, row: 34, padX: 10, gap: 10, icon: 16 };
const CHEVRON = 12;
/** The mark of a step that failed. */
const MARK = 14;
const ANSWER_PAD_END = 6;
/** The line round what an open step shows, and between its parts. */
const RESULT_BORDER = 1;
const RESULT_MAX_HEIGHT = 320;
const AGENT_PREVIEW_MAX_LINES = 8;

const stepStyle = (data: Pick<ToolData, "log">) => data.log === "row" ? LOG_ROW : data.log ? LOG : CHAT;

/** Where a step's name starts: the row's end, its icon and their gap. */
function nameIndent(data: Pick<ToolData, "log">): number {
	let { padX, gap, icon } = stepStyle(data);
	return padX + icon + gap;
}

/** The height of one step's row. */
function rowHeight(data: Pick<ToolData, "log">): number {
	return controlHeight(stepStyle(data).row);
}

type Status = Tool["status"] | "running";

type ToolData = {
	id: string;
	name: string;
	status: Status;
	agent?: Tool["agent"];
	args?: string;
	result?: string;
	images?: string[];
	/** When its result was stored, as text ready to show. */
	at?: string;
	/** Nothing ran: it was refused or cut off before it began, or it is only a permission request. */
	unrun?: boolean;
	/** In a log, whether it is a row by itself or a step under a group's row. */
	log?: "row" | "step";
	/** `open` is whether the request's raw input shows. */
	requests?: (Tool.Request & { open: boolean })[];
};

/** The id a request's raw input opens and closes by. */
const detailsId = (tool: string, index: number) => `${tool}:details:${index}`;

/** The row's record: what became of its permission requests, each different answer once, and whether it never ran or was stopped. A refusal says by itself that nothing ran, and its group says that one waits. */
function record(data: ToolData): string {
	let words = (data.requests ?? [])
		.filter(({ waiting }) => !waiting)
		.map(({ answer, why, at }) => [why ? `${answer}: ${why}` : answer, at].filter(Boolean).join(", "));
	if (data.status === "stopped") words.push(data.unrun ? "Not run" : "Stopped");
	else if (data.unrun && data.status !== "success" && (data.requests ?? []).every(({ allowed }) => allowed)) words.push("Not run");
	return [...new Set(words)].join(" · ");
}

/** What the row says of a step under way or failed, beside a mark. Any other step's words say it. */
function mark(data: ToolData): "Running" | "Failed" | undefined {
	if (data.unrun || data.status === "stopped") return undefined;
	if (data.status === "error" || data.agent?.status === "error") return "Failed";
	return isLoading(data.status) || data.agent?.status === "pending" || data.agent?.status === "running" ? "Running" : undefined;
}

/** The height a step's record adds below its name, or 0 where it fits beside it. The name keeps at least half of the space the two share. */
function recordHeight(data: ToolData, width: number): number {
	let text = record(data);
	if (!text) return 0;
	let { padX, gap, font } = stepStyle(data);
	let room = width - nameIndent(data) - gap - CHEVRON - padX - (mark(data) === "Failed" ? gap + MARK : 0);
	// A name this long fills its half of any row, so the rest of it needs no measuring.
	let named = textWidth(titleFor(data).slice(0, 200), font);
	if (textWidth(text, `500 ${SMALL_FONT}`) + gap <= room - Math.min(named, room / 2)) return 0;
	return layout(prepare(text, `500 ${SMALL_FONT}`), width - nameIndent(data) - padX, SMALL_LINE_HEIGHT).height + ANSWER_PAD_END;
}

/** What an open step shows of its output: its height, whether the rest of it is cut off, and its diff. */
function resultFrame(data: ToolData, resultExpanded: boolean, width: number) {
	let preview = agentPreview(data);
	let text = (value: string) => value.split("\n").length * SMALL_LINE_HEIGHT + stepStyle(data).resultY * 2;
	if (preview) return { clipped: false, height: text(preview) };
	let result = data.result ?? "";
	let file = patchFile(result);
	if (file) {
		let diff = diffBlock(result, false, file);
		return { clipped: false, diff, height: diff.measure(width).height };
	}
	let full = text(result);
	let clipped = isRead(data) && full > RESULT_MAX_HEIGHT && !resultExpanded;
	return { clipped, height: clipped ? RESULT_MAX_HEIGHT : full };
}

/** A step's name on one line, with its hidden characters made visible and `lineBreak` where the text it was given breaks. */
function titleFor(data: ToolData, lineBreak = " ↵ "): string {
	if (isSubagent(data)) {
		return visible(`Sub-agent: ${data.agent?.display ?? data.agent?.name ?? data.args ?? "sub-agent"}`);
	}
	let args = data.args?.trim().replaceAll("\n", lineBreak);
	return visible(stepTitle(data, args && isRead(data) ? basename(args) : args));
}

function basename(path: string): string {
	let clean = path.replaceAll("\\", "/");
	return clean.slice(clean.lastIndexOf("/") + 1) || path;
}

function language(data: ToolData) {
	if (/^---\s|\ndiff --git\s|\n@@\s/.test(data.result || "")) return "diff";
	if (!isRead(data)) return undefined;
	let ext = data.args?.match(/\.([a-z0-9]+)(?=$|[\s"'`):])/i)?.[1]?.toLowerCase();
	return ext ? languages.get(ext) : undefined;
}

/** Whether the result is a file's own text, which is drawn in the file's language. */
function isRead(data: ToolData) {
	return kind(data) === "explore";
}

function isSubagent(data: ToolData) {
	return kind(data) === "subagent";
}

function agentPreview(data: ToolData) {
	let text = data.agent?.error || data.agent?.preview;
	if (!text?.trim()) return undefined;

	let lines = text.trimEnd().split("\n");
	if (lines.length <= AGENT_PREVIEW_MAX_LINES) return lines.join("\n");
	return ["…", ...lines.slice(-AGENT_PREVIEW_MAX_LINES)].join("\n");
}

export {
	agentPreview,
	detailsId,
	isSubagent,
	language,
	LOG_ROW,
	mark,
	nameIndent,
	record,
	recordHeight,
	RESULT_BORDER,
	resultFrame,
	rowHeight,
	stepStyle,
	titleFor,
	type ToolData,
};
