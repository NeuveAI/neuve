import {
	type ComponentPropsWithRef,
	createContext,
	type CSSProperties,
	type Dispatch,
	type ReactNode,
	type Ref,
	type SetStateAction,
	use,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";

import { cn } from "../../lib/utils";
import { Divider } from "../divider";
import { useClickOutside } from "../../hooks/use-click-outside";
import { useLocalAtom } from "../../hooks/use-local-atom";
import { useMedia } from "../../hooks/use-media";
import { media } from "../../lib/screens";
import { useSuppressMotion } from "../../hooks/use-suppress-motion";
import { ResizeGrip } from "../../ui/resize-grip";

type ToggleContextValue = {
	open: boolean;
	collapsible?: boolean;
	setOpen: Dispatch<SetStateAction<boolean>>;
};

type LeftWidthContextValue = {
	/** Current left sidebar width in pixels (clamped to `[min, max]`). */
	width: number;
	/** Narrowest allowed width in pixels. */
	min: number;
	/** Widest allowed width in pixels. */
	max: number;
	/** Commit a new width without a slide; the value is clamped to `[min, max]`. */
	setWidth: (value: number) => void;
	/** Reset the width to its default. */
	reset: () => void;
	/** Draw a width without keeping it, while the grip is dragged. */
	show: (value: number) => void;
};

type LayoutContextValue = {
	nav: ToggleContextValue;
	left: ToggleContextValue;
	right: ToggleContextValue;
};

type LayoutState = {
	nav: "expanded" | "collapsed";
	left: "expanded" | "collapsed";
	right: "expanded" | "collapsed";
};

const NavContext = createContext<ToggleContextValue | null>(null);
const LeftContext = createContext<ToggleContextValue | null>(null);
const RightContext = createContext<ToggleContextValue | null>(null);
const LeftWidthContext = createContext<LeftWidthContextValue | null>(null);

/** Default width of the left sidebar in pixels (matches the CSS `--panel-left-width`). */
const DEFAULT_LEFT_WIDTH = 200;
/** Narrowest the left sidebar can be dragged, in pixels. */
const MIN_LEFT_WIDTH = 200;
/** Widest the left sidebar can be dragged, in pixels. */
const MAX_LEFT_WIDTH = 480;
/** What the left sidebar leaves the main panel, in pixels (matches the CSS `--_panel-main`). */
const MIN_MAIN_WIDTH = 350;
const SLOT = [
	"[data-slot='dialog-content']",
	"[data-slot='dialog-backdrop']",
	"[data-slot='menu-content']",
	"[data-slot='popover-content']",
	"[data-slot='tooltip-content']",
].join(",");

function setRef<T>(ref: Ref<T> | undefined, value: T) {
	if (typeof ref === "function") ref(value);
	else if (ref) (ref as { current: T }).current = value;
}

/** Access the nav panel's open state and toggle. */
function useLayoutNav() {
	let ctx = use(NavContext);
	if (!ctx) throw new Error("useLayoutNav must be used within Layout");
	return ctx;
}

/** Same as `useLayoutNav` but returns null instead of throwing when no Layout is present. */
function useLayoutNavOptional() {
	return use(NavContext);
}

/** Access the left sidebar's open state and toggle. */
function useLayoutLeft() {
	let ctx = use(LeftContext);
	if (!ctx) throw new Error("useLayoutLeft must be used within Layout");
	return ctx;
}

/** Access the right sidebar's open state and toggle. */
function useLayoutRight() {
	let ctx = use(RightContext);
	if (!ctx) throw new Error("useLayoutRight must be used within Layout");
	return ctx;
}

/** Access the left sidebar's resizable width. Returns null when no Layout is present. */
function useLayoutLeftWidth() {
	return use(LeftWidthContext);
}

function clamp(value: number, min: number, max: number) {
	return Math.min(max, Math.max(min, value));
}

/** Creates a toggle that's either controlled (external value + callback) or uncontrolled (its own atom). */
function useToggle(
	controlled: boolean | undefined,
	onChange: Dispatch<SetStateAction<boolean>> | undefined,
	fallback: boolean,
): ToggleContextValue {
	let [internal, setInternal] = useLocalAtom(() => fallback);
	if (controlled !== undefined) {
		return { open: controlled, setOpen: onChange || setInternal };
	}
	return { open: internal, setOpen: setInternal };
}

type LayoutOptions = {
	defaultNavOpen: boolean;
	leftOpen?: boolean;
	onLeftChange?: Dispatch<SetStateAction<boolean>>;
	defaultLeftOpen: boolean;
	rightOpen?: boolean;
	onRightChange?: Dispatch<SetStateAction<boolean>>;
	defaultRightOpen: boolean;
};

function useLayoutValue(opts: LayoutOptions): LayoutContextValue {
	let sm = useMedia(media.sm);
	let md = useMedia(media.md);
	let lg = useMedia(media.lg);

	let [navOpen, setNavOpen] = useLocalAtom(() => opts.defaultNavOpen);
	let nav = useMemo(
		() => ({ open: navOpen, setOpen: setNavOpen, collapsible: md }),
		[navOpen, md],
	);

	let leftDesktop = useToggle(opts.leftOpen, opts.onLeftChange, opts.defaultLeftOpen);
	let leftCompact = useToggle(undefined, undefined, false);
	let left = sm ? leftDesktop : leftCompact;

	let rightDesktop = useToggle(opts.rightOpen, opts.onRightChange, opts.defaultRightOpen);
	let rightCompact = useToggle(undefined, undefined, false);
	let right = lg ? rightDesktop : rightCompact;

	return { nav, left, right };
}

function getLayoutState(layout: LayoutContextValue): LayoutState {
	return {
		nav: layout.nav.open ? "expanded" : "collapsed",
		left: layout.left.open ? "expanded" : "collapsed",
		right: layout.right.open ? "expanded" : "collapsed",
	};
}

/** Why the window's edge is lit: `person` for what waits on someone, or names them. */
type LayoutEdge = "connecting" | "done" | "failed" | "person";

type Props = ComponentPropsWithRef<"div"> & {
	/** Visual appearance mode. Defaults to `"web"`. */
	appearance?: "native" | "web";
	/** Lights the window's edge while set; it fades when cleared. */
	edge?: LayoutEdge;

	/** Nav component. */
	nav?: ReactNode;
	/** Default nav open state. */
	defaultNavOpen?: boolean;

	/** Default left sidebar open state (uncontrolled). */
	defaultLeftOpen?: boolean;
	/** Controlled left sidebar open state. */
	leftOpen?: boolean;
	/** Callback when left sidebar open state changes. */
	onLeftChange?: Dispatch<SetStateAction<boolean>>;
	/** Controlled left sidebar width in pixels. */
	leftWidth?: number;
	/** Default left sidebar width in pixels (uncontrolled). */
	defaultLeftWidth?: number;
	/** Callback when the left sidebar width changes (drag committed). */
	onLeftWidthChange?: (value: number) => void;
	/** Narrowest the left sidebar can be dragged, in pixels. */
	minLeftWidth?: number;
	/** Widest the left sidebar can be dragged, in pixels. */
	maxLeftWidth?: number;

	/** Default right sidebar open state (uncontrolled). */
	defaultRightOpen?: boolean;
	/** Controlled right sidebar open state. */
	rightOpen?: boolean;
	/** Callback when right sidebar open state changes. */
	onRightChange?: Dispatch<SetStateAction<boolean>>;
};

/**
 * Application layout with CSS grid, a window edge that lights, and nav/sidebar state.
 * Children with `layout:left`, `layout:main`, `layout:right` classes snap into the grid.
 */
function Layout({
	className,
	children,
	ref,
	appearance = "web",
	edge,
	style,
	nav,
	leftOpen,
	onLeftChange,
	leftWidth,
	onLeftWidthChange,
	defaultLeftWidth = DEFAULT_LEFT_WIDTH,
	minLeftWidth = MIN_LEFT_WIDTH,
	maxLeftWidth = MAX_LEFT_WIDTH,
	rightOpen,
	onRightChange,
	defaultNavOpen = true,
	defaultLeftOpen = true,
	defaultRightOpen = false,
	...props
}: Props) {
	let shell = useRef<HTMLDivElement>(null);
	let layout = useLayoutValue({
		defaultNavOpen,
		leftOpen,
		onLeftChange,
		defaultLeftOpen,
		rightOpen,
		onRightChange,
		defaultRightOpen,
	});
	let state = getLayoutState(layout);
	let sm = useMedia(media.sm);
	let lg = useMedia(media.lg);
	let leftCompact = !sm && layout.left.open;
	let rightCompact = !lg && layout.right.open;

	let suppressMotion = useSuppressMotion(shell);
	let [internalWidth, setInternalWidth] = useLocalAtom(() => defaultLeftWidth);
	let rawWidth = leftWidth ?? internalWidth;
	let width = clamp(rawWidth, minLeftWidth, maxLeftWidth);
	let leftWidthValue = useMemo<LeftWidthContextValue>(() => {
		function commit(value: number) {
			let next = clamp(Math.round(value), minLeftWidth, maxLeftWidth);
			if (leftWidth === undefined) setInternalWidth(next);
			onLeftWidthChange?.(next);
		}
		return {
			width,
			min: minLeftWidth,
			max: maxLeftWidth,
			setWidth: value => {
				suppressMotion();
				commit(value);
			},
			reset: () => commit(defaultLeftWidth),
			show: value => shell.current?.style.setProperty("--panel-left-width", `${value}px`),
		};
	}, [width, minLeftWidth, maxLeftWidth, defaultLeftWidth, leftWidth, onLeftWidthChange, suppressMotion]);

	// A layout effect so the cleanup lifts inert from the main panel before a closing
	// sidebar's layout effect hands focus to its toggle there.
	useLayoutEffect(() => {
		if (!leftCompact && !rightCompact) return;

		let el = shell.current;
		if (!el) return;

		let items = Array.from(el.children).filter((item): item is HTMLElement =>
			item instanceof HTMLElement
		);
		let active = new Set(
			items.filter((item) => {
				if (leftCompact && item.classList.contains("layout:left")) return true;
				if (rightCompact && item.classList.contains("layout:right")) return true;
				return false;
			}),
		);

		if (!active.size) return;

		// An open sidebar owns its inert prop; restoring a stale value would override it on close.
		let prev = items.filter(item => !active.has(item)).map(item => [item, item.inert] as const);
		prev.forEach(([item]) => {
			item.inert = true;
		});

		return () => {
			prev.forEach(([item, inert]) => {
				item.inert = inert;
			});
		};
	}, [leftCompact, rightCompact]);

	return (
		<div
			ref={ref}
			data-appearance={appearance}
			data-nav={state.nav}
			data-left={state.left}
			data-right={state.right}
			// electrobun-webkit-app-region-drag: makes the shell a native window drag target in Electrobun
			className={cn(
				"overflow-hidden rounded-[inherit] h-full electrobun-webkit-app-region-drag",
				className,
			)}
			style={style}
			{...props}
		>
			<div
				ref={shell}
				// The sidebar slides open and closed, but follows a drag of its grip at once.
				className="layout:shell p-2 relative h-full in-[:root[style*=--resize-cursor]]:transition-none"
				style={{ "--panel-left-width": `${width}px` } as CSSProperties}
			>
				{appearance === "native" && (
					// Keep the top gutter outside panel no-drag regions, including the full-height sidebar.
					<div
						aria-hidden="true"
						className="absolute inset-x-0 top-0 z-30 h-2 electrobun-webkit-app-region-drag"
					/>
				)}
				<NavContext value={layout.nav}>
					<LeftContext value={layout.left}>
						<LeftWidthContext value={leftWidthValue}>
							<RightContext value={layout.right}>
								{nav}
								{children}
							</RightContext>
						</LeftWidthContext>
					</LeftContext>
				</NavContext>
			</div>
			<div aria-hidden className="layout:edge" data-edge={edge} />
		</div>
	);
}

type SidebarProps = ComponentPropsWithRef<"div"> & {
	/** Which side of the layout this sidebar occupies. */
	side: "left" | "right";
	/** Class name for the inner wrapper that owns sidebar children. */
	innerClassName?: string;
};

/** Sidebar panel that snaps into the layout grid based on `side` prop. */
function Sidebar({ children, side, className, innerClassName, ref, ...props }: SidebarProps) {
	let node = useRef<HTMLDivElement>(null);
	let left = useLayoutLeft();
	let right = useLayoutRight();
	let sm = useMedia(media.sm);
	let lg = useMedia(media.lg);
	let item = side === "left" ? left : right;
	let compact = side === "left" ? !sm && left.open : !lg && right.open;

	useClickOutside(node, compact, () => item.setOpen(false), SLOT);

	// Runs before the browser drops focus from the newly inert subtree, so it can hand focus to
	// the visible control that toggles this sidebar instead of the document body.
	useLayoutEffect(() => {
		let el = node.current;
		if (item.open || !el?.contains(document.activeElement)) return;
		document.querySelector<HTMLElement>(`[aria-controls="${el.id}"]`)?.focus();
	}, [item.open]);

	return (
		<div
			ref={(el) => {
				node.current = el;
				setRef(ref, el);
			}}
			className={cn(
				side === "left" ? "layout:left" : "layout:right",
				"electrobun-webkit-app-region-no-drag",
				className,
			)}
			// The desktop left track collapses to zero width but stays visible, so hiding the closed
			// sidebar from focus and assistive technology can't rely on CSS visibility.
			aria-hidden={!item.open}
			inert={!item.open}
			{...props}
		>
			{side === "left" && <LeftDivider />}
			{side === "left" && <LeftResize />}
			<div
				className={cn(side === "left" ? "layout:left-inner" : "layout:right-inner", innerClassName)}
			>
				{children}
			</div>
		</div>
	);
}

function LeftDivider() {
	let left = useLayoutLeft();
	return (
		<Divider
			vertical
			className={cn(
				"absolute -inset-y-2 -left-2.25 h-auto! w-px hidden bg-sidebar-border sm:block transition-opacity duration-250",
				!left.open && "opacity-0",
			)}
		/>
	);
}

/** Grip on the right edge of the left sidebar that resizes its width. */
function LeftResize() {
	let left = useLayoutLeft();
	let width = useLayoutLeftWidth();
	let sm = useMedia(media.sm);
	let grip = useRef<HTMLDivElement>(null);
	let [room, setRoom] = useLocalAtom(() => Infinity);

	// The grid draws the sidebar narrower than its width where the window has no room for both.
	useLayoutEffect(() => {
		let sidebar = grip.current?.parentElement;
		let main = sidebar?.parentElement?.querySelector<HTMLElement>(".layout\\:main");
		if (!sidebar || !main) return;
		let observer = new ResizeObserver(() =>
			// Unlike the box as drawn, these leave out the scale the main panel has behind the details.
			setRoom(sidebar.offsetWidth + main.offsetWidth - MIN_MAIN_WIDTH)
		);
		observer.observe(sidebar);
		observer.observe(main);
		return () => observer.disconnect();
	}, [sm]);

	// The sidebar is a fixed grid column only on desktop; below `sm` it's an
	// overlay of fixed size, so dragging doesn't apply.
	if (!width || !sm) return null;
	let max = clamp(room, width.min, width.max);
	let value = Math.min(width.width, max);

	return (
		<ResizeGrip
			ref={grip}
			axis="col"
			measure={() => ({
				value,
				min: width.min,
				max,
				show: width.show,
				keep: width.setWidth,
			})}
			aria-label="Resize sidebar"
			aria-valuemin={width.min}
			aria-valuemax={max}
			aria-valuenow={value}
			onDoubleClick={(event) => {
				// The desktop app zooms its window on a double click in the title bar that nothing took.
				event.preventDefault();
				width.reset();
			}}
			// Hidden rather than unmounted when closed, so a focused grip is still inside the sidebar
			// when it hands focus to its toggle.
			className={cn(
				"absolute inset-y-0 right-0 z-10 hidden w-2.25 before:right-0.75 before:left-auto before:w-0.5 before:translate-x-0 before:rounded-full before:bg-transparent focus-visible:before:bg-transparent",
				left.open && "sm:block",
			)}
		/>
	);
}

type MainProps = ComponentPropsWithRef<"main">;

/** Main content area that snaps into the layout grid. */
function Main({ className, ref, ...props }: MainProps) {
	return (
		<main
			ref={ref}
			className={cn(
				"layout:main utils:panel panel-inset relative flex flex-col electrobun-webkit-app-region-no-drag",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Layout,
	type LayoutEdge,
	Main,
	Sidebar,
	useLayoutLeft,
	useLayoutNav,
	useLayoutNavOptional,
	useLayoutRight,
};
