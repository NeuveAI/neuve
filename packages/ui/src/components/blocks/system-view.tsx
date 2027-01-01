import type { ReactNode } from "react";

import { SYSTEM_HEIGHT, SYSTEM_LABEL_INSET } from "./constants";

function SystemLine({ children, className, height = SYSTEM_HEIGHT }: { children: ReactNode; className?: string; height?: number }) {
	return (
		<div
			className={`flex min-w-0 items-center gap-1 overflow-hidden [--focus-offset:-2px] text-xs ${className || ""}`}
			style={{ blockSize: height, paddingInlineStart: SYSTEM_LABEL_INSET }}
		>
			{children}
		</div>
	);
}

export { SystemLine };
