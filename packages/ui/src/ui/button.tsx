import type { ComponentPropsWithRef, MouseEvent } from "react";
import { Button as ButtonPrimitive, type ButtonProps } from "@ui-sdk/react/button";
import type { VariantProps } from "class-variance-authority";

import { buttonVariants } from "../lib/button-variants";
import { cn } from "../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

/**
 * A press runs `onClick` each time: a promise it returns is not waited for, so the button never turns pending.
 *
 * `unavailable` says why the button takes no press now, on hover, on focus and on a tap or a press; the
 * button keeps the keyboard and its press does nothing. Pass `null` while it works, so that it stays the
 * same element when that changes, and leave it out where a button needs no reason.
 */
function Button({
	className,
	variant = "default",
	size = "default",
	onClick,
	unavailable,
	...props
}:
	& Omit<ComponentPropsWithRef<"button">, "onClick">
	& Pick<ButtonProps, "focusableWhenDisabled" | "render">
	& { onClick?: (event: MouseEvent<HTMLElement>) => unknown; unavailable?: string | null }
	& VariantProps<typeof buttonVariants>)
{
	const button = (
		<ButtonPrimitive
			className={cn(buttonVariants({ variant, size }), className)}
			{...props}
			type={unavailable ? "button" : props.type}
			aria-disabled={unavailable ? true : props["aria-disabled"]}
			onClick={(event) => unavailable ? undefined : void onClick?.(event)}
		/>
	);
	if (unavailable === undefined) return button;
	return (
		<Tooltip toggleable disabled={!unavailable}>
			<TooltipTrigger render={button} />
			{unavailable && <TooltipContent className="max-inline-[min(20rem,100vw-1rem)]" collisionPadding={8}>{unavailable}</TooltipContent>}
		</Tooltip>
	);
}

export { Button };
