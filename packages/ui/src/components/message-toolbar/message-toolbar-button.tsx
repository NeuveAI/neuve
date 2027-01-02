import type { ComponentPropsWithRef, ReactNode } from "react";
import { ToolbarButton } from "@ui-sdk/react/toolbar";

import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";

type MessageToolbarButtonProps =
	& Omit<ComponentPropsWithRef<typeof Button>, "children" | "size" | "variant" | "aria-label">
	& {
		icon: ReactNode;
		label: string;
	};

/** One action on a message: an icon in the message toolbar, named in its tooltip unless its popup is open. */
function MessageToolbarButton({ className, icon, label, ...props }: MessageToolbarButtonProps) {
	return (
		<Tooltip disabled={props["aria-expanded"] === "true"}>
			<TooltipTrigger
				render={
					<ToolbarButton
						{...props}
						aria-label={label}
						render={<Button variant="ghost" size="icon-sm" className={cn("rounded-sm text-muted-foreground hover:bg-border aria-expanded:bg-border", className)} />}
					/>
				}
			>
				{icon}
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

export { MessageToolbarButton };
