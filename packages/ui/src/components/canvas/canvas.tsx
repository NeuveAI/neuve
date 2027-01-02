import { type ComponentPropsWithRef, type ReactNode, memo, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { IconHistory, IconPoint, IconPointer, IconRedo, IconUndo } from "../../icons";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { SubmitButton } from "../composer/chat-composer";
import { Face } from "../face";

/** One line of a canvas's changes. */
export type CanvasChangeView = {
	id: string;
	name: string;
	avatar?: string;
	agent: boolean;
	text: string;
	time: string;
	/** Who kept it, when an agent suggested it. */
	keptBy?: string;
	/** Who took it back, once someone has. */
	undoneBy?: string;
	/** The newest change still in effect. */
	current?: boolean;
};

/** Undo or Redo: the words of the change it acts on, and doing it. */
export type CanvasStep = { text: string; run: () => void };

export type CanvasBarProps = {
	title: string;
	/** Absent when there is nothing to take back, or to put back, or the canvas cannot be changed. */
	undo?: CanvasStep;
	redo?: CanvasStep;
	/** Newest first, down to the canvas being made. */
	changes: CanvasChangeView[];
	/** Goes back to how the canvas was right after a change. Absent when the canvas cannot be changed. */
	onBack?: (id: string) => void;
	/** Absent where nobody can ask. */
	point?: PointToggleProps;
};

type PointToggleProps = {
	/** Whether the next press picks a part to ask about. */
	on: boolean;
	unavailable: string | null;
	/** Turns it on or off, told whether the keyboard turned it on and so goes to the canvas. The same function each time, so that a change to the canvas draws nothing here. */
	onToggle: (enter: boolean) => void;
};

function Tip({ tip, disabled, children }: { tip: string; disabled?: boolean; children: ReactNode }) {
	return (
		<Tooltip disabled={disabled}>
			<TooltipTrigger render={<span className="inline-flex shrink-0">{children}</span>} />
			<TooltipContent>{tip}</TooltipContent>
		</Tooltip>
	);
}

/** A button of the bar while what it opened is open. */
const ON = "aria-expanded:bg-foreground! aria-expanded:text-background! aria-expanded:hover:bg-primary-hover! aria-pressed:bg-foreground! aria-pressed:text-background! aria-pressed:hover:bg-primary-hover!";

function Step({ label, step, children }: { label: string; step?: CanvasStep; children: ReactNode }) {
	return (
		<Tip tip={step ? `${label}: ${step.text}` : label}>
			<Button variant="ghost" size="icon-sm" className="size-6.5 text-muted-foreground" aria-label={label} disabled={!step} onClick={step?.run}>{children}</Button>
		</Tip>
	);
}

const PointToggle = memo(function PointToggle({ on, unavailable, onToggle }: PointToggleProps) {
	return (
		<Tip tip="Point at something and ask about it" disabled={!!unavailable}>
			<Button
				variant="ghost"
				size="sm"
				aria-label="Point"
				aria-pressed={on}
				unavailable={unavailable}
				className={cn("h-6.5 gap-1.5 text-ui text-muted-foreground [&_svg]:size-3.5!", ON)}
				// A press from the keyboard is a click that no pointer made.
				onClick={({ detail }) => onToggle(!detail && !on)}
			>
				<IconPoint aria-hidden />
				<span className="@max-md/bar:hidden">Point</span>
			</Button>
		</Tip>
	);
});

/** The bar over a live canvas: its title, Undo, Redo, the list of its changes, and Point. */
export function CanvasBar({ title, undo, redo, changes, onBack, point }: CanvasBarProps) {
	const bar = useRef<HTMLElement>(null);
	return (
		<header ref={bar} className="@container/bar touch:[--focus-offset:-2px] flex min-h-11 shrink-0 items-center gap-1 border-b border-border py-1.5 pr-2.5 pl-4 touch:py-0">
			<h2 className="min-w-0 flex-1 truncate text-sm font-medium @max-md/bar:-ml-1.5">{title}</h2>
			<Step label="Undo" step={undo}><IconUndo aria-hidden /></Step>
			<Step label="Redo" step={redo}><IconRedo aria-hidden /></Step>
			<Popover>
				<Tip tip="Changes">
					<PopoverTrigger render={<Button variant="ghost" size="icon-sm" className={cn("size-6.5 text-muted-foreground", ON)} aria-label="Changes"><IconHistory aria-hidden /></Button>} />
				</Tip>
				<PopoverContent anchor={{ getBoundingClientRect: () => bar.current!.getBoundingClientRect() }} align="end" alignOffset={10} sideOffset={8} aria-label="Changes" className="max-h-80 w-85 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl">
					{changes.map((change) => (
						<button
							key={change.id}
							type="button"
							aria-current={change.current || undefined}
							className="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-ui/4.5 outline-none enabled:hover:bg-muted focus-visible:bg-muted touch:min-h-touch aria-[current]:bg-(--nv-raised-2) aria-[current]:font-semibold"
							disabled={!onBack}
							onClick={() => onBack?.(change.id)}
						>
							<Face name={change.name} src={change.avatar} agent={change.agent} />
							<span className="min-w-0 flex-1">
								{change.undoneBy ? <s>{change.text}</s> : change.text}
								{change.keptBy && <span className="ml-2 font-medium">Kept by {change.keptBy}</span>}
								{change.undoneBy && <span className="ml-2 font-medium">Undone by {change.undoneBy}</span>}
							</span>
							<time className="shrink-0 text-xs/4.5 font-normal text-muted-foreground tabular-nums">{change.time}</time>
						</button>
					))}
				</PopoverContent>
			</Popover>
			{point && <PointToggle {...point} />}
		</header>
	);
}

type CanvasStripProps = {
	/** Names the strip to assistive technology. */
	label: string;
	/** Whose words these are. */
	name: string;
	avatar?: string;
	agent: boolean;
	text: string;
	/** The words of the strip open below this one, which moves as they come, change and go. */
	above?: string;
	/** Why the last press did nothing. */
	error?: string;
	onEscape?: () => void;
	/** Where the keyboard goes when the strip closes with it inside. */
	returnFocus: () => HTMLElement | null;
	/** The buttons, with the filled one last. */
	children: ReactNode;
};

/** The time most systems allow between a double-click's presses, in milliseconds. A page cannot read the person's own. */
const DOUBLE_CLICK = 500;

/** Words under a live canvas that wait for a person's press, and take none from a pointer until longer than a double-click after they opened or moved, or after the last press they did not take. Where they are longer than there is room for, they scroll and the buttons stay in view. Key it by what it says, so that no key pressed for other words reaches these. */
export function CanvasStrip({ label, name, avatar, agent, text, above, error, onEscape, returnFocus, children }: CanvasStripProps) {
	const strip = useRef<HTMLDivElement>(null);
	/** When it last opened or moved, or kept a press from its buttons. */
	const since = useRef(0);
	useLayoutEffect(() => {
		since.current = performance.now();
	}, [above]);
	useReturnFocus(strip, returnFocus);
	return (
		<div
			ref={strip}
			role="group"
			aria-label={label}
			className="flex flex-wrap items-center justify-end gap-x-3 border-t border-(--edge) bg-(--nv-agt-tint) pr-3 pl-4 text-sm leading-5 text-foreground"
			// It can open or move under a pointer already pressing, and quick presses that go on are not meant for it either. A click from the keyboard has no detail.
			onClickCapture={(event) => {
				if (!event.detail || event.detail === 1 && event.timeStamp - since.current >= DOUBLE_CLICK) return;
				event.stopPropagation();
				since.current = event.timeStamp;
			}}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.defaultPrevented || !onEscape) return;
				event.preventDefault();
				onEscape();
			}}
		>
			<div className="flex min-w-0 flex-[999_1_14rem] items-start gap-2 py-2.5">
				<Face name={name} src={avatar} agent={agent} />
				<div className="min-w-0 flex-1">
					<p className="font-medium text-pretty wrap-anywhere whitespace-pre-wrap">{text}</p>
					{error && <p className="text-xs leading-4 wrap-anywhere text-destructive">{error}</p>}
				</div>
			</div>
			{/* Below the words they fill the row, so that nothing scrolls past beside them. */}
			<div className="sticky bottom-0 flex grow flex-wrap justify-end gap-2 bg-(--nv-agt-tint) py-2.5">{children}</div>
		</div>
	);
}

