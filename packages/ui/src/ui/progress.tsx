import type { ComponentProps } from "react";
import { Progress as ProgressPrimitive, ProgressIndicator } from "@ui-sdk/react/progress";

import { cn } from "../lib/utils";

/** How far a task has come, as a bar. A `null` value pulses until the share is known. Give it an `aria-label`. */
function Progress({ className, ...props }: ComponentProps<typeof ProgressPrimitive>) {
	return (
		<ProgressPrimitive
			data-slot="progress"
			className={cn("h-1 w-full overflow-hidden rounded-full bg-muted", className)}
			{...props}
		>
			<ProgressIndicator className="h-full rounded-full bg-primary data-indeterminate:w-full data-indeterminate:bg-muted-foreground motion-safe:data-indeterminate:animate-pulse" />
		</ProgressPrimitive>
	);
}

export { Progress };
