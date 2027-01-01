import {
	Toast,
	ToastAction,
	ToastClose,
	ToastDescription,
	ToastRegion,
	ToastTitle,
	type ToastType,
} from "@ui-sdk/react/toast";
import type { ReactNode } from "react";

import { IconCircleAlert, IconCircleCheck, IconInfo, IconTriangleAlert, IconX } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { Spinner } from "./spinner";

const icons: Partial<Record<ToastType, ReactNode>> = {
	success: <IconCircleCheck aria-hidden className="text-success" />,
	error: <IconCircleAlert aria-hidden className="text-destructive" />,
	warning: <IconTriangleAlert aria-hidden className="text-warning" />,
	info: <IconInfo aria-hidden />,
	loading: <Spinner />,
};

/** Shows what `toast` is given, in the window's bottom corner, over any dialog and above the message box and what waits over it, as far as the window has room for the tallest. An app renders it once. */
function Toaster() {
	return (
		<ToastRegion side="bottom" align="end" expanded className="mr-4 mb-4 has-data-[slot=toast]:[bottom:clamp(0px,anchor(--message-box_top,0px)-0.75rem,72%-4rem)]! [body:has([role=dialog])_&]:bottom-0! inline-89 max-sm:inline-[calc(100vw-2rem)]">
			{({ type = "default", duration, action }) => (
				<Toast className="flex items-start gap-2 rounded-lg bg-popover p-3 text-popover-foreground shadow-popover outline-ring select-none focus-visible:outline-2 [&>svg]:mt-0.75 [&>svg]:size-3.5 [&>svg]:shrink-0">
					{icons[type]}
					<div className="min-w-0 flex-1">
						<ToastTitle className="text-sm font-medium wrap-anywhere" />
						<ToastDescription
							className={cn(
								"text-xs text-muted-foreground wrap-anywhere whitespace-pre-line select-text",
								// Errors from services can be whole pages. One that stays is there to be read, so it scrolls.
								duration === Infinity ? "max-h-[calc(var(--viewport-height,100dvh)*0.28)] overflow-y-auto" : "line-clamp-6",
							)}
						/>
					</div>
					{action && <ToastAction render={<Button variant="outline" size="sm" />} />}
					<ToastClose render={<Button variant="ghost" size="icon-sm" className="-mt-0.5 -mr-1 rounded-[7px] text-muted-foreground" aria-label="Close toast" />}>
						<IconX className="size-3" />
					</ToastClose>
				</Toast>
			)}
		</ToastRegion>
	);
}

export { Toaster };
