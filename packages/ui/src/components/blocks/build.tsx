import type { Block } from "../../lib/block";
import type { BuildCardView } from "../../types";
import { BuildCard, buildCardHeight } from "../requests/build";
import { cardWidth } from "../requests/card";
import type { Fold } from "../requests/folding-card";

/** A build's card, right after the card of the plan it builds; its height follows its agents and whether it is open. */
export function buildCard(view: BuildCardView, fold: Fold): Block {
	return {
		key: fold.key,
		measure: (width) => ({ height: buildCardHeight(view, width, fold.open), fit: cardWidth(width) }),
		render: (width) => <BuildCard view={view} width={width} fold={fold} />,
	};
}
