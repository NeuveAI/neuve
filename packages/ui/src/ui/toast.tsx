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

/** Shows what `toast` is given, at the window's top centre, below the title bar and above any dialog. An app renders it once. */
function Toaster() {
	return (
		<ToastRegion side="top" align="center" className="mt-[calc(var(--spacing-bar)+1rem)] inline-89 max-sm:inline-[calc(100vw-2rem)]">
			{({ type = "default", duration, action }) => (
				<Toast className="flex items-start gap-2 rounded-xl bg-popover p-3 text-popover-foreground shadow-popover outline-ring select-none focus-visible:outline-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
					{icons[type]}
					<div className="min-w-0 flex-1 pt-px">
						<ToastTitle className="text-sm font-medium wrap-anywhere" />
						<ToastDescription
							className={cn(
								"text-xs wrap-anywhere whitespace-pre-line select-text",
								// Errors from services can be whole pages. One that stays is there to be read, so it scrolls.
								duration === Infinity ? "max-h-[calc(var(--viewport-height,100dvh)*0.28)] overflow-y-auto" : "line-clamp-6",
							)}
						/>
					</div>
					{action && <ToastAction render={<Button variant="outline" size="sm" />} />}
					<ToastClose render={<Button variant="ghost" size="icon-sm" aria-label="Close toast" />}>
						<IconX />
					</ToastClose>
				</Toast>
			)}
		</ToastRegion>
	);
}

export { Toaster };
