import { type ComponentProps, type RefObject, useMemo, useRef } from "react";
import { createMenuController, MenuContextTrigger } from "@ui-sdk/react/menu";

import { cn } from "../lib/utils";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup as ContextMenuGroup,
	DropdownMenuItem as ContextMenuItem,
	DropdownMenuSeparator as ContextMenuSeparator,
} from "./dropdown-menu";

/**
 * A menu a right-click, a long press or the menu key opens at the pointer, or beside `anchor` when given.
 * It opens through its controller, so that focus goes back to the button pressed, or else to what had it:
 * otherwise a dialog opened from an item returns focus to the pressed area, which can't hold it. Tab closes it
 * as Escape does, since no button of its own says where the keyboard goes on from.
 */
function ContextMenu({
	anchor,
	onOpenChange,
	...props
}: Omit<ComponentProps<typeof DropdownMenu>, "controller"> & { anchor?: RefObject<Element | null> }) {
	const menu = useMemo(() => createMenuController(), []);
	const before = useRef<Element>(null);
	return (
		<DropdownMenu
			controller={menu}
			onOpenChange={(open, details) => {
				if (details.reason === "focus-out" && details.event?.type === "keydown") {
					details.cancel();
					details.event.preventDefault();
					return queueMicrotask(() => {
						menu.close();
						// The key has already moved focus to a button inside the area, if it has one.
						if (before.current instanceof HTMLElement) before.current.focus();
					});
				}
				if (!open || details.reason !== "trigger-press") return onOpenChange?.(open, details);
				details.cancel();
				const { clientX: x, clientY: y, target } = details.event as MouseEvent;
				if (!menu.isOpen()) {
					// A finger gives a button no focus, nor does a mouse in WebKit, and focus has to come back to it.
					if (target instanceof Element) target.closest("button")?.focus();
					before.current = document.activeElement;
				}
				const keyboard = details.source === "keyboard";
				queueMicrotask(() =>
					menu.open({
						anchor: anchor?.current ?? (keyboard ? target as Element : { x, y }),
						focus: keyboard ? "first" : "popup",
					})
				);
			}}
			{...props}
		/>
	);
}

/** The area a right-click opens the menu from. Another right-click leaves the keyboard with the open menu. */
function ContextMenuTrigger(props: Omit<ComponentProps<typeof MenuContextTrigger>, "onMouseDown">) {
	return (
		<MenuContextTrigger
			onMouseDown={(event) => {
				if (event.button === 2 && event.currentTarget.hasAttribute("data-open")) event.preventDefault();
			}}
			{...props}
		/>
	);
}

/** The items of a context menu, as wide as its items unless its class sets a width. */
function ContextMenuContent({ className, ...props }: ComponentProps<typeof DropdownMenuContent>) {
	return <DropdownMenuContent className={cn("inline-auto", className)} {...props} />;
}

export {
	ContextMenu,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
};
