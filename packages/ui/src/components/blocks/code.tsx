import { measureNaturalWidth, prepareWithSegments } from "@chenglou/pretext";

import type { Block } from "../../lib/block";

import { CodeView } from "./code-view";
import { BOX_MARGIN, CODE_FONT, CODE_LINE_HEIGHT } from "./constants";

const BORDER = 1;
const PAD_X = 12;
const PAD_TOP = 8;
const PAD_END = 10;
const LABEL = 24;

/** Fenced code block with syntax label. */
function code(source: string, language?: string, streaming = false): Block {
	let lines = source.replaceAll("\t", "    ").split("\n");
	let height = lines.length * CODE_LINE_HEIGHT + PAD_TOP + PAD_END + BORDER * 2 + (language ? LABEL : 0);
	let longest = lines.reduce((a, b) => b.length > a.length ? b : a);
	let natural = Math.ceil(measureNaturalWidth(prepareWithSegments(longest, CODE_FONT, { whiteSpace: "pre-wrap" }))) + (PAD_X + BORDER) * 2;
	let block: Block & { streaming: boolean } = {
		streaming,

		measure(width) {
			return { height: height + BOX_MARGIN * 2, fit: Math.min(natural, width) };
		},
		render() {
			return (
				<CodeView
					source={source}
					language={language}
					streaming={block.streaming}
					height={height}
				/>
			);
		},
	};

	return block;
}

export { code };
