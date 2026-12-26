import { type ComponentPropsWithRef, type KeyboardEvent, useMemo } from "react";
import { cleanLastNewline, getFiletypeFromFileName } from "@workspace/diffs";
import { atom, useAtomValue } from "jotai";

import { cached, highlight } from "../../lib/highlighter";
import { cn } from "../../lib/utils";

import { NumberedSource } from "../code/numbered-source";
import { FilePath } from "../file-path/file-path";

type FileViewProps = Omit<ComponentPropsWithRef<"section">, "children"> & {
	path: string;
	source: string;
};

/** Selects the file's text alone, not the page behind it as well. */
function selectAll(event: KeyboardEvent<HTMLElement>) {
	if (!(event.metaKey || event.ctrlKey) || event.key !== "a") return;
	event.preventDefault();
	getSelection()?.selectAllChildren(event.currentTarget);
}

/** A whole text file, highlighted for the language its name says. */
function FileView({ path, source, className, ...props }: FileViewProps) {
	let text = cleanLastNewline(source);
	let html = useAtomValue(useMemo(() => {
		let language = getFiletypeFromFileName(path);
		let html = atom(cached(text, language));
		html.onMount = set => void highlight(text, language).then(set);
		return html;
	}, [path, text]));

	return (
		<section
			className={cn(
				"flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground",
				className,
			)}
			{...props}
		>
			<header className="flex h-8 shrink-0 items-center gap-2 border-b border-border pr-1 pl-3">
				<div className="min-w-0 flex-1">
					<FilePath path={path} />
				</div>
			</header>
			{/* The dialog puts the keyboard here when it opens, so that it scrolls the text. */}
			<div tabIndex={0} onKeyDown={selectAll} className="min-h-0 flex-1 overflow-auto bg-code outline-none">
				<NumberedSource
					source={text}
					html={html}
					className="py-2 font-['SF_Mono',Monaco,Consolas,'Ubuntu_Mono','Liberation_Mono','Courier_New',monospace] text-[13px]/5 select-text [&_*]:select-text [&_.line]:before:text-[color-mix(in_lab,var(--foreground)_65%,var(--code))]"
				/>
			</div>
		</section>
	);
}

export { FileView };
