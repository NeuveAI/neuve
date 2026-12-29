import type { Block } from "../../lib/block";
import type { CanvasCardView } from "../../types";
import { CanvasCard, canvasCardHeight } from "../requests/canvas";
import { planCardWidth } from "../requests/plan";

/** A live canvas's card under the turn whose call made it. */
export function canvasCard(view: CanvasCardView): Block {
	return {
		key: `canvas-card:${view.canvas}`,
		measure: (width) => ({ height: canvasCardHeight(), fit: planCardWidth(width) }),
		render: (width) => <CanvasCard view={view} width={width} />,
	};
}
