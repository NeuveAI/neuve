import type { ComponentPropsWithRef, ReactNode } from "react";
import { formatShortcut } from "@ui-sdk/react/shortcuts";
import { ToolbarLink } from "@ui-sdk/react/toolbar";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { useLayoutNavOptional } from "../layout/layout";

/**
 * Renders an anchor by default. Pass a router link through `render` (e.g. `render={<Link to="/" />}`)
 * to navigate client-side; a router that sets `data-status="active"` styles the link as current.
 */
type Props = Omit<ComponentPropsWithRef<typeof ToolbarLink>, "children"> & {
	children?: ReactNode;
	icon?: ReactNode;
	hover?: boolean;
	/** The link's keys, as `mod+1`, shown for the person's own system when nav is expanded. */
	shortcut?: string;
	/** Marks the link as the current page. */
	active?: boolean;
	/** A count on the link, and what it says to a screen reader. */
	badge?: { count: number; says: string };
};

/** A single navigation link in the sidebar. Collapses text automatically when the parent Nav is minimized via CSS. */
function NavListLink(
	{
		icon,
		hover,
		shortcut,
		className,
		ref,
		children,
		active,
		badge,
		...props
	}: Props,
) {
	let nav = useLayoutNavOptional();
	// Tooltip is only useful when the label is hidden — i.e. the nav is collapsed.
	// Without a Layout (e.g. standalone stories), label visibility is decided by
	// container width alone, so suppress the tooltip there too.
	let collapsed = nav?.open === false;

	return (
		<Tooltip disabled={!collapsed || !children}>
			<TooltipTrigger
				render={
					<ToolbarLink
						ref={ref}
						data-hover={hover || undefined}
						aria-description={badge?.says}
						{...(active && { "data-status": "active", "aria-current": "page" })}
						className={cn(
							// layout
							"group relative inline-flex items-center gap-0.5 whitespace-nowrap contain-layout cursor-default",
							// sizing
							"max-sm:h-8 max-sm:min-w-10 max-sm:px-1 sm:m-px sm:shrink-0 sm:h-[calc(var(--spacing)*8-2px)] sm:w-[calc(var(--spacing)*8-2px)] sm:@min-[5rem]/nav:w-[calc(100%-2px)]",
							"touch:m-0 touch:h-touch touch:min-w-touch touch:px-0",
							// appearance
							"rounded-lg border border-transparent bg-clip-padding select-none",
							// color
							"text-xs/relaxed font-medium",
							// hover
							"sm:hover:bg-background/50",
							"sm:data-hover:bg-background/50",
							// active
							"data-[status=active]:bg-background",
							"data-[status=active]:selected-surface",
							// focus is drawn inside: nav's contain:paint would clip it
							"-outline-offset-2",
							// transition
							"transition-[color,box-shadow] duration-150",
							className,
						)}
						{...props}
					/>
				}
			>
				{/* Across a phone, a name the bar has no room for wraps under the icon, where it is cut off: it stays for a screen reader. */}
				<span className="flex h-full min-w-0 flex-wrap content-start items-center justify-center gap-x-0.5 overflow-hidden sm:contents">
					<span className="relative z-1 @container grid h-full aspect-square place-items-center shrink-0 text-muted-foreground group-data-[status=active]:text-current [&>svg]:size-4.5 [&_svg]:pointer-events-none [&_svg]:shrink-0">
						{icon}
					</span>
					{children && (
						<span
							className={cn(
								"relative z-1 text-xs font-medium pr-2 sm:opacity-0 sm:@min-[5rem]/nav:opacity-100 sm:text-sm",
								// A phone's tab bar fits every icon and the account button by naming only the current page.
								"max-sm:@max-[28rem]/nav:sr-only max-sm:@max-[28rem]/nav:group-data-[status=active]:not-sr-only max-sm:@max-[28rem]/nav:group-data-[status=active]:pr-2",
								badge && "max-sm:pr-4!",
								"transition-opacity duration-200 ease-in-out",
								"sm:@min-[5rem]/nav:flex-1 sm:@min-[5rem]/nav:pr-0",
							)}
						>
							{children}
						</span>
					)}
				</span>
				{shortcut && (
					<kbd className="relative z-1 mr-1 group-has-data-badge:mr-0 hidden h-4.5 shrink-0 items-center justify-center rounded-sm border border-edge bg-background px-0.75 text-2xs text-muted-foreground font-medium leading-none sm:@min-[5rem]/nav:group-hover:inline-flex sm:@min-[5rem]/nav:group-focus-visible:inline-flex sm:@min-[5rem]/nav:group-data-hover:inline-flex">
						{formatShortcut(shortcut)}
					</kbd>
				)}
				{badge && (
					<span
						aria-hidden
						data-badge
						className="pointer-events-none absolute -top-0.5 -right-1 z-2 grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-person px-0.75 text-2xs leading-none font-semibold text-person-foreground tabular-nums ring-2 ring-sidebar group-data-[status=active]:ring-background max-sm:right-0 sm:@min-[5rem]/nav:static sm:@min-[5rem]/nav:mr-1 sm:@min-[5rem]/nav:ring-0"
					>
						{badge.count}
					</span>
				)}
			</TooltipTrigger>
			<TooltipContent side="right" sideOffset={8}>
				{children}
			</TooltipContent>
		</Tooltip>
	);
}

export { NavListLink };
