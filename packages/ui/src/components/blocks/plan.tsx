import type { Block } from "../../lib/block";
import type { PlanCardView } from "../../types";
import { cardWidth } from "../requests/card";
import type { Fold } from "../requests/folding-card";
import { PlanCard, planCardHeight } from "../requests/plan";

/** A plan's card under the turn whose call last wrote it; its height follows its state, its width and whether it is open. */
function planCard(view: PlanCardView, fold: Fold): Block {
	return {
		key: fold.key,
		measure: (width) => ({ height: planCardHeight(view, width, fold.open), fit: cardWidth(width) }),
		render: (width) => <PlanCard view={view} width={width} fold={fold} />,
	};
}

export { planCard };
