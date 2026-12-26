import type { ReactNode, Ref } from "react";

/** A tab with nothing to draw but a line in its middle, or nothing at all. */
export function Note({ children, ref }: { children?: ReactNode; ref?: Ref<HTMLElement> }) {
	return (
		<section
			ref={ref}
			className="grid h-full min-h-0 place-items-center bg-background px-4 text-center text-sm text-muted-foreground"
		>
			{children}
		</section>
	);
}
