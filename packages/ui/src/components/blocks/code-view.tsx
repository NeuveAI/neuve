import { Fragment, useEffect, useMemo, useRef } from "react";

import { BOX_MARGIN, CODE_FONT, CODE_LINE_HEIGHT } from "./constants";

/** A message's code in plain ink, in a box of `height` that `code.tsx` measures. */
function CodeView(
	{ source, language, streaming = false, height }: {
		source: string;
		language?: string;
		streaming?: boolean;
		height: number;
	},
) {
	return (
		<div
			className={`flex flex-col overflow-hidden rounded-lg border border-border bg-card text-foreground contain-strict [&_*]:select-text${
				streaming ? " streaming-live" : ""
			}`}
			style={{ blockSize: height, marginBlock: BOX_MARGIN }}
		>
			{language && <div className="shrink-0 truncate px-3 pt-2 text-xs/4 text-muted-foreground">{language}</div>}
			<pre
				data-scroller
				className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden px-3 pt-2 tab-4"
				style={{ font: CODE_FONT, lineHeight: `${CODE_LINE_HEIGHT}px` }}
			>
				{streaming ? <CodeStream source={source} /> : source}
			</pre>
		</div>
	);
}

function rows(source: string) {
	let offset = 0;
	return source.split("\n").map(line => {
		let key = String(offset);
		offset += line.length + 1;
		return { key, line };
	});
}

function CodeStream({ source }: { source: string }) {
	let list = useMemo(() => rows(source), [source]);
	let edge = useRef(list.length);

	useEffect(() => {
		edge.current = list.length;
	}, [list.length]);

	return (
		<>
			{list.map(({ key, line }, i) => (
				<Fragment key={key}>
					<span className={i >= edge.current ? "stream-token stream-token-new" : "stream-token"}>
						{line}
					</span>
					{i < list.length - 1 && "\n"}
				</Fragment>
			))}
		</>
	);
}

export { CodeView };
