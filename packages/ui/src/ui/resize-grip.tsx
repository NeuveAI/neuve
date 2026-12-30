import { bindDrag } from "@ui-sdk/core";
import { type ComponentProps, type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";

import { cn } from "../lib/utils";
import "./resize-grip.css";

type Axis = "col" | "row";

/** What a grip resizes, measured in pixels when a drag starts or a key is pressed. */
export type Resizing = {
	value: number;
	min: number;
	max: number;
	/** Draws a size during a drag. Called with the starting `value` when the drag is cancelled. */
	show: (value: number) => void;
	/** Keeps the size a drag ended on or a key chose. */
	keep: (value: number) => void;
};

type Props = Omit<ComponentProps<"div">, "role" | "tabIndex" | "onPointerDown" | "onKeyDown"> & {
	/** `col` moves left and right, `row` up and down. */
	axis: Axis;
	/** Measures what the grip resizes. Nothing moves when it returns `undefined`. */
	measure: () => Resizing | undefined;
};

function clamp(value: number, item: Resizing) {
	return Math.min(item.max, Math.max(item.min, value));
}

function cursor(axis: Axis, value: number, item: Resizing) {
	if (item.max - item.min < 1) return "not-allowed";
	if (value - item.min < 0.5) return axis === "col" ? "e-resize" : "s-resize";
	if (item.max - value < 0.5) return axis === "col" ? "w-resize" : "n-resize";
	return `${axis}-resize`;
}

/**
 * The line between two regions that a person drags to resize them. Escape cancels a drag. Arrows
 * move it 16px (64px with Shift); Home and End go to its limits, like a window splitter.
 */
function ResizeGrip({ axis, measure, className, ...props }: Props) {
	const release = useRef<(() => void) | undefined>(undefined);

	useEffect(() => () => release.current?.(), []);

	function drag(event: PointerEvent<HTMLDivElement>) {
		if (event.button !== 0 || !event.isPrimary) return;
		const item = measure();
		if (!item) return;
		event.preventDefault();
		event.stopPropagation();
		release.current?.();

		const root = document.documentElement;
		const start = axis === "col" ? event.clientX : event.clientY;
		let value = item.value;

		const paint = () => root.style.setProperty("--resize-cursor", cursor(axis, value, item));

		const stop = bindDrag(event.currentTarget, event.nativeEvent, {
			cancelOnEscape: true,
			onMove: ({ x, y }) => {
				value = clamp(item.value + (axis === "col" ? x : y) - start, item);
				item.show(value);
				paint();
			},
			onEnd: (_, cancelled) => {
				release.current?.();
				if (cancelled) item.show(item.value);
				else if (value !== item.value) item.keep(value);
			},
		});
		release.current = () => {
			release.current = undefined;
			stop();
			root.style.removeProperty("--resize-cursor");
		};
		paint();
	}

	function nudge(event: KeyboardEvent<HTMLDivElement>) {
		const back = axis === "col" ? "ArrowLeft" : "ArrowUp";
		const ahead = axis === "col" ? "ArrowRight" : "ArrowDown";
		if (![back, ahead, "Home", "End"].includes(event.key)) return;
		const item = measure();
		if (!item) return;

		event.preventDefault();
		const step = event.shiftKey ? 64 : 16;
		const value = event.key === "Home"
			? item.min
			: event.key === "End"
			? item.max
			: item.value + (event.key === ahead ? step : -step);
		const next = clamp(value, item);
		if (next !== item.value) item.keep(next);
	}

	return (
		<div
			role="separator"
			tabIndex={0}
			aria-orientation={axis === "col" ? "vertical" : "horizontal"}
			data-slot="resize-grip"
			className={cn(
				"touch-none rounded-md select-none [--focus-offset:-2px]",
				"before:absolute before:bg-border before:transition-colors before:duration-150 hover:before:bg-primary focus-visible:before:bg-primary active:before:bg-primary",
				axis === "col"
					? "w-3 cursor-col-resize before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 hover:before:w-0.5 focus-visible:before:w-0.5 active:before:w-0.5"
					: "h-3 cursor-row-resize before:inset-x-0 before:top-1/2 before:h-px before:-translate-y-1/2 hover:before:h-0.5 focus-visible:before:h-0.5 active:before:h-0.5",
				className,
			)}
			{...props}
			onPointerDown={drag}
			onKeyDown={nudge}
		/>
	);
}

export { ResizeGrip };
