import { layout, prepare } from "@chenglou/pretext";

import type { Tool } from "../../types";
import { languages, patchFile } from "../../lib/highlighter";
import { width as textWidth } from "../../lib/truncate";
import { SMALL_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { diff as diffBlock } from "./diff";
import { fonts as blockFonts } from "./parse";

const ROW_HEIGHT = 26;
const BORDER = 1;
/** Where a row's name starts: its border, padding, icon and gap. */
const NAME_INDENT = 29;
/** What a row holds beside its name: the chevron, the answer's gap and the row's end. */
const NAME_END = 39;
const ERROR_MARK = 20;
const ANSWER_PAD_END = 4;
const RESULT_PAD_X = 16;
const RESULT_PAD_Y = 10;
const RESULT_MAX_HEIGHT = 320;
const AGENT_PREVIEW_MAX_LINES = 8;
const toolTextFonts = blockFonts();
const TOOL_TEXT_FONT = { font: toolTextFonts.font, lineHeight: `${toolTextFonts.lineHeight}px` };

type Status = Tool["status"] | "running";

type ToolData = {
	id: string;
	name: string;
	status: Status;
	agent?: Tool["agent"];
	args?: string;
	result?: string;
	images?: string[];
	/** `open` is whether the request's raw input shows. */
	requests?: (Tool.Request & { open: boolean })[];
};

/** The id a request's raw input opens and closes by. */
const detailsId = (tool: string, index: number) => `${tool}:details:${index}`;

/** The row's words for what became of its permission requests, each different answer once. */
function answers(data: ToolData): string {
	let words = (data.requests ?? [])
		.map(({ answer, why, at }) => [why ? `${answer}: ${why}` : answer, at].filter(Boolean).join(", "));
	return [...new Set(words)].join(" · ");
}

/**
 * The height the answers add below the row's name, or 0 when they fit beside it. The name keeps at
 * least half of the space the two share.
 */
function answersHeight(data: ToolData, width: number): number {
	let text = answers(data);
	if (!text) return 0;
	let room = width - NAME_INDENT - NAME_END - (failed(data) ? ERROR_MARK : 0);
	// A name this long fills its half of any row, so the rest of it needs no measuring.
	let name = textWidth(titleFor(data).slice(0, 200), toolTextFonts.font);
	return heightBelow(text, room - Math.min(name, room / 2), width - NAME_INDENT - RESULT_PAD_X);
}

/** The height small text adds on lines of its own, `below` wide, or 0 when it fits the space `beside` a label. */
function heightBelow(text: string, beside: number, below: number): number {
	if (textWidth(text, SMALL_FONT) <= beside) return 0;
	return layout(prepare(text, SMALL_FONT), below, SMALL_LINE_HEIGHT).height + ANSWER_PAD_END;
}

function failed(data: ToolData): boolean {
	return data.status === "error" || data.agent?.status === "error";
}

/** Tool names whose result is a verbatim file body and should be highlighted
 *  by the file's extension. Normalized via `normalize()` so PascalCase,
 *  snake_case, and kebab-case spellings all collapse to the same key. */
const READ = new Set([
	"cat",
	"notebookread",
	"open",
	"read",
	"readfile",
	"view",
	"viewfile",
	"viewrange",
]);

function normalize(name: string) {
	return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function resultFrame(
	data: ToolData,
	expanded: boolean,
	resultExpanded: boolean,
	width: number,
) {
	if (!expanded) return { clipped: false, height: 0 };

	let preview = agentPreview(data);
	if (preview) {
		let lines = preview.split("\n").length;
		return { clipped: false, height: lines * toolTextFonts.lineHeight + RESULT_PAD_Y * 2 + BORDER };
	}

	if (!data.result) return { clipped: false, height: 0 };
	let file = patchFile(data.result);
	if (file) {
		let diff = diffBlock(data.result, false, file);
		return { clipped: false, diff, height: diff.measure(width).height };
	}

	let lines = data.result.split("\n").length;
	let full = lines * SMALL_LINE_HEIGHT + RESULT_PAD_Y * 2 + BORDER;
	let clipped = isRead(data.name) && full > RESULT_MAX_HEIGHT && !resultExpanded;
	return { clipped, height: clipped ? RESULT_MAX_HEIGHT : full };
}

function loadingStatus(status: Status) {
	return status === "pending" || status === "start" || status === "running";
}

/** A row's name and what it was given, on one line, with `lineBreak` where the text breaks. */
function titleFor(data: ToolData, lineBreak = " ↵ "): string {
	if (isSubagent(data)) {
		let name = data.agent?.display ?? data.agent?.name ?? data.args ?? "sub-agent";
		return `Sub-agent: ${name}`;
	}

	if (!data.args) return data.name;
	let name = normalize(data.name);
	if (READ.has(name)) return `${data.name} ${basename(data.args)}`;
	return `${data.name} ${data.args.trim().replaceAll("\n", lineBreak)}`;
}

function basename(path: string): string {
	let clean = path.replaceAll("\\", "/");
	return clean.slice(clean.lastIndexOf("/") + 1) || path;
}

function language(data: ToolData) {
	if (/^---\s|\ndiff --git\s|\n@@\s/.test(data.result || "")) return "diff";
	if (!isRead(data.name)) return undefined;
	let ext = data.args?.match(/\.([a-z0-9]+)(?=$|[\s"'`):])/i)?.[1]?.toLowerCase();
	return ext ? languages.get(ext) : undefined;
}

function isRead(name: string) {
	return READ.has(normalize(name));
}

function isSubagent(data: ToolData) {
	return data.agent?.kind === "subagent" || normalize(data.name) === "task";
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
	answers,
	answersHeight,
	detailsId,
	failed,
	heightBelow,
	isSubagent,
	language,
	loadingStatus,
	NAME_INDENT,
	RESULT_PAD_X,
	RESULT_PAD_Y,
	resultFrame,
	ROW_HEIGHT,
	titleFor,
	TOOL_TEXT_FONT,
	type ToolData,
};
