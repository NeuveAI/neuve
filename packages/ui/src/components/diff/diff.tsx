import { useMemo } from "react";
import type { FileDiffMetadata } from "@workspace/diffs";

import { diffOptions, type DiffOptionsOverride, parseDiff } from "../../lib/highlighter";
import { cn } from "../../lib/utils";
import { DiffCode } from "./diff-code";

type DiffProps = {
	/** Unified-diff patch text for a single file. */
	patch: string;
	className?: string;
	streaming?: boolean;
	height?: number;
	file?: FileDiffMetadata | null;
	hunkSeparators?: DiffOptionsOverride["hunkSeparators"];
	/** `wrap` breaks long lines instead of scrolling them. */
	overflow?: DiffOptionsOverride["overflow"];
};

function metadataText(file: FileDiffMetadata) {
	if (file.type === "rename-pure") {
		return file.prevName ? `Renamed from ${file.prevName}` : "File renamed";
	}
	if (file.type === "new") return "Empty file added";
	if (file.type === "deleted") return "Empty file deleted";
	return "Only file metadata changed";
}

/** Standalone viewer for one file's patch. */
function Diff({
	patch,
	className,
	streaming = false,
	height,
	file,
	hunkSeparators,
	overflow,
}: DiffProps) {
	let parsed = useMemo(() => file === undefined ? parseDiff(patch) : file, [file, patch]);
	let options = useMemo(
		() =>
			diffOptions("unified", {
				...(hunkSeparators && { hunkSeparators }),
				...(overflow && { overflow }),
			}),
		[hunkSeparators, overflow],
	);

	if (streaming) {
		return (
			<pre
				className={cn(
					"m-0 rounded-lg scrollbar-none overflow-x-auto overflow-y-hidden border border-border bg-code px-3 pt-2 pb-0.5 font-mono text-xs leading-5 whitespace-pre select-text contain-content",
					className,
				)}
				style={{
					blockSize: height,
					boxSizing: "border-box",
				}}
			>
				{patch}
			</pre>
		);
	}

	if (!parsed) {
		return (
			<div
				className={cn(
					"rounded-lg overflow-hidden border border-border bg-muted px-3 text-xs text-muted-foreground",
					height === undefined ? "py-2" : "pt-2 pb-0.5 leading-5",
					className,
				)}
				style={{
					blockSize: height,
					boxSizing: "border-box",
				}}
			>
				Invalid or empty patch
			</div>
		);
	}

	if (parsed.hunks.length === 0) {
		return (
			<div
				className={cn(
					"rounded-lg overflow-hidden border border-border bg-code px-3 text-xs text-muted-foreground",
					height === undefined
						? "grid min-h-16 place-items-center py-2"
						: "pt-2 pb-0.5 leading-5",
					className,
				)}
				style={{
					blockSize: height,
					boxSizing: "border-box",
				}}
			>
				{metadataText(parsed)}
			</div>
		);
	}

	return (
		<DiffCode
			file={parsed}
			options={options}
			className={cn("rounded-lg border border-border overflow-hidden", className)}
			style={{
				blockSize: height,
				boxSizing: "border-box",
			}}
		/>
	);
}

export { Diff };
