import { IconLoader } from "../icons";
import { cn } from "../lib/utils";

/**
 * The one mark for work in progress. It takes its colour from the text around it and turns only
 * where motion is allowed; the words beside it, or the caller's label, say what is running.
 */
export function Spinner({ className }: { className?: string }) {
	return <IconLoader aria-hidden className={cn("size-3.5 shrink-0 motion-safe:animate-spin", className)} />;
}
