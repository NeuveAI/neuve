import type { Block } from "../../lib/block";
import { textWidth } from "../requests/card";

import { FileView } from "./file-view";
import { FILE_HEIGHT } from "./constants";

/** The narrowest a file's row gets, and what is beside the name in it. */
const MIN = 220;
const AROUND = 56;

/** File attachment block with fixed height; one carrying its contents opens them. */
function file(name: string, text?: string): Block {
	let natural = Math.max(MIN, Math.ceil(textWidth(name, 14)) + AROUND);
	return {
		pad: [4, 5],
		measure(width) {
			return { height: FILE_HEIGHT, fit: Math.min(width, natural) };
		},
		render() {
			return <FileView name={name} text={text} />;
		},
	};
}

export { file };
