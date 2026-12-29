import type { ComponentProps } from "react";
import {
	Slider as SliderPrimitive,
	SliderControl,
	SliderIndicator,
	SliderThumb,
	SliderTrack,
	SliderValue,
} from "@ui-sdk/react/slider";

import { cn } from "../lib/utils";

/**
 * Sets a number on a scale, under its name and its value as `format` writes it. `onValueChange` runs at
 * each step; `onValueCommit` runs once, when the hand or the key is lifted on another value than it started from.
 */
function Slider({ label, className, ...props }:
	& Omit<ComponentProps<typeof SliderPrimitive<number>>, "children">
	& { label: string })
{
	return (
		<SliderPrimitive
			className={cn("flex w-full min-w-0 flex-col gap-1 text-xs", className)}
			{...props}
		>
			<div className="flex justify-between gap-2">
				<span className="min-w-0 font-medium wrap-anywhere">{label}</span>
				<SliderValue className="shrink-0 tabular-nums" />
			</div>
			<SliderControl className="flex h-5 touch:h-touch items-center">
				<SliderTrack className="h-1 w-full rounded-full bg-input data-disabled:bg-border">
					<SliderIndicator className="rounded-full bg-primary data-disabled:bg-input" />
					<SliderThumb
						aria-label={label}
						className="size-4 rounded-full border-2 border-primary bg-background outline-offset-2 outline-ring has-focus-visible:outline-2 data-disabled:border-transparent data-disabled:bg-(--nv-ink-2)"
					/>
				</SliderTrack>
			</SliderControl>
		</SliderPrimitive>
	);
}

export { Slider };
