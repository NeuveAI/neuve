import type { ReactNode } from "react";

import { SYSTEM_HEIGHT } from "./constants";

const LABEL_INSET = 4;

function SystemLine({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div
			className={`flex min-w-0 items-center gap-1 overflow-hidden text-xs ${className || ""}`}
			style={{ blockSize: SYSTEM_HEIGHT, paddingInlineStart: LABEL_INSET }}
		>
			{children}
		</div>
	);
}

function Text({ children }: { children: ReactNode }) {
	return <span className="min-w-0 truncate">{children}</span>;
}

export { SystemLine, Text };
