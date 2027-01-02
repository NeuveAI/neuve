import type { Block } from "../../lib/block";
import type { ReviewCardView } from "../../types";
import type { Fold } from "../requests/folding-card";
import { ReviewCard, reviewCardPlan } from "../requests/review";

/** A Neuve review card under the turn that started it; its height follows its state and whether it is open. */
function reviewCard(view: ReviewCardView, fold: Fold): Block {
	return {
		// One component per start call, so its live status region announces each change.
		key: fold.key,
		measure: (available) => {
			const { height, width } = reviewCardPlan(view, available, fold.open);
			return { height, fit: width };
		},
		render: (width) => <ReviewCard view={view} width={width} fold={fold} />,
	};
}

export { reviewCard };
