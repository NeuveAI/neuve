import type { ComponentProps, ComponentType } from "react";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";

import { cn } from "../lib/utils";

/** One choice of a few, all in view, in one bar or as small buttons `apart`. Name it with `aria-label` or `aria-labelledby`. */
function Segmented<T extends string>({ options, onValueChange, apart, className, ...props }:
	& Omit<ComponentProps<typeof SegmentedControl<T>>, "children" | "onValueChange">
	& { options: { value: T; label: string; count?: number; icon?: ComponentType<{ className?: string }> }[]; apart?: boolean; onValueChange: (value: T) => void })
{
	return (
		<SegmentedControl
			// `relative` holds the hidden radio the SDK sets beside each option.
			className={cn("relative inline-flex w-fit flex-wrap", apart ? "gap-1.5" : "gap-0.5 rounded-lg bg-muted p-0.75", className)}
			onValueChange={(value) => value !== null && onValueChange(value)}
			{...props}
		>
			{options.map(({ value, label, count, icon: Icon }) => (
				<SegmentedControlItem
					key={value}
					value={value}
					// High contrast draws neither tone nor shadow, so there the chosen option has an outline, which focus takes over, and `apart`, where each has one, the system's selected colours.
					className={cn(
						"inline-flex items-center justify-center gap-1.5 rounded-md font-medium touch:min-h-touch forced-colors:not-focus-visible:aria-checked:outline forced-colors:not-focus-visible:aria-checked:-outline-offset-1 motion-reduce:transition-none",
						apart
							? "h-6 px-2 text-xs/4 shadow-button-outline transition-[background-color,box-shadow] hover:bg-muted aria-checked:bg-(--nv-raised-2) aria-checked:shadow-[0_0_0_1.5px_var(--primary)]"
							: "min-h-7 px-3 text-ui text-(--nv-ink-2) transition-colors hover:text-foreground aria-checked:bg-card aria-checked:text-foreground aria-checked:shadow-[0_1px_2px_rgb(28_26_22/0.12)] dark:aria-checked:bg-(--nv-raised-2)",
					)}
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
