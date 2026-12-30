import type { ReactNode } from "react";

import { DESTRUCTIVE_ACTION } from "../lib/control";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./dialog";

type Props = {
	open?: boolean;
	title: ReactNode;
	/** What the action does, for whom, and what stays. */
	description: ReactNode;
	/** What else the person weighs or chooses first, such as a warning or "Don't ask again". */
	children?: ReactNode;
	/** The action's own name. Without one there is nothing to confirm, and the dialog only says why. */
	action?: string;
	/** `destructive` fills the action in red. */
	variant?: "default" | "destructive";
	/** The action can't be taken now; the person can still cancel. */
	disabled?: boolean;
	/** What the action says while it runs, such as "Deleting…". Until it ends the dialog can't be closed. */
	busy?: string | false;
	className?: string;
	onConfirm?: () => unknown;
	onCancel: () => void;
};

/** Asks one thing before an action runs. Escape and a press outside cancel, as Cancel does. */
function ConfirmDialog({ open = true, title, description, children, action, variant, disabled, busy, className, onConfirm, onCancel }: Props) {
	return (
		<Dialog open={open} onOpenChange={(next) => next || busy || onCancel()}>
			<DialogContent className={cn("gap-3 sm:max-w-80", className)} showCloseButton={false}>
				<DialogHeader>
					<DialogTitle className="wrap-anywhere">{title}</DialogTitle>
					<DialogDescription className="text-foreground wrap-anywhere">{description}</DialogDescription>
				</DialogHeader>
				{children}
				<DialogFooter className="flex-row flex-wrap justify-end">
					<Button type="button" variant="outline" disabled={!!busy} onClick={onCancel}>{action ? "Cancel" : "OK"}</Button>
					{action && (
						<Button
							type="button"
							disabled={disabled || !!busy}
							// Long enough to name what it does to how many, so it may need a second line.
							className={cn(
								"h-auto min-h-7 min-w-0 shrink whitespace-normal",
								variant === "destructive" && DESTRUCTIVE_ACTION,
							)}
							onClick={onConfirm}
						>
							{busy || action}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export { ConfirmDialog };
