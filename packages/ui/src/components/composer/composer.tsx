import { type ComponentPropsWithRef, useEffect, useEffectEvent, useRef } from "react";
import { FileInput, type FileInputController, FileInputDropzone } from "@ui-sdk/react/file-input";
import { toast } from "@ui-sdk/react/toast";
import { refuseLink } from "../../lib/refuse-link";
import { cn } from "../../lib/utils";

import { IconArrowDownToLineMicro } from "../../icons";

type DivProps = ComponentPropsWithRef<"div">;

/** Main input area between the header and footer rows. */
function Input({ className, ref, ...props }: DivProps) {
	return (
		<div
			ref={ref}
			className={cn("composer:input row-start-3 flex min-h-13 flex-col contain-content", className)}
			data-slot="input"
			{...props}
		/>
	);
}

/** Bottom row for actions, model selector, and send, which wraps where the box is too narrow for one. */
function Footer({ className, ref, ...props }: DivProps) {
	return (
		<div
			ref={ref}
			className={cn(
				"composer:footer row-start-4 flex flex-wrap items-center gap-0.5 px-2 pt-1 pb-2",
				className,
			)}
			{...props}
		/>
	);
}

type HeaderProps = DivProps & {
	/** Whether the header is expanded. */
	open?: boolean;
};

/** The row above the input, as tall as what it holds. */
function Header({ className, ref, open = true, children, ...props }: HeaderProps) {
	return (
		<div
			ref={ref}
			className={cn(
				"composer:header row-start-2 grid transition-[grid-template-rows] duration-100 ease-out motion-reduce:transition-none",
				open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
			)}
			inert={open ? undefined : true}
			{...props}
		>
			<div className="min-h-0 overflow-hidden">
				<div className={cn("px-2 pt-1.5", className)}>{children}</div>
			</div>
		</div>
	);
}

type BodyProps = Omit<DivProps, "ref"> & {
	/** Opens the system's file picker for `onFiles`. */
	picker: FileInputController;
	/** Called with files picked, pasted into the body or dropped on the page. While unset, files are refused. */
	onFiles?: (files: File[]) => void;
};

/** The picked files live in the caller's attachments, so the file input itself holds none. */
const NO_FILES: File[] = [];

/** Bordered wrapper grouping Header, Input, and Footer that takes files. */
function Body({ className, picker, onFiles, children, ...props }: BodyProps) {
	let body = useRef<HTMLDivElement>(null);

	/** Refuses dropped folders, which the file input would open and read. Files beside them attach before the drop ends. */
	let refuseFolders = useEffectEvent((event: DragEvent) => {
		let items = Array.from(event.dataTransfer?.items ?? []).filter(item => item.kind === "file");
		let folders = items.flatMap(item => item.webkitGetAsEntry() ?? []).filter(entry => entry.isDirectory);
		let zone = event.target instanceof Element && event.target.closest("[data-slot=file-input-dropzone]");
		if (!onFiles || !folders.length || (zone && zone !== body.current)) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		let files = items.flatMap(item => item.webkitGetAsEntry()?.isDirectory ? [] : item.getAsFile() ?? []);
		toast(folders.length === 1 ? `${folders[0]!.name} wasn't attached` : `${folders.length} folders weren't attached`, {
			description: "Only images, text files, and PDFs can be attached.",
		});
		if (files.length) onFiles(files);
	});

	useEffect(() => {
		let page = new AbortController();
		let { signal } = page;
		document.addEventListener("dragover", refuseLink, { signal });
		document.addEventListener("drop", event => refuseFolders(event), { capture: true, signal });
		return () => page.abort();
	}, []);

	return (
		<FileInput
			className="contents"
			controller={picker}
			multiple
			disabled={!onFiles}
			value={NO_FILES}
			onValueChange={(_, { added }) => onFiles?.(added)}
		>
			<FileInputDropzone
				ref={body}
				className={cn(
					"composer:body peer grid min-w-0 grid-cols-1 grid-rows-subgrid overflow-clip rounded-xl border border-edge bg-card transition-colors duration-300 [grid-area:1/1/span_4]",
					className,
				)}
				{...props}
			>
				{children}
			</FileInputDropzone>
			{/* Beside the body, as a drop inside nested zones belongs to neither. */}
			<FileInputDropzone
				target="document"
				className="pointer-events-none z-20 hidden [grid-area:1/1/span_4] *:[grid-area:1/1] data-dragging:grid"
			>
				{({ dragging }) => dragging && (
					<>
						<div className="flex items-center justify-center gap-2 rounded-xl bg-background/80 text-sm text-muted-foreground backdrop-blur-sm">
							<IconArrowDownToLineMicro className="size-4" />
							Drop your files here.
						</div>
						<div className="composer:glow-border text-accent opacity-0 transition-opacity duration-300 [.peer[data-dragging]~*>&]:opacity-50" />
					</>
				)}
			</FileInputDropzone>
		</FileInput>
	);
}

/**
 * Chat message composer with text input and actions. Its four rows are the files, Header, Input and Footer. A grid
 * around it lends it four of its own through `row-span-4 grid-rows-subgrid`, so that what stands beside it shares their height.
 */
function Root({ className, ref, ...props }: DivProps) {
	return (
		<div
			ref={ref}
			className={cn(
				"composer:root grid grid-cols-1 grid-rows-[auto_auto_1fr_auto] contain-style",
				className,
			)}
			{...props}
		/>
	);
}

/** Chat message composer with header, input area, and toolbar. */
export const Composer: typeof Root & {
	Body: typeof Body;
	Header: typeof Header;
	Input: typeof Input;
	Footer: typeof Footer;
} = Object.assign(Root, {
	Body,
	Header,
	Input,
	Footer,
});
