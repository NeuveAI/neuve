import type { ReactNode } from "react";

/** A command, a file name or another word of code inside a sentence. */
export function CodeChip({ children }: { children: ReactNode }) {
	return <code className="rounded-sm bg-muted box-decoration-clone px-1.5 font-mono text-xs/4.5 text-foreground">{children}</code>;
}
