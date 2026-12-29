import { layoutWithLines, prepareWithSegments } from "@chenglou/pretext";
import { Fragment } from "react";

import type { Block } from "../../lib/block";
import { CARD, detailsLine } from "../requests/card";
import { CODE_LINE_HEIGHT, SMALL_CODE_FONT, SMALL_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { image as imageBlock } from "./image";
import { Wrap } from "./text";
import { agentPreview, detailsId, mark, recordHeight, RESULT_INSET, RESULT_PAD_X, RESULT_PAD_Y, resultFrame, rowHeight, type ToolData } from "./tool-layout";
import { ToolRequestDetails, ToolResult, ToolView } from "./tool-view";

/** One step the agent took: its row, and under it when `expanded` the requests about it and what it gave back. */
function tool(data: ToolData, expanded = false, resultExpanded = false): Block {
	let parts = expanded ? [...requestText(data), resultBlock(data, resultExpanded), ...imageResult(data), storedAt(data)].filter(part => !!part) : [];
	let measure = (width: number) => {
		let inner = width - RESULT_INSET * 2;
		let open = parts.reduce((sum, part) => sum + part.measure(inner).height + RESULT_INSET, 0);
		return { height: rowHeight() + recordHeight(data, width) + open, fit: width };
	};
	return {
		key: `tool:${data.id}`,
		measure,
		render: (width) => (
			<ToolView data={data} expanded={expanded} parts={parts} height={measure(width).height} width={width} />
		),
	};
}

function resultBlock(data: ToolData, resultExpanded: boolean): Block | undefined {
	if (!agentPreview(data) && !data.result) return;
	let frame = (width: number) => resultFrame(data, resultExpanded, width);
	return {
		measure: (width) => ({ height: frame(width).height, fit: width }),
		render(width) {
			let { height, clipped, diff } = frame(width);
			return diff ? diff.render(width) : <ToolResult data={data} height={height} clipped={clipped} />;
		},
	};
}

/** When the step ended, and how. A refused one says so on its row, with the time of the answer. */
function storedAt(data: ToolData): Block | undefined {
	if (!data.at || data.unrun) return;
	return {
		measure: (width) => ({ height: SMALL_LINE_HEIGHT, fit: width }),
		render: () => (
			<p
				className="truncate text-muted-foreground"
				style={{ font: SMALL_FONT, lineHeight: `${SMALL_LINE_HEIGHT}px`, paddingInline: RESULT_PAD_X }}
			>
				{mark(data) === "Failed" ? "Failed" : data.status === "stopped" ? "Stopped" : "Finished"}, {data.at}
			</p>
		),
	};
}

/** Each permission request about the step, its raw input under "Details". */
function requestText(data: ToolData): Block[] {
	return (data.requests ?? []).map(({ text, details, open }, index) => {
		let shown = wrapped(text);
		let raw = open ? wrapped(details) : undefined;
		let height = (width: number) =>
			shown.measure(width).height + CODE_LINE_HEIGHT + detailsLine()
			+ (raw ? CARD.detailsGap + raw.measure(width).height : 0) + RESULT_PAD_Y * 2;
		return {
			measure: (width) => ({ height: height(width), fit: width }),
			render: (width) => (
				<div
					className="content box-border overflow-hidden rounded-md bg-card text-foreground"
					style={{ blockSize: height(width), padding: `${RESULT_PAD_Y}px ${RESULT_PAD_X}px` }}
				>
					{shown.render(width)}
					<div style={{ marginBlockStart: CODE_LINE_HEIGHT }}>
						<ToolRequestDetails id={detailsId(data.id, index)} open={!!raw}>
							{raw?.render(width)}
						</ToolRequestDetails>
					</div>
				</div>
			),
		};
	});
}

/** Plain text broken where it was measured to break; copying it leaves those breaks out. */
function wrapped(text: string): Block {
	let prepared = prepareWithSegments(text, SMALL_CODE_FONT, { whiteSpace: "pre-wrap" });
	let wrap = (width: number) => layoutWithLines(prepared, width - RESULT_PAD_X * 2, CODE_LINE_HEIGHT);
	return {
		measure: (width) => ({ height: wrap(width).height, fit: width }),
		render(width) {
			let at = 0;
			return (
				<div style={{ font: SMALL_CODE_FONT, lineHeight: `${CODE_LINE_HEIGHT}px`, whiteSpace: "pre" }}>
					{wrap(width).lines.map((line, index) => {
						let start = at;
						at += line.text.length;
						let hard = text[at] === "\n";
						if (hard) at++;
						return (
							<Fragment key={index}>
								{text.slice(start, at)}
								{!hard && at < text.length && <Wrap />}
							</Fragment>
						);
					})}
				</div>
			);
		},
	};
}

function imageResult(data: ToolData): Block[] {
	return (data.images ?? []).map(src =>
		// A tool image on another origin is the host's, which allows this page to read it (CORS).
		imageBlock(src, 0, 0, `Image returned by ${data.name}`, "contain", /^https?:\/\//.test(src))
	);
}

export { tool };
export type { ToolData } from "./tool-layout";
