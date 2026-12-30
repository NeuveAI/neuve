import type { ComponentProps } from "react";
import { Input as InputPrimitive } from "@ui-sdk/react/input";

import { CONTROL } from "../lib/control";
import { cn } from "../lib/utils";

function Input({ className, type, ...props }: ComponentProps<typeof InputPrimitive>) {
	return (
		<InputPrimitive
			type={type}
			className={cn(
				CONTROL,
				"h-7 touch:h-touch w-full min-w-0 px-2 py-0.5 file:inline-flex file:block-6 file:border-0 file:bg-transparent file:text-xs/relaxed file:font-medium file:text-foreground",
				className,
			)}
			{...props}
		/>
	);
}

export { Input };
