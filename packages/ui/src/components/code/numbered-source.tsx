import { type CSSProperties, useMemo } from "react";

import { cn } from "../../lib/utils";

type NumberedSourceProps = {
	source: string;
	/** The same source highlighted by Shiki, once it is ready. */
	html?: string;
	className?: string;
};

/** Source with each line's number beside it, which stays put when long lines scroll sideways and is
 *  never part of a selection. */
function NumberedSource({ source, html, className }: NumberedSourceProps) {
	let lines = source.split("\n");
	// React writes the lines again when this object is another one, which would drop a selection in them.
	let highlighted = useMemo(() => html ? { __html: html } : undefined, [html]);
	return (
		<div
			className={cn(
				"overflow-x-auto tab-2 [counter-reset:line] [&_code]:block [&_code]:w-max [&_code]:min-w-full [&_pre]:m-0! [&_pre]:bg-transparent! [&_pre]:[font-family:inherit] [&_pre]:whitespace-pre [&_code]:[font-family:inherit]",
				"[&_.line]:before:sticky [&_.line]:before:left-0 [&_.line]:before:mr-[1ch] [&_.line]:before:inline-block [&_.line]:before:w-[calc(var(--digits)*1ch+26px)] [&_.line]:before:bg-code [&_.line]:before:pr-2.5 [&_.line]:before:text-right [&_.line]:before:text-muted-foreground/75 [&_.line]:before:content-[counter(line)] [&_.line]:before:[counter-increment:line]",
				className,
			)}
			style={{ "--digits": String(lines.length).length } as CSSProperties}
		>
			{highlighted
				? <div dangerouslySetInnerHTML={highlighted} />
				: (
					<pre>
						<code>
							{lines.map((line, index) => (
								<span key={index}>
									<span className="line">{line}</span>
									{"\n"}
								</span>
							))}
						</code>
					</pre>
				)}
		</div>
	);
}

export { NumberedSource };
