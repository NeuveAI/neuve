import type { ComponentPropsWithRef } from "react";
import { Toolbar } from "@ui-sdk/react/toolbar";
import { cn } from "../../lib/utils";
import { useMedia } from "../../hooks/use-media";
import { media } from "../../lib/screens";

type Props = ComponentPropsWithRef<"div">;

/** List container for nav items with roving keyboard navigation. Shares tooltip timing across child links. */
function NavList({ className, ref, ...props }: Props) {
	let vertical = useMedia(media.sm);

	return (
		<Toolbar
			ref={ref}
			orientation={vertical ? "vertical" : "horizontal"}
			className={cn(
				"h-fit flex flex-row justify-start gap-1 touch:max-sm:gap-0 max-sm:min-w-0 sm:-m-1 sm:p-1 sm:flex-col sm:overflow-y-auto sm:contain-paint sm:scroll-fade",
				className,
			)}
			{...props}
		/>
	);
}

export { NavList };
