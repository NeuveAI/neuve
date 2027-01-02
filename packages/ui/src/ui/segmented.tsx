import type { ComponentProps, ComponentType } from "react";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";

import { cn } from "../lib/utils";

/** One choice of a few, all in view. Name it with `aria-label` or `aria-labelledby`. */
function Segmented<T extends string>({ options, onValueChange, className, ...props }:
	& Omit<ComponentProps<typeof SegmentedControl<T>>, "children" | "onValueChange">
	& { options: { value: T; label: string; count?: number; icon?: ComponentType<{ className?: string }> }[]; onValueChange: (value: T) => void })
{
	return (
		<SegmentedControl
			// `relative` holds the hidden radio the SDK sets beside each option.
			className={cn("relative inline-flex w-fit flex-wrap rounded-lg bg-muted p-[3px]", className)}
			onValueChange={(value) => value !== null && onValueChange(value)}
			{...props}
		>
			{options.map(({ value, label, count, icon: Icon }) => (
				<SegmentedControlItem
					key={value}
					value={value}
					// High contrast draws no shadow, so there the chosen option has an outline, which focus takes over.
					className="inline-flex min-h-7 items-center justify-center gap-1.5 rounded-md px-3 text-ui font-medium text-(--nv-ink-2) transition-colors hover:text-foreground aria-checked:bg-card dark:aria-checked:bg-(--nv-raised-2) aria-checked:text-foreground aria-checked:shadow-[0_1px_2px_rgb(28_26_22/0.12)] touch:min-h-touch forced-colors:not-focus-visible:aria-checked:outline forced-colors:not-focus-visible:aria-checked:-outline-offset-1 motion-reduce:transition-none"
				>
					{Icon && <Icon className="size-3.5" aria-hidden />}
					{label}
					{count !== undefined && <span className="text-xs tabular-nums">{` ${count}`}</span>}
				</SegmentedControlItem>
			))}
		</SegmentedControl>
	);
}

export { Segmented };
