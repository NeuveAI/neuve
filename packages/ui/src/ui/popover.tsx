import { Popover as PopoverPrimitive } from "@base-ui/react/popover";

import { cn } from "../lib/utils";
import { motion } from "./popup";

/** Popover root — manages open state. */
function Popover({ ...props }: PopoverPrimitive.Root.Props) {
	return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

/** Popover trigger element. */
function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
	return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

/** Popover panel placed beside its trigger, or beside `anchor` when given, above the rest of the page. */
function PopoverContent({
	align = "center",
	alignOffset = 0,
	anchor,
	collisionPadding,
	side = "bottom",
	sideOffset = 4,
	className,
	...props
}:
	& PopoverPrimitive.Popup.Props
	& Pick<
		PopoverPrimitive.Positioner.Props,
		"align" | "alignOffset" | "anchor" | "collisionPadding" | "side" | "sideOffset"
	>)
{
	return (
		<PopoverPrimitive.Portal>
			<PopoverPrimitive.Positioner
				className="isolate z-50"
				align={align}
				alignOffset={alignOffset}
				anchor={anchor}
				collisionPadding={collisionPadding}
				side={side}
				sideOffset={sideOffset}
			>
				<PopoverPrimitive.Popup
					data-slot="popover-content"
					className={cn(
						"z-50 min-inline-40 origin-(--transform-origin) rounded-lg bg-popover p-1 text-popover-foreground shadow-popover outline-none",
						motion,
						className,
					)}
					{...props}
				/>
			</PopoverPrimitive.Positioner>
		</PopoverPrimitive.Portal>
	);
}

export { Popover, PopoverContent, PopoverTrigger };
