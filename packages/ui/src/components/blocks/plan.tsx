import type { Block } from "../../lib/block";
import type { PlanCardView } from "../../types";
import { cardWidth } from "../requests/card";
import { PlanCard, planCardHeight } from "../requests/plan";

/** A plan's card under the turn whose call last wrote it; its height follows its state and width. */
function planCard(view: PlanCardView): Block {
	return {
		key: `plan-card:${view.plan}`,
		measure: (width) => ({ height: planCardHeight(view, width), fit: cardWidth(width) }),
		render: (width) => <PlanCard view={view} width={width} />,
	};
}

export { planCard };
