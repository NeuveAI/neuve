import type { ComponentProps } from "react";
import { Meter as MeterPrimitive, MeterIndicator } from "@ui-sdk/react/meter";

import { cn } from "../lib/utils";

const tones = {
	default: "bg-foreground/70",
	warning: "bg-warning",
	destructive: "bg-destructive",
};

/** How much of a known amount is used, as a bar. Give it an `aria-label`. */
function Meter(
	{ tone = "default", className, ...props }: ComponentProps<typeof MeterPrimitive> & { tone?: keyof typeof tones },
) {
	return (
		<MeterPrimitive
			data-slot="meter"
			className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}
			{...props}
		>
			<MeterIndicator className={cn("h-full rounded-full", tones[tone])} />
		</MeterPrimitive>
	);
}

export { Meter };
