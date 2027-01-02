import type { ComponentProps } from "react";
import { Input as InputPrimitive } from "@ui-sdk/react/input";

import { CONTROL } from "../lib/control";
import { cn } from "../lib/utils";

/** A text field. `tall` is for one on a line of its own, in a form or a dialog. */
function Input({ className, type, tall, ...props }: ComponentProps<typeof InputPrimitive> & { tall?: boolean }) {
	return (
		<InputPrimitive
			type={type}
			className={cn(
				CONTROL,
				"h-7 touch:h-touch w-full min-w-0 px-2.5 py-0.5 file:inline-flex file:block-6 file:border-0 file:bg-transparent file:text-xs/relaxed file:font-medium file:text-foreground",
				tall && "h-9 text-sm",
				className,
			)}
			{...props}
		/>
	);
}

export { Input };
