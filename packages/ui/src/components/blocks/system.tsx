import type { Block } from "../../lib/block";
import { controlHeight } from "../../lib/control-height";
import { SYSTEM_HEIGHT } from "./constants";
import { ReviewNewCommitsLine } from "./review-row";
import { SystemLine, Text } from "./system-view";

/** System rows are a single fixed-height line that always fills available width. */
function systemMeasure(width: number) {
	return { height: SYSTEM_HEIGHT, fit: width };
}

/** The reviewed branch moved after a Neuve review was admitted; offers a new review. */
function reviewNewCommits(review: string, branch: string, head: string, label: string): Block {
	return {
		measure: (width) => ({ height: controlHeight(SYSTEM_HEIGHT), fit: width }),
		render: () => <ReviewNewCommitsLine review={review} branch={branch} head={head} label={label} />,
	};
}

/** The host told the agent that a review it was asked to report on has finished or stopped. */
function reviewTold(phase: "finished" | "stopped" | null): Block {
	return {
		measure: systemMeasure,
		render: () => (
			<SystemLine className="text-muted-foreground">
				<Text>Told the agent the review {phase ?? "ended"}</Text>
			</SystemLine>
		),
	};
}

export { reviewNewCommits, reviewTold };
