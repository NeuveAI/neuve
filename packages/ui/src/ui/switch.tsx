import type { ComponentProps } from "react";
import { Switch as SwitchPrimitive, SwitchThumb } from "@ui-sdk/react/switch";

import { cn } from "../lib/utils";

/**
 * Turns a setting on or off at once, by a press or Space. While a change saves, pass `readOnly`:
 * the switch refuses presses and keeps the keyboard, which `disabled` would drop.
 */
function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive>) {
	return (
		<SwitchPrimitive
			data-slot="switch"
			className={cn(
				// High contrast draws no tone, but it does draw a clear border.
				"relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent bg-input bg-origin-border px-px transition-colors duration-150 data-checked:bg-accent data-disabled:cursor-not-allowed data-disabled:bg-edge data-readonly:cursor-not-allowed motion-reduce:transition-none touch:before:absolute touch:before:top-1/2 touch:before:left-1/2 touch:before:size-touch touch:before:-translate-1/2",
				className,
			)}
			{...props}
		>
			<SwitchThumb
				data-slot="switch-thumb"
				className="size-4 rounded-full border border-transparent bg-white shadow-[0_1px_2px_rgb(28_26_22/0.3)] transition-[translate] duration-150 data-checked:translate-x-4 dark:data-checked:bg-accent-foreground dark:data-disabled:bg-(--nv-muted) motion-reduce:transition-none"
			/>
		</SwitchPrimitive>
	);
}

export { Switch };
