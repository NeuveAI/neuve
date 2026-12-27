import type { ComponentPropsWithRef, MouseEvent } from "react";
import { Button as ButtonPrimitive, type ButtonProps } from "@ui-sdk/react/button";
import type { VariantProps } from "class-variance-authority";

import { buttonVariants } from "../lib/button-variants";
import { cn } from "../lib/utils";

/** A press runs `onClick` each time: a promise it returns is not waited for, so the button never turns pending. */
function Button({
	className,
	variant = "default",
	size = "default",
	onClick,
	...props
}:
	& Omit<ComponentPropsWithRef<"button">, "onClick">
	& Pick<ButtonProps, "focusableWhenDisabled" | "render">
	& { onClick?: (event: MouseEvent<HTMLElement>) => unknown }
	& VariantProps<typeof buttonVariants>)
{
	return (
		<ButtonPrimitive
			className={cn(buttonVariants({ variant, size }), className)}
			onClick={(event) => void onClick?.(event)}
			{...props}
		/>
	);
}

export { Button };
