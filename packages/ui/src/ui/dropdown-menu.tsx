import { type ComponentProps, type ReactElement, type ReactNode, useMemo, useRef } from "react";
import { bindPersistentLayer } from "@ui-sdk/core";
import {
	createMenuController,
	Menu,
	MenuContent,
	MenuGroup as DropdownMenuGroup,
	MenuGroupLabel,
	MenuItem,
	MenuItemIndicator,
	MenuRadioGroup,
	MenuRadioItem,
	MenuSeparator,
	MenuTrigger as DropdownMenuTrigger,
} from "@ui-sdk/react/menu";

import { IconCheckMicro } from "../icons";
import { cn } from "../lib/utils";
import { keptOnLeave, motion } from "./popup";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

/**
 * Root dropdown menu container. A press outside only closes it: nothing beneath gets any part of the press,
 * and focus goes back where it was, as on Escape.
 */
function DropdownMenu({ controller, onOpenChange, ...props }: ComponentProps<typeof Menu>) {
	const own = useMemo(() => createMenuController(), []);
	const menu = controller ?? own;
	return (
		<Menu
			modal
			controller={menu}
			onOpenChange={(open, details) => {
				if (keptOnLeave(details)) return;
				if (details.reason === "outside-press") {
					details.cancel();
					queueMicrotask(() => menu.close());
				} else onOpenChange?.(open, details);
			}}
			{...props}
		/>
	);
}

let layer: HTMLElement | undefined;

/** Where menus, popovers and the command palette open. Toasts go over any popup but one inside a persistent layer, and one of these in use must stay over them. */
function menuLayer() {
	if (!layer?.isConnected) {
		layer = document.body.appendChild(document.createElement("div"));
		bindPersistentLayer(layer);
	}
	return layer;
}

/** Keeps everything but the menu from scrolling while it shows. The library's `modal` leaves out what scrolls around the menu's own button. */
function stillPage(menu: HTMLElement | null) {
	if (!menu) return;
	const keep = (event: Event) => {
		if (event.cancelable && !event.composedPath().includes(menu)) event.preventDefault();
	};
	const events = ["wheel", "touchmove"];
	for (const type of events) document.addEventListener(type, keep, { passive: false });
	return () => {
		for (const type of events) document.removeEventListener(type, keep);
	};
}

/** Dropdown menu content panel, as wide as its trigger unless its class sets a width. A key still held from the press that opened it chooses nothing. */
function DropdownMenuContent({ className, ...props }: ComponentProps<typeof MenuContent>) {
	return (
		<MenuContent
			ref={stillPage}
			container={menuLayer()}
			onKeyDown={(event) => event.repeat && [" ", "Enter"].includes(event.key) && event.preventDefault()}
			className={cn(
				"max-block-(--available-height) inline-(--anchor-width) min-inline-36 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-popover outline-none [&_[role^=menuitem]+[role^=menuitem]]:mt-px",
				motion,
				className,
			)}
			{...props}
		/>
	);
}

/** Non-interactive label for a group of menu items. */
function DropdownMenuLabel({
	className,
	inset,
	...props
}: ComponentProps<typeof MenuGroupLabel> & {
	inset?: boolean;
}) {
	return (
		<MenuGroupLabel
			data-inset={inset}
			className={cn(
				"px-2 pt-1.5 pb-0.5 text-xs font-semibold text-muted-foreground data-inset:pl-7.5",
				className,
			)}
			{...props}
		/>
	);
}

/** What every row of a menu that can be chosen looks like. */
const ROW =
	"group/dropdown-menu-item relative flex min-h-7 touch:min-h-touch cursor-default items-center gap-2 rounded-sm px-2 py-1 text-xs/4 outline-hidden select-none hover:bg-muted hover:text-foreground focus:bg-muted focus:text-foreground data-disabled:pointer-events-none data-disabled:text-muted-foreground! [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 not-data-[variant=destructive]:[&_svg:not([class*='text-'])]:text-muted-foreground";

/**
 * Interactive menu item. Supports destructive variant for dangerous actions. `onClick` runs however the
 * item is chosen, a press dragged from the trigger included, and the menu doesn't wait for a promise it returns.
 */
function DropdownMenuItem({
	className,
	inset,
	variant = "default",
	onClick,
	...props
}: Omit<ComponentProps<typeof MenuItem>, "onClick" | "onSelect"> & {
	inset?: boolean;
	variant?: "default" | "destructive";
	onClick?: (event: Event) => unknown;
}) {
	return (
		<MenuItem
			data-inset={inset}
			data-variant={props.disabled ? "default" : variant}
			onSelect={(event) => void onClick?.(event)}
			className={cn(
				ROW,
				"data-inset:pl-7.5 data-[variant=destructive]:text-destructive data-[variant=destructive]:*:[svg]:text-destructive",
				className,
			)}
			{...props}
		/>
	);
}

/** The chevron of a button that opens a menu, turned while the menu is open. */
const CHEVRON = "size-3 transition-transform duration-150 motion-reduce:transition-none group-data-open/button:scale-y-[-1]";

/**
 * A menu of choices, of which the row for `value` is checked. Choosing a row closes the menu and runs `onChoose`, for the
 * checked row too, which the library's radio group doesn't report. `trigger` is the menu's button.
 */
function ChoiceMenu({ value, onChoose, finalFocus, trigger, hint, label, align = "start", className, children }: {
	value?: string;
	onChoose: (value: string) => void;
	/** What a choice gives the keyboard to, instead of the button. */
	finalFocus?: () => HTMLElement | null | undefined;
	trigger: ReactElement;
	/** What a pointer resting on the button reads. */
	hint?: string;
	/** A heading over the choices, which also names them. */
	label?: string;
	align?: "start" | "end";
	className?: string;
	children: ReactNode;
}) {
	const chosen = useRef<string>(undefined);
	return (
		<DropdownMenu
			onOpenChange={(open, { reason }) => {
				if (open) chosen.current = undefined;
				else if (reason === "item-press" && (chosen.current ??= value) !== undefined) onChoose(chosen.current);
			}}
		>
			{hint
				? (
					<Tooltip>
						<TooltipTrigger render={<DropdownMenuTrigger render={trigger} />} />
						<TooltipContent>{hint}</TooltipContent>
					</Tooltip>
				)
				: <DropdownMenuTrigger render={trigger} />}
			<DropdownMenuContent
				align={align}
				sideOffset={4}
				className={className}
				finalFocus={() => chosen.current === undefined ? null : finalFocus?.()}
			>
				<MenuRadioGroup value={value} onValueChange={(next) => void (chosen.current = next)}>
					{label && <DropdownMenuLabel className="px-2.5 py-1.5 font-normal">{label}</DropdownMenuLabel>}
					{children}
				</MenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** One row of a `ChoiceMenu`, with a check at its end while it is the chosen one. */
function ChoiceItem({ children, ...props }: Pick<ComponentProps<typeof MenuRadioItem>, "value" | "disabled"> & { children: ReactNode }) {
	return (
		<MenuRadioItem closeOnSelect className={ROW} {...props}>
			{children}
			<MenuItemIndicator className="ml-auto flex"><IconCheckMicro className="size-3.5 text-foreground" /></MenuItemIndicator>
		</MenuRadioItem>
	);
}

/** Visual separator between menu items. */
function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof MenuSeparator>) {
	return <MenuSeparator className={cn("-mx-1 my-1.25 h-px bg-(--nv-raised-2)", className)} {...props} />;
}

export {
	CHEVRON,
	ChoiceItem,
	ChoiceMenu,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	menuLayer,
};