/** Gives the keyboard to `to` when what holds it leaves the page. */
function useReturnFocus(from: { current: HTMLElement | null }, to: () => HTMLElement | null) {
	const leave = useEffectEvent((element: HTMLElement | null) => {
		if (element?.contains(document.activeElement)) to()?.focus({ preventScroll: true });
	});
	useLayoutEffect(() => {
		const element = from.current;
		return () => leave(element);
	}, [from]);
}

export type CanvasCompareBy = "pointer" | "key" | "click";

/** Shows what was there for as long as it is held, by a pointer or by Space or Enter. A click that comes without either, as a screen reader's can, turns it on, and the next one off. `by` is what began it. */
export function CanvasCompare({ by, onCompare }: { by?: CanvasCompareBy; onCompare: (by?: CanvasCompareBy) => void }) {
	const drop = () => onCompare();
	const release = () => by === "pointer" && drop();
	const left = useEffectEvent(drop);
	// WebKit gives a pressed button no focus, so only the window tells it that the person left.
	useEffect(() => {
		const leave = () => left();
		addEventListener("blur", leave);
		return () => removeEventListener("blur", leave);
	}, []);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						variant="ghost"
						aria-pressed={!!by}
						className="touch-none [-webkit-touch-callout:none]"
						onPointerDown={({ button, currentTarget, pointerId }) => {
							if (button) return;
							// A touch keeps its target when the finger leaves it, and leaving ends this.
							if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId);
							onCompare("pointer");
						}}
						onPointerUp={release}
						onPointerLeave={release}
						onPointerCancel={release}
						// WebKit takes the keyboard off a button as it is pressed.
						onBlur={() => by === "pointer" || drop()}
						onContextMenu={(event) => event.preventDefault()}
						onKeyDown={(event) => {
							if (event.key !== " " && event.key !== "Enter") return;
							event.preventDefault();
							if (!event.repeat) onCompare("key");
						}}
						// Any key: macOS reports no release of a key while Command is held.
						onKeyUp={(event) => {
							// Where a pointer pressed here and let go over the canvas, Space would click as well.
							event.preventDefault();
							if (by === "key") drop();
						}}
						// A pointer's own click has a detail, and the keys above make none.
						onClick={({ detail }) => detail || onCompare(by ? undefined : "click")}
					>
						Compare
					</Button>
				}
			/>
			<TooltipContent>Hold to see what was there</TooltipContent>
		</Tooltip>
	);
}

