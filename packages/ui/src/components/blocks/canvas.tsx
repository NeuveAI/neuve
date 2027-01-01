import type { Block } from "../../lib/block";
import type { CanvasCardView } from "../../types";
import { CanvasCard, canvasCardHeight } from "../requests/canvas";
import { cardWidth } from "../requests/card";
import type { Fold } from "../requests/folding-card";

/** A live canvas's card under the turn whose call made it. */
export function canvasCard(view: CanvasCardView, fold: Fold): Block {
	return {
		key: fold.key,
		measure: (width) => ({ height: canvasCardHeight(view, width, fold.open), fit: cardWidth(width) }),
		render: (width) => <CanvasCard view={view} width={width} fold={fold} />,
	};
}
