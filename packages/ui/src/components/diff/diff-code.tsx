import { type CSSProperties, type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import {
	FileDiff,
	type FileDiffMetadata,
	type FileDiffOptions,
	getMeasuredScrollbarGutter,
	VirtualizedFileDiff,
	type Virtualizer,
} from "@workspace/diffs";

import { controlHeight } from "../../lib/control-height";
import { cn } from "../../lib/utils";

declare module "react" {
	namespace JSX {
		interface IntrinsicElements {
			/** Host element of the @workspace/diffs renderer (shadow DOM). */
			"diffs-container": DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement>;
		}
	}
}

/** Heights the lines are drawn at, from which a virtualizer places the ones it leaves out. */
const METRICS = {
	diffHeaderHeight: 0,
	hunkLineCount: 8,
	lineHeight: 24,
	paddingTop: 0,
	spacing: 0,
};

type DiffCodeProps = {
	file: FileDiffMetadata;
	/** New options draw the diff afresh, so keep the same object while nothing in it changes. */
	options: FileDiffOptions<undefined, undefined>;
	/** Draws only the lines near its view. Without one, every line is drawn. */
	virtualizer?: Virtualizer;
	/** Keeps what draws the lines once this is gone, so that drawn again they are as the reader left them. */
	drawn?: RefObject<FileDiff | null>;
	className?: string;
	style?: CSSProperties;
};

/** One file's changed lines, drawn by @workspace/diffs into an element React keeps. */
function DiffCode({ file, options, virtualizer, drawn: kept, className, style }: DiffCodeProps) {
	let host = useRef<HTMLElement | null>(null);
	let own = useRef<FileDiff | null>(null);
	let drawn = kept ?? own;

	let attach = useCallback((element: HTMLElement) => {
		host.current = element;
		drawn.current?.virtualizedSetup();
		return () => {
			drawn.current?.cleanUp(!!kept);
			if (!kept) drawn.current = null;
			// The next diff drawn here starts from an empty element.
			for (let child of [...element.shadowRoot!.children]) {
				if (!(child instanceof HTMLSlotElement)) child.remove();
			}
		};
	}, [virtualizer, drawn, kept]);

	useLayoutEffect(() => {
		// The sideways scrollbar takes height below the lines, unless it lies over them. Wrapped lines have none.
		let bar = options.overflow === "wrap" ? 0 : getMeasuredScrollbarGutter(host.current!.shadowRoot!) ?? 0;
		let metrics = { ...METRICS, hunkSeparatorHeight: controlHeight(32), paddingBottom: bar };
		let diff = drawn.current ??= virtualizer
			? new VirtualizedFileDiff(options, virtualizer, metrics, undefined, true)
			: new FileDiff(options, undefined, true);
		// Changed in place, so that the virtualizer can keep the reader's line.
		if (diff.options !== options) virtualizer?.keepPlace();
		if (diff instanceof VirtualizedFileDiff) diff.setMetrics(metrics);
		diff.setOptions(options);
		diff.render({ fileContainer: host.current!, fileDiff: file });
		// Its lines can wait for a language to load, and mustn't push what is below them once drawn.
		if (diff instanceof VirtualizedFileDiff) host.current!.style.minBlockSize = `${diff.height}px`;
	}, [virtualizer, options, file, drawn]);

	return (
		<diffs-container
			ref={attach}
			// Its lines come and go; it stays, and so can hold the keyboard while they are scrolled past.
			tabIndex={0}
			className={cn("scheme-light outline-none dark:scheme-dark", className)}
			style={style}
		/>
	);
}

export { DiffCode };
