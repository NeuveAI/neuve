import { layout, prepare } from "@chenglou/pretext";

import type { Tool } from "../../types";
import { languages, patchFile } from "../../lib/highlighter";
import { controlHeight } from "../../lib/control-height";
import { isLoading, kind, stepTitle } from "../../lib/tool-summary";
import { width as textWidth } from "../../lib/truncate";
import { CODE_LINE_HEIGHT, SMALL_CODE_FONT, SMALL_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { diff as diffBlock } from "./diff";

const ROW_PAD_X = 8;
const ROW_GAP = 8;
const ICON = 14;
const CHEVRON = 12;
/** Where a step's name starts: the row's end, its icon and their gap. */
const NAME_INDENT = ROW_PAD_X + ICON + ROW_GAP;
/** What a row holds after its name: the chevron with its gap, and the row's end. */
const NAME_END = ROW_GAP + CHEVRON + ROW_PAD_X;
/** The mark of a step that is under way or failed, with its gap. */
const MARK = ROW_GAP + ICON;
const ANSWER_PAD_END = 6;
/** The space an open step leaves round and between what it shows. */
const RESULT_INSET = 8;
const RESULT_PAD_X = 12;
const RESULT_PAD_Y = 8;
const RESULT_MAX_HEIGHT = 320;
const AGENT_PREVIEW_MAX_LINES = 8;
const STEP_FONT = SMALL_CODE_FONT;
const STEP_TEXT = { font: STEP_FONT, lineHeight: `${CODE_LINE_HEIGHT}px` };

/** The height of one step's row, or of the row over a group of them. */
function rowHeight(): number {
	return controlHeight(28);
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
	/** `open` is whether the request's raw input shows. */
	requests?: (Tool.Request & { open: boolean })[];
};

/** The id a request's raw input opens and closes by. */
const detailsId = (tool: string, index: number) => `${tool}:details:${index}`;

/** The row's record: what became of its permission requests, each different answer once, and whether it never ran or was stopped. A refusal says by itself that nothing ran. */
function record(data: ToolData): string {
	let words = (data.requests ?? [])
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

/**
 * The height `text` adds below a row's name, or 0 when it fits beside it. The name keeps at least half
 * of the space the two share. `marks` is how many marks of its state the row ends in,
 * and `whole` puts the text below wherever it would cut the name short.
 */
function belowHeight(text: string, name: string, font: string, width: number, marks: number, whole = false): number {
	if (!text) return 0;
	let room = width - NAME_INDENT - NAME_END - marks * MARK;
	// A name this long fills its half of any row, so the rest of it needs no measuring.
	let named = textWidth(name.slice(0, 200), font);
	if (textWidth(text, SMALL_FONT) + ROW_GAP <= room - (whole ? named : Math.min(named, room / 2))) return 0;
	let below = width - NAME_INDENT - ROW_PAD_X;
	return layout(prepare(text, SMALL_FONT), below, SMALL_LINE_HEIGHT).height + ANSWER_PAD_END;
}

/** The height a step's record adds below its name. */
function recordHeight(data: ToolData, width: number): number {
	return belowHeight(record(data), titleFor(data), STEP_FONT, width, mark(data) ? 1 : 0);
}

/** What an open step shows of its output: its height, whether the rest of it is cut off, and its diff. */
function resultFrame(data: ToolData, resultExpanded: boolean, width: number) {
	let preview = agentPreview(data);
	let text = (value: string) => value.split("\n").length * CODE_LINE_HEIGHT + RESULT_PAD_Y * 2;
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

/** A step's name on one line, with `lineBreak` where the text it was given breaks. */
function titleFor(data: ToolData, lineBreak = " ↵ "): string {
	if (isSubagent(data)) {
		return `Sub-agent: ${data.agent?.display ?? data.agent?.name ?? data.args ?? "sub-agent"}`;
	}
	let args = data.args?.trim().replaceAll("\n", lineBreak);
	return stepTitle(data, args && isRead(data) ? basename(args) : args);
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
	belowHeight,
	detailsId,
	isSubagent,
	language,
	mark,
	NAME_INDENT,
	record,
	recordHeight,
	RESULT_INSET,
	RESULT_PAD_X,
	RESULT_PAD_Y,
	resultFrame,
	ROW_GAP,
	ROW_PAD_X,
	rowHeight,
	STEP_TEXT,
	titleFor,
	type ToolData,
};
