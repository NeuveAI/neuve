import { useCallback, useEffect, useRef } from "react";

import * as Split from "@ace/split-tabs";
import { media, type Resizing, useMedia } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

type Box = {
	width: number;
	height: number;
};

export function useResize(
	api: Split.Api,
	state: Split.State,
	min?: Split.Min,
) {
	const grid = useRef<HTMLDivElement | null>(null);
	const [node, setNode] = useLocalAtom<HTMLDivElement | null>(() => null);
	const [box, setBox] = useLocalAtom<Box>(() => ({ width: 0, height: 0 }));
	const desktop = useMedia(media.md);
	const fit = box.width === 0 || box.height === 0
		|| Split.fits(state, { width: box.width, height: box.height, min });
	const flat = !desktop || !fit;
	const view = Split.view(state, { width: box.width, height: box.height, min, flat });
	const grips = flat ? [] : Split.handles(view);
	const css = Split.style(view);

	const ref = useCallback((node: HTMLDivElement | null) => {
		grid.current = node;
		setNode(node);
	}, []);

	function apply(state: Split.State, axis?: Split.Axis) {
		const node = grid.current;
		if (!node) return;

		const css = Split.style(state);
		if (axis !== "row") {
			const frame = node.parentElement;
			if (frame) frame.style.gridTemplateColumns = css.gridTemplateColumns;
		}
		if (axis !== "col") node.style.gridTemplateRows = css.gridTemplateRows;
	}

	useEffect(() => {
		if (!node) return;

		const observer = new ResizeObserver(([entry]) => {
			const { height, width } = entry.contentRect;
			setBox(prev => prev.width === width && prev.height === height ? prev : { width, height });
		});
		observer.observe(node);
		return () => {
			observer.disconnect();
		};
	}, [node]);

	/** A grip's place and limits in pixels. A drag writes the grid's lines itself, so React renders only what is kept. */
	function measure({ axis, line, ratio }: Split.Handle): Resizing | undefined {
		const rect = grid.current?.getBoundingClientRect();
		if (!rect) return;

		const size = axis === "col" ? rect.width : rect.height;
		const limit = Split.bounds(view, { axis, line, ratio, size, min });
		if (!limit) return;

		return {
			value: ratio * size,
			min: limit.min * size,
			max: limit.max * size,
			show: value => apply(Split.resize(view, { axis, line, ratio: value / size, size, min }), axis),
			keep: value => api.resize({ axis, line, ratio: value / size, size }),
		};
	}

	return {
		view,
		css,
		grips,
		grid: ref,
		flat,
		desktop,
		box,
		measure,
	};
}
