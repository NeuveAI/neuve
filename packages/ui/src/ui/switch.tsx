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
				"relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-input bg-(--nv-raised-2) px-0.5 transition-colors duration-150 data-checked:border-primary data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:border-border data-disabled:bg-transparent data-readonly:cursor-not-allowed motion-reduce:transition-none touch:before:absolute touch:before:top-1/2 touch:before:left-1/2 touch:before:size-touch touch:before:-translate-1/2",
				className,
			)}
			{...props}
		>
			<SwitchThumb
				data-slot="switch-thumb"
				className="size-3.5 rounded-full bg-input transition-[translate,background-color] duration-150 data-checked:translate-x-4 data-checked:bg-background data-disabled:bg-(--nv-ink-2) motion-reduce:transition-none"
			/>
		</SwitchPrimitive>
	);
}

export { Switch };
