import type { ComponentProps } from "react";

import { cn } from "../lib/utils";

/** The browser's checkbox. Put it in a label, which is what a person presses. */
function Checkbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
	return <input type="checkbox" className={cn("size-3.75 shrink-0 accent-primary", className)} {...props} />;
}

export { Checkbox };
