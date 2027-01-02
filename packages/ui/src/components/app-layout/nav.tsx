import type { ComponentPropsWithRef, ReactNode } from "react";

import { useLayoutNav } from "../layout/layout";
import { cn } from "../../lib/utils";

/** Access the nav state from any child component. */
function useNav() {
	return useLayoutNav();
}

type Props = ComponentPropsWithRef<"nav"> & {
	footer?: ReactNode;
	header?: ReactNode;
};

/**
 * Application nav with grouped navigation, an optional footer, and an optional header above it all, which gives way
 * to the window's own buttons where the desktop app shows them, and to the links on a phone.
 * Must be used within a Layout component.
 */
function Nav({
	footer,
	header,
	children,
	className,
	ref,
	...props
}: Props) {
	let { open } = useNav();

	return (
		<nav
			ref={ref}
			data-axis="x"
			data-state={open ? "expanded" : "collapsed"}
			className={cn(
				// Across a phone, large text leaves each button what the bar has room for, and never less than a finger.
				"max-sm:[--spacing-touch:clamp(44px,15cqw,2.75rem)]",
				"px-0.5 -mx-0.5 @container/nav group/nav layout:nav gap-2 sm:gap-3.5 sm:pr-2 sm:data-[state=expanded]:pr-2.5 relative max-sm:scroll-fade electrobun-webkit-app-region-no-drag",
				className,
			)}
			{...props}
		>
			{header && <header className="flex h-8.5 shrink-0 items-center max-sm:hidden">{header}</header>}
			{children}
			{footer && (
				<footer className="flex shrink-0 gap-2 touch:gap-1 max-sm:relative max-sm:z-1 sm:flex-col sm:items-start sm:gap-2 sm:mt-auto sm:pb-0.5 sm:@min-[5rem]/nav:flex-row-reverse sm:@min-[5rem]/nav:items-center">
					{footer}
				</footer>
			)}
		</nav>
	);
}

export { Nav };
