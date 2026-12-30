import type { ComponentProps } from "react";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";

import { cn } from "../lib/utils";

/** One choice of a few, all in view. Name it with `aria-label` or `aria-labelledby`. */
function Segmented<T extends string>({ options, onValueChange, className, ...props }:
	& Omit<ComponentProps<typeof SegmentedControl<T>>, "children" | "onValueChange">
	& { options: { value: T; label: string }[]; onValueChange: (value: T) => void })
{
	return (
		<SegmentedControl
			// `relative` holds the hidden radio the SDK sets beside each option.
			className={cn("relative inline-flex w-fit min-h-7 flex-wrap rounded-md bg-muted p-0.5", className)}
			onValueChange={(value) => value !== null && onValueChange(value)}
			{...props}
		>
			{options.map(({ value, label }) => (
				<SegmentedControlItem
					key={value}
					value={value}
					// The chosen option's outline is drawn inside it, so no option changes size. High contrast draws no shadow, so there it is a real outline, which focus takes over.
					className="min-h-6 rounded-sm px-2.5 text-xs text-(--nv-ink-2) transition-colors hover:text-foreground aria-checked:bg-background aria-checked:text-foreground aria-checked:shadow-xs aria-checked:inset-ring aria-checked:inset-ring-input touch:min-h-touch forced-colors:not-focus-visible:aria-checked:outline forced-colors:not-focus-visible:aria-checked:-outline-offset-1 motion-reduce:transition-none"
				>
					{label}
				</SegmentedControlItem>
			))}
		</SegmentedControl>
	);
}

export { Segmented };
