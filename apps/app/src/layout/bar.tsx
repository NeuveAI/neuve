import type { ReactNode } from "react";

import {
	Button,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useLayoutLeft,
	useLayoutRight,
} from "@ace/ui";
import { IconSidebar } from "@ace/ui/icons";

/** A button along the title bar, as its tone changes when it is pressed, open or on. */
export const BAR_BUTTON =
	"h-6.5 min-w-6.5 shrink-0 text-muted-foreground hover:bg-(--nv-raised-2) hover:text-foreground aria-expanded:bg-border aria-pressed:bg-border aria-pressed:text-foreground aria-pressed:hover:bg-sidebar-edge unavailable:text-muted-foreground! unavailable:shadow-none! dark:hover:bg-(--nv-raised-2) dark:aria-pressed:hover:bg-sidebar-edge";

/** The button over an end of the bar, which fills it and looks the same open and closed. */
const END = "size-full shrink-0 rounded-none hover:bg-(--nv-raised-2) dark:hover:bg-(--nv-raised-2)";

/** Opens and closes the list of channels, issues or pull requests beside the panel, from the panel's corner. */
export function ListToggle({ label, className }: { label: string; className: string }) {
	const left = useLayoutLeft();
	return (
		<Button
			type="button"
			variant="ghost"
			size="icon-sm"
			aria-label={`Toggle ${label} sidebar`}
			aria-controls="sidebar"
			aria-expanded={left.open}
			className={`${className} not-hover:aria-expanded:bg-transparent electrobun-webkit-app-region-no-drag`}
			onClick={() => left.setOpen((open) => !open)}
		>
			<IconSidebar aria-hidden />
		</Button>
	);
}

/** The channel's title bar: the sidebar toggle, then each top pane's tab strip in its column. */
export function Bar({ children }: { children?: ReactNode }) {
	const right = useLayoutRight();

	return (
		<header className="[--focus-offset:-2px] relative col-[1/-1] grid h-bar shrink-0 items-center overflow-hidden text-sm font-medium text-foreground contain-style [grid-template-columns:subgrid] electrobun-webkit-app-region-drag">
			<div className="absolute inset-y-0 left-0 z-20 flex w-bar shrink-0 items-center justify-center border-r border-border contain-strict">
				<ListToggle label="channels" className={`${END} rounded-tl-[15px]`} />
			</div>
			{children}
			<div className="absolute inset-y-0 right-0 z-20 flex w-bar shrink-0 items-center justify-center border-l border-border contain-strict">
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label="Toggle details sidebar"
								aria-controls="channel-details"
								aria-expanded={right.open}
								className={`${END} not-hover:aria-expanded:bg-transparent rounded-tr-[15px] text-muted-foreground electrobun-webkit-app-region-no-drag`}
								onClick={() => right.setOpen((open) => !open)}
							>
								<IconSidebar className="size-3.5 rotate-180" aria-hidden />
							</Button>
						}
					/>
					<TooltipContent>Toggle details sidebar</TooltipContent>
				</Tooltip>
			</div>
		</header>
	);
}
