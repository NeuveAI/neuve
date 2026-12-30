import type { ComponentProps } from "react";
import { Popover, PopoverContent as PopoverContentPrimitive, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover";

import { cn } from "../lib/utils";
import { menuLayer } from "./dropdown-menu";
import { motion } from "./popup";

/** Popover panel placed beside its trigger, or beside `anchor` when given, above the rest of the page. */
function PopoverContent({ className, ...props }: ComponentProps<typeof PopoverContentPrimitive>) {
	return (
		<PopoverContentPrimitive
			container={menuLayer()}
			className={cn(
				"min-inline-40 origin-(--transform-origin) rounded-lg bg-popover p-1 text-popover-foreground shadow-popover outline-none",
				motion,
				className,
			)}
			{...props}
		/>
	);
}

export { Popover, PopoverContent, PopoverTitle, PopoverTrigger };
