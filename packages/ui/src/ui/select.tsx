import type { ComponentProps } from "react";

import { IconChevronDown } from "../icons";
import { buttonVariants } from "../lib/button-variants";
import { cn } from "../lib/utils";

/** The browser's select, whose list the system draws, in the look of a button that opens a menu. `className` sizes it. */
function Select({ className, ...props }: ComponentProps<"select">) {
	return (
		<span className={cn("relative inline-flex max-w-full", className)}>
			<select
				className={cn(
					buttonVariants({ variant: "outline" }),
					"w-full min-w-0 appearance-none justify-start truncate bg-card pr-6 pl-2 text-left field-sizing-content touch:h-touch",
				)}
				{...props}
			/>
			<IconChevronDown aria-hidden className="pointer-events-none absolute inset-e-2 top-1/2 size-3 -translate-y-1/2" />
		</span>
	);
}

export { Select };
