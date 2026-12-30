import type { ComponentProps } from "react";

import { CONTROL } from "../lib/control";
import { cn } from "../lib/utils";

/** The browser's select, whose list the system draws. */
function Select({ className, ...props }: ComponentProps<"select">) {
	return (
		<select
			className={cn(CONTROL, "h-7 max-w-full min-w-28 px-2 font-medium enabled:hover:bg-muted touch:h-touch", className)}
			{...props}
		/>
	);
}

export { Select };
