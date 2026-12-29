import type { ReactNode } from "react";

import { SYSTEM_HEIGHT } from "./constants";

const LABEL_INSET = 4;

function SystemLine({ children, className, height = SYSTEM_HEIGHT }: { children: ReactNode; className?: string; height?: number }) {
	return (
		<div
			className={`flex min-w-0 items-center gap-1 overflow-hidden [--focus-offset:-2px] text-xs ${className || ""}`}
			style={{ blockSize: height, paddingInlineStart: LABEL_INSET }}
		>
			{children}
		</div>
	);
}

function Text({ children }: { children: ReactNode }) {
	return <span className="min-w-0 truncate">{children}</span>;
}

export { SystemLine, Text };