type CanvasAskProps = {
	part: string;
	/** The press that picked the part. Each new one brings the keyboard to the box. */
	pick: object;
	/** Where the part is in the window, read again while the box is open. */
	at: () => { x: number; y: number; width: number; height: number };
	text: string;
	onText: (text: string) => void;
	sending: boolean;
	error?: string;
	onSend: () => void;
	onClose: () => void;
	/** Hears whether the box is under the part, as it opens and whenever that changes. */
	onUnder: (under: boolean) => void;
	returnFocus: () => HTMLElement | null;
};

/** The box beside a part of a live canvas that asks about it. A press elsewhere does not close it, so it loses no words. */
export function CanvasAsk({ part, pick, at, text, onText, sending, error, onSend, onClose, onUnder, returnFocus }: CanvasAskProps) {
	const box = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const label = `Ask about ${part}`;
	const empty = !text.trim();
	useReturnFocus(box, returnFocus);
	useEffect(() => {
		const element = field.current;
		element?.focus({ preventScroll: true });
		// Words kept from another part are written on from their end.
		element?.setSelectionRange(element.value.length, element.value.length);
	}, [pick]);
	const side = useEffectEvent(() => onUnder(box.current?.dataset.side === "bottom"));
	useEffect(() => {
		side();
		const changes = new MutationObserver(() => side());
		changes.observe(box.current!, { attributeFilter: ["data-side"] });
		return () => changes.disconnect();
	}, []);
	return (
		<Popover open dismissible={false} onDismissAttempt={({ reason }) => reason === "escape-key" && onClose()}>
			<PopoverContent
				align="start"
				sideOffset={10}
				anchor={{ getBoundingClientRect: at }}
				ref={box}
				aria-label={label}
				className="w-80 max-w-[calc(100vw-1rem)] rounded-xl p-1.5 pl-3"
			>
				<div className="flex items-end gap-1.5">
					<textarea
						ref={field}
						rows={1}
						aria-label={label}
						placeholder={label}
						value={text}
						readOnly={sending}
						className="field-sizing-content max-h-32 min-w-0 flex-1 resize-none bg-transparent py-1 text-sm leading-5 wrap-anywhere outline-none placeholder:text-(--nv-ink-2) touch:py-3 touch:text-base touch:leading-5"
						onChange={(event) => onText(event.target.value)}
						onKeyDown={(event) => {
							const { isComposing, keyCode } = event.nativeEvent;
							// WebKit ends a composition before it reports the key that ended it, and only 229 still marks that key.
							if (event.key !== "Enter" || event.shiftKey || isComposing || keyCode === 229) return;
							event.preventDefault();
							if (!empty && !sending) onSend();
						}}
					/>
					<SubmitButton
						mode={sending ? "loading" : "send"}
						label={sending ? "Sending" : "Send"}
						disabled={empty || sending}
						className="unavailable:bg-(--edge)! unavailable:text-foreground! unavailable:shadow-none! [&_svg]:size-3.5!"
						focusableWhenDisabled
						onClick={onSend}
					/>
				</div>
				{error && <p role="alert" className="pr-1.5 pb-1 text-xs leading-4 wrap-anywhere text-destructive">{error}</p>}
			</PopoverContent>
		</Popover>
	);
}

/** Someone's pointer over a live canvas, named: a person's in green, an agent's in ink. */
export function CanvasPointer({ name, agent, className, ...props }: ComponentPropsWithRef<"div"> & { name: string; agent: boolean }) {
	return (
		<div
			{...props}
			className={cn("pointer-events-none absolute top-0 left-0 flex items-start", agent ? "text-foreground" : "text-accent-text", className)}
		>
			<IconPointer aria-hidden className="size-4 shrink-0 fill-current stroke-white" />
			<span
				className={cn(
					"mt-2 max-w-40 truncate rounded-md px-2 text-xs leading-5 font-semibold text-white dark:text-background",
					agent ? "bg-foreground" : "bg-accent-text",
				)}
			>
				{name}
			</span>
		</div>
	);
}
