import type { ComponentProps } from "react";

import { CONTROL } from "../lib/control";
import { cn } from "../lib/utils";

/**
 * The browser's text area. It grows with its text up to half the window, and a person can drag it
 * taller or shorter within that. With `readOnly` its text can still be selected and copied.
 */
function Textarea({ className, ...props }: ComponentProps<"textarea">) {
	return (
		<textarea
			className={cn(
				CONTROL,
				"block field-sizing-content max-h-[50dvh] min-h-16 w-full resize-y px-2 py-1.5 read-only:border-border read-only:bg-transparent read-only:text-(--nv-ink-2)",
				className,
			)}
			{...props}
		/>
	);
}

export { Textarea };
