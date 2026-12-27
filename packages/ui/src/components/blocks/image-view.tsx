import { type CSSProperties, type ReactNode } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import { IconCopy, IconExpand } from "../../icons";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "../../ui/context-menu";
import { Dialog, DialogContent, DialogTitle } from "../../ui/dialog";
import { cell, DEFAULT_H, DEFAULT_W, GRID_GAP, type Item, type Picture } from "./image-layout";

function ImageView(
	{ src, w, h, alt, width, fit: objectFit = "cover", cors }: {
		src: string;
		w: number;
		h: number;
		alt: string;
		width: number;
		fit?: "cover" | "contain";
		/** Load it as a CORS request, without credentials, so the page may read it back. */
		cors?: boolean;
	},
) {
	let scale = Math.min(1, width / w);
	let fit = Math.round(w * scale);
	let height = Math.round(h * scale);

	if (!src) {
		return (
			<div
				className="rounded-lg flex items-end p-3 contain-strict shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]"
				style={{
					inlineSize: fit,
					maxInlineSize: "100%",
					blockSize: height,
					background: "linear-gradient(135deg, var(--muted) 0%, var(--border) 100%)",
				}}
			>
				<span className="text-xs text-muted-foreground">{alt} ({w}×{h})</span>
			</div>
		);
	}

	return (
		<ImageOpen
			src={src}
			alt={alt}
			cors={cors}
			style={{ inlineSize: fit, maxInlineSize: "100%", blockSize: height, contain: "strict" }}
		>
			<img
				src={src}
				alt={alt}
				crossOrigin={cors ? "anonymous" : undefined}
				className="size-full rounded-lg shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]"
				style={{ objectFit }}
			/>
		</ImageOpen>
	);
}

function ImageGrid(
	{ count, height, items, scale, width }: {
		count: number;
		height: number;
		items: Item[];
		scale: number;
		width: number;
	},
) {
	let size = cell(width, scale);

	return (
		<div
			className="grid overflow-hidden contain-content"
			style={{
				blockSize: height,
				gap: GRID_GAP,
				gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
			}}
		>
			{items.map((item) => (
				<GridImage
					key={item.key}
					image={item.image}
					height={size}
					index={item.index}
					span={count === 3 && item.index === 2}
				/>
			))}
		</div>
	);
}

function GridImage(
	{ image, height, index, span }: {
		image: Picture;
		height: number;
		index: number;
		span?: boolean;
	},
) {
	let w = image.width || DEFAULT_W;
	let h = image.height || DEFAULT_H;
	let alt = image.alt || "";

	if (!image.src) {
		return (
			<div
				className="rounded-lg flex items-end p-3 bg-muted shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]"
				data-index={index}
				style={{
					blockSize: height,
					gridColumn: span ? "span 2" : undefined,
				}}
			>
				<span className="text-xs text-muted-foreground">{alt} ({w}×{h})</span>
			</div>
		);
	}

	return (
		<ImageOpen
			src={image.src}
			alt={alt}
			style={{ blockSize: height, gridColumn: span ? "span 2" : undefined }}
		>
			<img
				src={image.src}
				alt={alt}
				data-index={index}
				className="rounded-lg size-full object-cover shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)]"
			/>
		</ImageOpen>
	);
}

/**
 * Opens a timeline image at full size. Both the thumbnail and the preview replace the webview's
 * context menu, whose "Open Image in New Window" has no window to open.
 */
function ImageOpen(
	{ src, alt, cors, style, children }: {
		src: string;
		alt: string;
		cors?: boolean;
		style: CSSProperties;
		children: ReactNode;
	},
) {
	let [open, setOpen] = useLocalAtom(() => false);
	let [actual, setActual] = useLocalAtom(() => false);
	// Inline and root-relative (same-origin) images can be read back; another origin's only with its CORS consent.
	let readable = cors || src.startsWith("data:") || (src.startsWith("/") && !src.startsWith("//"));
	let show = () => {
		setActual(false);
		setOpen(true);
	};

	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger
					render={<button type="button" aria-label={`Open ${alt || "image"}`} />}
					className="block w-full cursor-zoom-in rounded-lg"
					style={style}
					onClick={show}
				>
					{children}
				</ContextMenuTrigger>
				<ContextMenuContent className="inline-36">
					<ContextMenuItem onClick={show}>
						<IconExpand />
						Open Image
					</ContextMenuItem>
					{readable && <CopyImage src={src} />}
				</ContextMenuContent>
			</ContextMenu>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="top-4 w-fit max-w-[calc(100vw-2rem)] p-0 [--dialog-top:1rem] sm:max-w-[calc(100vw-2rem)]">
					<DialogTitle className="sr-only">{alt || "Image"}</DialogTitle>
					{/* Cross-origin images have no items, so the menu stays closed and only the native one is suppressed. */}
					<ContextMenu>
						<ContextMenuTrigger
							disabled={!readable}
							render={<img src={src} alt={alt} crossOrigin={cors ? "anonymous" : undefined} />}
							className={actual
								? "max-w-none cursor-zoom-out"
								: "max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] cursor-zoom-in"}
							onClick={() => setActual(!actual)}
							onContextMenu={readable ? undefined : (event) => event.preventDefault()}
						/>
						<ContextMenuContent className="inline-36">
							<CopyImage src={src} />
						</ContextMenuContent>
					</ContextMenu>
				</DialogContent>
			</Dialog>
		</>
	);
}

function CopyImage({ src }: { src: string }) {
	return (
		<ContextMenuItem onClick={() => copy(src)}>
			<IconCopy />
			Copy Image
		</ContextMenuItem>
	);
}

/** Safari's clipboard only takes PNG images. */
function copy(src: string) {
	void navigator.clipboard.write([new ClipboardItem({ "image/png": png(src) })]);
}

async function png(src: string): Promise<Blob> {
	let bitmap = await createImageBitmap(await (await fetch(src)).blob());
	let canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
	canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
	bitmap.close();
	return canvas.convertToBlob({ type: "image/png" });
}

export { ImageGrid, ImageView };
