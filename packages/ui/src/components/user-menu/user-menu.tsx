import type { ComponentPropsWithRef, ReactNode } from "react";
import * as format from "../../lib/format";

import { Avatar, AvatarFallback, AvatarImage } from "../../ui/avatar";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { useMedia } from "../../hooks/use-media";
import { media } from "../../lib/screens";
import { cn } from "../../lib/utils";

type Props = Omit<ComponentPropsWithRef<"button">, "children"> & {
	/** Display name used for the avatar alt text and fallback. */
	name: string;
	/** GitHub handle, when the current identity has been linked to GitHub; null where it can't be, which leaves GitHub out of the menu. */
	handle?: string | null;
	/** Avatar image URL; defaults to the GitHub avatar for `handle`. */
	avatar?: string;
	/** Alignment for the dropdown content, which opens above the button across a phone. */
	align?: "start" | "center" | "end";
	/** Side for the dropdown content. */
	side?: "top" | "right" | "bottom" | "left";
	/** Fires when the GitHub profile item is selected. */
	onProfile?: () => void;
	/** Fires when the Settings item is selected. */
	onSettings?: () => void;
	/** Extra menu items rendered below Settings. */
	children?: ReactNode;
};

/** Avatar that opens a dropdown with account actions, beside the name where the navigation is wide. */
function UserMenu({
	name,
	handle,
	avatar = handle ? format.avatar(handle) : undefined,
	align = "start",
	side = "bottom",
	onProfile,
	onSettings,
	children,
	className,
	"aria-label": label = "Open account menu",
	ref,
	...rest
}: Props) {
	let profile = onProfile || (handle
		? () => window.open(`https://github.com/${handle}`, "_blank", "noopener,noreferrer")
		: undefined);

	let wide = useMedia(media.sm);

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				ref={ref}
				aria-label={label}
				className={cn(
					"group flex h-8 min-w-8 touch:h-touch touch:min-w-touch items-center justify-center gap-2 overflow-hidden rounded-full select-none sm:@min-[5rem]/nav:flex-1 sm:@min-[5rem]/nav:justify-start sm:@min-[5rem]/nav:touch:pl-1.5 hover:bg-[light-dark(#e6dfd0,var(--sidebar-press))]",
					"transition-[scale] duration-150 ease-out will-change-transform active:scale-[0.96] data-open:scale-[0.98] motion-reduce:scale-100 motion-reduce:transition-none",
					"-outline-offset-2",
					className,
				)}
				{...rest}
			>
				<Avatar>
					{avatar && <AvatarImage src={avatar} alt={name} />}
					<AvatarFallback className="tracking-[0.02em]" style={{ backgroundColor: format.face(name) }}>{format.initials(name)}</AvatarFallback>
				</Avatar>
				<span className="hidden min-w-0 truncate pr-2 text-sm font-medium sm:@min-[5rem]/nav:block">{name}</span>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align={wide ? align : "end"}
				side={wide ? side : "top"}
				sideOffset={8}
				className="inline-[max-content] min-inline-36 max-inline-[calc(100vw-1rem)]"
			>
				<DropdownMenuGroup>
					{handle !== null && <DropdownMenuItem onClick={profile} disabled={!profile}>GitHub profile</DropdownMenuItem>}
					<DropdownMenuItem onClick={onSettings} disabled={!onSettings}>Settings</DropdownMenuItem>
					{children}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export { UserMenu };
