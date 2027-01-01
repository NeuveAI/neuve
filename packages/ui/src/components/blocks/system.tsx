import type { Block } from "../../lib/block";
import { controlHeight } from "../../lib/control-height";
import { textHeight, WrappedText } from "../requests/card";
import { SYSTEM_HEIGHT, SYSTEM_LABEL_INSET } from "./constants";
import { ReviewNewCommitsLine } from "./review-row";

const NOTE_LINE = 16;
const NOTE_PAD_Y = (SYSTEM_HEIGHT - NOTE_LINE) / 2;

/** The reviewed branch moved after a Neuve review was admitted; offers a new review. */
function reviewNewCommits(review: string, branch: string, head: string, label: string): Block {
	return {
		measure: (width) => ({ height: controlHeight(SYSTEM_HEIGHT), fit: width }),
		render: () => <ReviewNewCommitsLine review={review} branch={branch} head={head} label={label} />,
	};
}

/** What happened, in a sentence that wraps. */
function note(text: string): Block {
	return {
		measure: (width) => ({ height: textHeight(text, 12, NOTE_LINE, width - SYSTEM_LABEL_INSET) + NOTE_PAD_Y * 2, fit: width }),
		render: () => (
			<p className="text-[12px]/[16px] text-muted-foreground" style={{ paddingBlock: NOTE_PAD_Y, paddingInlineStart: SYSTEM_LABEL_INSET }}>
				<WrappedText>{text}</WrappedText>
			</p>
		),
	};
}

export { note, reviewNewCommits };
