import { layoutWithLines, prepareWithSegments } from "@chenglou/pretext";
import { Fragment } from "react";

import type { Block } from "../../lib/block";
import { CARD, detailsLine } from "../requests/card";
import { SMALL_CODE_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { stepImage } from "./image";
import { Wrap } from "./text";
import { agentPreview, detailsId, recordHeight, RESULT_BORDER, resultFrame, rowHeight, stepStyle, type ToolData } from "./tool-layout";
import { ToolRequestDetails, ToolResult, ToolView } from "./tool-view";

/** The widest a picture a step returned is drawn. */
const IMAGE_MAX = 320;

/** One step the agent took: its row, and under it when `expanded` the requests about it and what it gave back. */
function tool(data: ToolData, expanded = false, resultExpanded = false): Block {
	let parts = expanded ? [...requestText(data), resultBlock(data, resultExpanded), ...imageResult(data)].filter(part => !!part) : [];
	let measure = (width: number) => {
		let inner = width - RESULT_BORDER * 2;
		let open = parts.reduce((sum, part) => sum + part.measure(inner).height + RESULT_BORDER, 0);
		return { height: rowHeight(data) + recordHeight(data, width) + open, fit: width };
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

/** Each permission request about the step, its raw input under "Details". */
function requestText(data: ToolData): Block[] {
	let { resultX, resultY } = stepStyle(data);
	return (data.requests ?? []).map(({ text, details, open }, index) => {
		let shown = wrapped(text, resultX);
		let raw = open ? wrapped(details, resultX) : undefined;
		let height = (width: number) =>
			shown.measure(width).height + SMALL_LINE_HEIGHT + detailsLine()
			+ (raw ? CARD.detailsGap + raw.measure(width).height : 0) + resultY * 2;
		return {
			measure: (width) => ({ height: height(width), fit: width }),
			render: (width) => (
				<div
					className="content box-border overflow-hidden text-foreground"
					style={{ blockSize: height(width), padding: `${resultY}px ${resultX}px` }}
				>
					{shown.render(width)}
					<div style={{ marginBlockStart: SMALL_LINE_HEIGHT }}>
						<ToolRequestDetails id={detailsId(data.id, index)} open={!!raw}>
							{raw?.render(width)}
						</ToolRequestDetails>
					</div>
				</div>
			),
		};
	});
}

/** Plain text inside `pad` at each side, broken where it was measured to break; copying it leaves those breaks out. */
function wrapped(text: string, pad: number): Block {
	let prepared = prepareWithSegments(text, SMALL_CODE_FONT, { whiteSpace: "pre-wrap" });
	let wrap = (width: number) => layoutWithLines(prepared, width - pad * 2, SMALL_LINE_HEIGHT);
	return {
		measure: (width) => ({ height: wrap(width).height, fit: width }),
		render(width) {
			let at = 0;
			return (
				<div style={{ font: SMALL_CODE_FONT, lineHeight: `${SMALL_LINE_HEIGHT}px`, whiteSpace: "pre" }}>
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
	let { resultX, resultY } = stepStyle(data);
	let inner = (width: number) => Math.min(IMAGE_MAX, width - resultX * 2);
	return (data.images ?? []).map(src => {
		let image = stepImage(src, data.name);
		return {
			measure: (width) => ({ height: image.measure(inner(width)).height + resultY * 2, fit: width }),
			render: (width) => <div style={{ padding: `${resultY}px ${resultX}px` }}>{image.render(inner(width))}</div>,
		};
	});
}

export { tool };
export type { ToolData } from "./tool-layout";
