import { layoutWithLines, prepareWithSegments } from "@chenglou/pretext";
import { Fragment } from "react";

import type { Block } from "../../lib/block";
import { cn } from "../../lib/utils";
import { CARD } from "../requests/card";
import { CODE_FONT, CODE_LINE_HEIGHT } from "./constants";
import { image as imageBlock } from "./image";
import { Wrap } from "./text";
import { answersHeight, detailsId, RESULT_PAD_X, RESULT_PAD_Y, resultFrame, ROW_HEIGHT, type ToolData } from "./tool-layout";
import { ToolRequestDetails, ToolView } from "./tool-view";

/** Tool call block. Fixed height when collapsed, expands to show result. */
function tool(data: ToolData, expanded = false, resultExpanded = false, settling = false): Block {
	let images = expanded || settling ? imageResult(data) : undefined;
	let requests = expanded || settling ? requestText(data) : undefined;
	return {
		key: `tool:${data.id}`,
		measure(width) {
			let result = resultFrame(data, expanded, resultExpanded, width);
			let h = ROW_HEIGHT + answersHeight(data, width);
			if (expanded && result.height > 0) h += result.height;
			if (expanded && requests) h += requests.measure(width).height;
			if (expanded && images) h += images.measure(width).height;
			return { height: h, fit: width };
		},
		render(width) {
			let result = resultFrame(data, expanded, resultExpanded, width);
			return (
				<ToolView
					data={data}
					expanded={expanded}
					settling={settling}
					height={result.height}
					clipped={result.clipped}
					diff={result.diff}
					images={images}
					requests={requests}
					width={width}
				/>
			);
		},
	};
}

/** Each permission request about the call, its raw input under "Details". */
function requestText(data: ToolData): Block | undefined {
	if (!data.requests?.length) return;
	let blocks = data.requests.map(({ text, details, open }) => {
		let shown = wrapped(text);
		let raw = open ? wrapped(details) : undefined;
		let height = (width: number) =>
			shown.measure(width).height + CODE_LINE_HEIGHT + CARD.detailsLine
			+ (raw ? CARD.detailsGap + raw.measure(width).height : 0) + RESULT_PAD_Y * 2 + 1;
		return { shown, raw, height };
	});
	let last = !data.result && !data.images?.length;
	return {
		measure: (width) => ({ height: blocks.reduce((sum, { height }) => sum + height(width), 0), fit: width }),
		render: (width) =>
			blocks.map(({ shown, raw, height }, index) => (
				<div
					key={index}
					className={cn(
						"content box-border overflow-hidden border-x border-b border-border bg-code text-foreground",
						last && index === blocks.length - 1 && "rounded-b-md",
					)}
					style={{ blockSize: height(width), padding: `${RESULT_PAD_Y}px ${RESULT_PAD_X}px` }}
				>
					{shown.render(width)}
					<div style={{ marginBlockStart: CODE_LINE_HEIGHT }}>
						<ToolRequestDetails id={detailsId(data.id, index)} open={!!raw}>
							{raw?.render(width)}
						</ToolRequestDetails>
					</div>
				</div>
			)),
	};
}

/** Plain text broken where it was measured to break; copying it leaves those breaks out. */
function wrapped(text: string): Block {
	let prepared = prepareWithSegments(text, CODE_FONT, { whiteSpace: "pre-wrap" });
	let wrap = (width: number) => layoutWithLines(prepared, width - RESULT_PAD_X * 2 - 2, CODE_LINE_HEIGHT);
	return {
		measure: (width) => ({ height: wrap(width).height, fit: width }),
		render(width) {
			let at = 0;
			return (
				<div style={{ font: CODE_FONT, lineHeight: `${CODE_LINE_HEIGHT}px`, whiteSpace: "pre" }}>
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

function imageResult(data: ToolData): Block | undefined {
	if (!data.images?.length) return;
	let blocks = data.images.map((src, index) => ({
		key: `${data.id}:${index}`,
		// A tool image on another origin is the host's, which allows this page to read it (CORS).
		block: imageBlock(src, 0, 0, `Image returned by ${data.name}`, "contain", /^https?:\/\//.test(src)),
	}));
	let inner = (width: number) => Math.max(0, width - RESULT_PAD_X * 2 - 2);
	let measure = (width: number) => ({
		height: blocks.reduce((sum, { block }) => sum + block.measure(inner(width)).height, 0)
			+ RESULT_PAD_Y * (blocks.length + 1) + 1,
		fit: width,
	});
	return {
		measure,
		render(width) {
			return (
				<div
					className="box-border flex flex-col rounded-b-md overflow-hidden border-x border-b border-border bg-code contain-content"
					style={{
						blockSize: measure(width).height,
						padding: `${RESULT_PAD_Y}px ${RESULT_PAD_X}px`,
						gap: RESULT_PAD_Y,
					}}
				>
					{blocks.map(({ key, block }) => <div key={key}>{block.render(inner(width))}</div>)}
				</div>
			);
		},
	};
}

export { tool };
export type { ToolData } from "./tool-layout";
