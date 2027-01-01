import { type ComponentProps, createContext, type ReactNode, use } from "react";
import {
	Dialog,
	DialogBackdrop,
	DialogClose,
	DialogContent as DialogContentPrimitive,
	DialogDescription as DialogDescriptionPrimitive,
	DialogTitle as DialogTitlePrimitive,
} from "@ui-sdk/react/dialog";

import { IconX } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";

/** Whether a dialog is around this one, which then dims the page already. */
const Nested = createContext(false);

function DialogContent({
	className,
	children,
	showCloseButton = true,
	...props
}: Omit<ComponentProps<typeof DialogContentPrimitive>, "children"> & { children?: ReactNode; showCloseButton?: boolean }) {
	const nested = use(Nested);
	return (
		<Nested value>
			{!nested && <DialogBackdrop className="fixed inset-0 contain-strict bg-black/10 dark:bg-black/30 duration-100 supports-backdrop-filter:backdrop-blur-[2px] motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-ending-style:animate-out motion-safe:data-ending-style:fade-out-0" />}
			<DialogContentPrimitive
				container={document.body}
				className={cn(
					// Anchored to the top so async content grows downward instead of moving the dialog.
					// --dialog-max is the room left below it, shared by consumers that size themselves.
					"fixed top-(--dialog-top) left-1/2 grid max-h-(--dialog-max) w-full max-w-[calc(100%-2rem)] -translate-x-1/2 origin-top grid-cols-[minmax(0,1fr)] gap-3.5 overflow-y-auto overscroll-contain rounded-xl bg-popover px-6 py-5.5 text-xs/4.5 text-popover-foreground shadow-modal duration-100 outline-none contain-layout [--focus-offset:-1px] [--dialog-max:calc(100dvh-var(--dialog-top)-1rem)] [--dialog-top:64px] sm:max-w-sm motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-open:zoom-in-98 motion-safe:data-ending-style:animate-out motion-safe:data-ending-style:fade-out-0 motion-safe:data-ending-style:zoom-out-98",
					// The title leaves the close button its room, also at the size a finger needs.
					showCloseButton && "[&>[data-slot=dialog-header]>:first-child]:pr-7",
					className,
				)}
				{...props}
			>
				{children}
				{showCloseButton && (
					<DialogClose render={<Button variant="ghost" className="absolute top-5.25 right-4 size-6.5 text-(--nv-ink-2) touch:top-3 touch:right-1.75" size="icon-sm" />}>
						<IconX />
						<span className="sr-only">Close</span>
					</DialogClose>
				)}
			</DialogContentPrimitive>
		</Nested>
	);
}

function DialogHeader({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-header"
			className={cn("flex flex-col gap-3.5", className)}
			{...props}
		/>
	);
}

/** A dialog's buttons, all of one size, under a line that crosses the dialog. It comes last, since it fills the dialog's bottom padding. */
function DialogFooter({
	className,
	showCloseButton = false,
	children,
	...props
}: ComponentProps<"div"> & { showCloseButton?: boolean }) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn("-mx-6 mt-2 -mb-5.5 flex flex-wrap items-center justify-end gap-2 border-t px-6 py-3.5 [&_button]:h-auto [&_button]:px-3 [&_button]:py-1.5 [&_button]:text-ui/5", className)}
			{...props}
		>
			{children}
			{showCloseButton && (
				<DialogClose render={<Button variant="outline" />}>
					Close
				</DialogClose>
			)}
		</div>
	);
}

function DialogTitle({ className, ...props }: ComponentProps<typeof DialogTitlePrimitive>) {
	return (
		<DialogTitlePrimitive
			className={cn("text-lg/6 font-semibold wrap-anywhere", className)}
			{...props}
		/>
	);
}

function DialogDescription({ className, ...props }: ComponentProps<typeof DialogDescriptionPrimitive>) {
	return (
		<DialogDescriptionPrimitive
			className={cn(
				"text-sm/5.5 text-pretty wrap-anywhere *:[a]:underline *:[a]:underline-offset-3",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
};
