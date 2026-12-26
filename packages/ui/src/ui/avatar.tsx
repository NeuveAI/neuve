import type { ComponentProps } from "react";
import {
	Avatar as AvatarPrimitive,
	AvatarFallback as AvatarFallbackPrimitive,
	AvatarImage as AvatarImagePrimitive,
} from "@ui-sdk/react/avatar";

import { cn } from "../lib/utils";

/** A round picture of someone, with the fallback in its place until the picture has loaded. */
function Avatar({
	className,
	size = "default",
	...props
}: ComponentProps<typeof AvatarPrimitive> & {
	size?: "default" | "sm";
}) {
	return (
		<AvatarPrimitive
			data-slot="avatar"
			data-size={size}
			className={cn(
				"group/avatar relative flex size-8 shrink-0 overflow-hidden rounded-full select-none contain-strict data-[size=sm]:size-4",
				className,
			)}
			{...props}
		/>
	);
}

function AvatarImage({ className, ...props }: ComponentProps<typeof AvatarImagePrimitive>) {
	return (
		<AvatarImagePrimitive
			data-slot="avatar-image"
			className={cn(
				"aspect-square size-full rounded-full object-cover",
				className,
			)}
			{...props}
		/>
	);
}

function AvatarFallback({ className, ...props }: ComponentProps<typeof AvatarFallbackPrimitive>) {
	return (
		<AvatarFallbackPrimitive
			data-slot="avatar-fallback"
			className={cn(
				"flex size-full items-center justify-center rounded-full bg-(--nv-raised-2) text-xs font-semibold text-foreground group-data-[size=sm]/avatar:text-2xs group-data-[size=sm]/avatar:font-medium",
				className,
			)}
			{...props}
		/>
	);
}

export { Avatar, AvatarFallback, AvatarImage };
