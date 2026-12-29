import type { Block } from "../../lib/block";
import type { CanvasCardView } from "../../types";
import { CanvasCard, canvasCardHeight } from "../requests/canvas";
import { cardWidth } from "../requests/card";

/** A live canvas's card under the turn whose call made it. */
export function canvasCard(view: CanvasCardView): Block {
	return {
		key: `canvas-card:${view.canvas}`,
		measure: (width) => ({ height: canvasCardHeight(), fit: cardWidth(width) }),
		render: (width) => <CanvasCard view={view} width={width} />,
	};
}
