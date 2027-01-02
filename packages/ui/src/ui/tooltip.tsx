import { type ComponentProps, createContext, type ReactNode, use } from "react";
import {
	Tooltip as TooltipPrimitive,
	TooltipArrow,
	TooltipContent as TooltipContentPrimitive,
	TooltipTrigger,
} from "@ui-sdk/react/tooltip";

import { useLocalAtom } from "../hooks/use-local-atom";
import { cn } from "../lib/utils";

/** Whether the tooltip around this is open. */
const Open = createContext(false);

/** Names or describes its trigger, and shows the hint once the pointer or the keyboard rests there, but never while `disabled`. */
function Tooltip({ disabled, ...props }: Omit<ComponentProps<typeof TooltipPrimitive>, "open" | "defaultOpen" | "onOpenChange">) {
	const [open, setOpen] = useLocalAtom(() => false);
	return (
		<Open value={open && !disabled}>
			<TooltipPrimitive delay={400} onOpenChange={setOpen} disabled={disabled} {...props} />
		</Open>
	);
}

/** The hint beside a trigger, in the page only while it is open. A `card` is a white one, for more than a name and a line. */
function TooltipContent({
	className,
	card = false,
	sideOffset = 8,
	children,
	...props
}: Omit<ComponentProps<typeof TooltipContentPrimitive>, "children"> & { card?: boolean; children?: ReactNode }) {
	if (!use(Open)) return null;
	return (
		<TooltipContentPrimitive
			container={document.body}
			sideOffset={sideOffset}
			className={cn(
				"inline-flex origin-(--transform-origin) has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm motion-safe:data-[state=delayed-open]:animate-in motion-safe:data-[state=delayed-open]:fade-in-0 data-[instant]:animate-none data-[instant]:transition-none",
				card
					? "flex-col gap-1 rounded-[12px] border border-border bg-popover px-3.5 py-3 text-popover-foreground shadow-[0_16px_40px_-12px_rgb(28_26_22/0.35)]"
					: "pointer-events-none inline-fit max-inline-xs items-center gap-1.5 rounded-sm bg-foreground px-3 py-1.5 text-xs font-medium text-background",
				className,
			)}
			{...props}
		>
			{children}
			{!card && <TooltipArrow className="z-50 size-2 translate-y-[calc(-50%-2px)] rotate-45 rounded-[1px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2" />}
		</TooltipContentPrimitive>
	);
}

export { Tooltip, TooltipContent, TooltipTrigger };
