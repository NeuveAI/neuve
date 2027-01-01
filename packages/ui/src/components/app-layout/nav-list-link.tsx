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
							"max-sm:h-8 max-sm:min-w-8 sm:shrink-0 sm:size-8 sm:@min-[5rem]/nav:w-full",
							"touch:h-touch touch:min-w-touch touch:px-0",
							// appearance
							"rounded-md select-none",
							// color
							"text-xs/relaxed font-medium",
							// hover
							"not-data-[status=active]:sm:hover:bg-sidebar-hover not-data-[status=active]:active:bg-sidebar-press",
							"not-data-[status=active]:sm:data-hover:bg-sidebar-hover",
							// active
							"data-[status=active]:bg-background",
							"data-[status=active]:selected-surface",
							// focus is drawn inside: nav's contain:paint would clip it
							"-outline-offset-2",
							// transition
							"transition-[background-color,box-shadow] duration-150",
							className,
						)}
						{...props}
					/>
				}
			>
				{/* Across a phone, a name the bar has no room for wraps under the icon, where it is cut off: it stays for a screen reader. Less than half a pixel short is room. */}
				<span className="flex h-full w-[calc(100%+0.5px)] shrink-0 flex-wrap content-start items-center justify-center gap-x-0.5 overflow-hidden sm:contents">
					<span className="relative z-1 @container grid h-full aspect-square place-items-center shrink-0 [&>svg]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0">
						{icon}
					</span>
					{children && (
						<span
							className={cn(
								"relative z-1 text-sm font-medium pr-2.5 touch:max-sm:pr-1 sm:opacity-0 sm:@min-[5rem]/nav:opacity-100",
								// A phone's tab bar names only the current page.
								"max-sm:group-not-data-[status=active]:sr-only",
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
					<kbd className="relative z-1 mr-1.5 group-has-data-badge:mr-0 hidden h-4.5 shrink-0 items-center justify-center rounded-[5px] border border-edge bg-card px-1.25 text-2xs text-muted-foreground font-medium leading-none sm:@min-[5rem]/nav:group-hover:inline-flex sm:@min-[5rem]/nav:group-focus-visible:inline-flex sm:@min-[5rem]/nav:group-data-hover:inline-flex">
						{formatShortcut(shortcut)}
					</kbd>
				)}
				{badge && (
					<span
						aria-hidden
						data-badge
						className="pointer-events-none absolute -top-0.75 -right-1 z-2 grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-person px-1 text-2xs leading-none font-semibold text-person-foreground tabular-nums ring-2 ring-sidebar group-data-[status=active]:ring-background max-sm:-top-0.5 max-sm:right-0 sm:@min-[5rem]/nav:static sm:@min-[5rem]/nav:mr-2 sm:@min-[5rem]/nav:ml-1 sm:@min-[5rem]/nav:ring-0"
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
