import { type ComponentPropsWithRef, useEffect, useEffectEvent, useRef } from "react";
import { FileInput, type FileInputController, FileInputDropzone } from "@ui-sdk/react/file-input";
import { toast } from "@ui-sdk/react/toast";
import { animate, m as motion, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { refuseLink } from "../../lib/refuse-link";
import { cn } from "../../lib/utils";

import { IconArrowDownToLineMicro } from "../../icons";

type DivProps = ComponentPropsWithRef<"div">;

type AttachmentsProps = DivProps & {
	/** Whether the tray is visible above the composer. */
	open?: boolean;
};

/** Top attachments row above the composer header. */
function Attachments({ className, children, open = false, ref }: AttachmentsProps) {
	return (
		<div
			ref={ref}
			data-open={open || undefined}
			inert={open ? undefined : true}
			className={cn(
				"composer:attachments group/tray pointer-events-none absolute inset-x-0 top-0 flex -translate-y-full items-end px-4 opacity-0 transition-opacity duration-150 ease-out contain-layout contain-style *:pointer-events-auto data-[open]:opacity-100",
				className,
			)}
		>
			<div className="relative w-full translate-y-[80%] p-2 transition-transform duration-200 ease-out motion-reduce:transition-none group-data-[open]/tray:translate-y-[40%] group-data-[open]/tray:hover:translate-y-[20%] hover:delay-150 after:absolute after:inset-x-0 after:bottom-0 after:h-3/4 after:rounded-t-lg after:bg-muted after:shadow-composer-tray">
				{children}
			</div>
		</div>
	);
}

/** Main input area between the header and footer rows. */
function Input({ className, ref, ...props }: DivProps) {
	return (
		<div
			ref={ref}
			className={cn("composer:input contain-content", className)}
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
				"composer:footer flex flex-wrap items-center gap-0.5 px-2 pt-1 pb-2",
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
				"composer:header grid transition-[grid-template-rows] duration-100 ease-out motion-reduce:transition-none",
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
					"composer:body peer relative z-10 min-w-0 overflow-clip rounded-xl border border-edge bg-card transition-colors duration-300 [grid-area:composer]",
					className,
				)}
				{...props}
			>
				{children}
			</FileInputDropzone>
			{/* Beside the body, as a drop inside nested zones belongs to neither. */}
			<FileInputDropzone
				target="document"
				className="pointer-events-none z-20 hidden [grid-area:composer] *:[grid-area:1/1] data-dragging:grid"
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

type GlowProps = {
	/** AnalyserNode for mic-reactive pulsing. */
	analyser?: AnalyserNode | null;
	/** Whether the glow is active (e.g. recording). */
	active?: boolean;
};

/** Mic-reactive recording glow behind the composer body. */
function Glow({ analyser = null, active = false }: GlowProps) {
	let still = useReducedMotion();
	let raw = useMotionValue(0);
	let glow = useMotionValue(0);

	useEffect(() => {
		let controls = animate(glow, active ? 1 : 0, { duration: 0.3 });
		return () => controls.stop();
	}, [active, glow]);

	useEffect(() => {
		if (!analyser) return;
		raw.set(0);
		let data = new Uint8Array(analyser.frequencyBinCount);
		let raf = 0;
		function tick() {
			analyser!.getByteFrequencyData(data);
			let sum = 0;
			for (let i = 0; i < data.length; i++) sum += data[i];
			raw.set(Math.min(1, sum / data.length / 255 * 3));
			raf = requestAnimationFrame(tick);
		}
		raf = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(raf);
	}, [analyser, raw]);

	let o1 = useTransform([glow, raw], ([a, l]: number[]) => a * (0.1 + l * 0.6));
	let s1 = useTransform([glow, raw], ([a, l]: number[]) => 0.97 + a * (0.03 + l * 0.02));
	let o2 = useTransform([glow, raw], ([a, l]: number[]) => a * (0.08 + l * 0.7));
	let o3 = useTransform([glow, raw], ([a, l]: number[]) => a * (0.06 + l * 0.5));
	let s3 = useTransform([glow, raw], ([a, l]: number[]) => 1 + a * l * 0.015);

	return (
		<>
			<motion.div
				className="pointer-events-none z-0 rounded-2xl bg-red-500/10 blur-xl [grid-area:composer]"
				style={{ opacity: o1, scale: still ? 1 : s1 }}
			/>
			<motion.div
				className="pointer-events-none z-0 rounded-2xl bg-rose-400/15 blur-lg [grid-area:composer]"
				style={{ opacity: o2 }}
			/>
			<motion.div
				className="pointer-events-none z-0 rounded-2xl bg-orange-500/8 blur-xl [grid-area:composer]"
				style={{ opacity: o3, scale: still ? 1 : s3 }}
			/>
		</>
	);
}

/** Chat message composer with text input and actions. */
function Root({ className, ref, ...props }: DivProps) {
	return (
		<div
			ref={ref}
			className={cn(
				"composer:root grid [grid-template-areas:'composer'] contain-layout contain-style",
				className,
			)}
			{...props}
		/>
	);
}

/** Chat message composer with header, input area, and toolbar. */
export const Composer: typeof Root & {
	Attachments: typeof Attachments;
	Body: typeof Body;
	Glow: typeof Glow;
	Header: typeof Header;
	Input: typeof Input;
	Footer: typeof Footer;
} = Object.assign(Root, {
	Attachments,
	Body,
	Glow,
	Header,
	Input,
	Footer,
});
