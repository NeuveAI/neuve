import { useEffect, useEffectEvent, useRef } from "react";
import data from "@emoji-mart/data";
import { Picker } from "emoji-mart";

import { emojiCategoryIcons } from "../icons";
import { readColors } from "../lib/colors";
import { CUSTOM, type Emoji } from "../lib/emoji";
import { useResolvedTheme } from "../components/theme";
import { useLocalAtom } from "../hooks/use-local-atom";

type Props = {
	/** Called when an emoji is selected. */
	onSelect?: (emoji: Emoji) => void;
	/** Override resolved theme. Falls back to `useResolvedTheme`. */
	theme?: "light" | "dark";
};

const TONES = [
	{ emoji: "✋", label: "Default skin tone" },
	{ emoji: "✋🏻", label: "Light skin tone" },
	{ emoji: "✋🏼", label: "Medium-light skin tone" },
	{ emoji: "✋🏽", label: "Medium skin tone" },
	{ emoji: "✋🏾", label: "Medium-dark skin tone" },
	{ emoji: "✋🏿", label: "Dark skin tone" },
] as const;

/** An opaque CSS color as the "R, G, B" triplet emoji-mart's --rgb-* vars take. */
function toRGB(color: string) {
	let ctx = document.createElement("canvas").getContext("2d")!;
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 1, 1);
	let [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
	return `${r}, ${g}, ${b}`;
}

/** Reads design tokens from the DOM and maps them to emoji-mart CSS vars. */
function resolveVars(el: HTMLElement) {
	return readColors(el, (color) => ({
		"--rgb-background": toRGB(color("--popover")),
		"--rgb-input": toRGB(color("--muted")),
		"--rgb-color": toRGB(color("--popover-foreground")),
		"--rgb-accent": toRGB(color("--accent")),
		"--color-border": color("--border"),
		"--color-border-over": color("--border"),
		"--font-size": "12px",
		"--padding-small": "4px",
		"--border-radius": "0px",
	})) as Record<string, string>;
}

const ACE_SVG = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
	<path d="M12.4631 6.03748C12.5688 6.21621 12.57 6.43802 12.4661 6.61784L7.37847 15.9293C7.27571 16.1073 7.08581 16.2169 6.88029 16.2169H3.57611C3.13328 16.2169 2.85651 15.7376 3.07793 15.3541L10.0451 3.2876C10.2652 2.90643 10.8144 2.90358 11.0384 3.28245L12.4631 6.03748Z" stroke="currentColor" stroke-width="2"/>
	<path d="M17.5653 15.3488C17.792 15.7322 17.5156 16.2168 17.0701 16.2168H13.7394C13.536 16.2168 13.3477 16.1094 13.2442 15.9343L11.0956 12.3007C10.8689 11.9173 11.1453 11.4327 11.5908 11.4327H14.9215C15.1249 11.4327 15.3132 11.5401 15.4167 11.7152L17.5653 15.3488Z" stroke="currentColor" stroke-width="2"/>
</svg>`;

const ICONS: Record<string, { svg: string }> = {
	...Object.fromEntries(Object.entries(emojiCategoryIcons).map(([id, svg]) => [id, { svg }])),
	ace: { svg: ACE_SVG },
};

// The list is drawn 34px a row, so a wider button only changes what each of its six columns holds.
const ROW = 34;

const SHADOW_CSS = `
	:host { width: 100%; height: auto; min-height: 0; }
	#root { width: 100% !important; gap: 6px; }
	#root, input, button { -webkit-font-smoothing: auto; }
	.padding-lr { padding: 0; }
	.spacer { display: none; }
	#nav { order: 1; padding: 0; }
	#nav .bar { bottom: -3px; background-color: var(--foreground); }
	#nav button { color: var(--muted-foreground); }
	#nav button[aria-selected="true"] { color: var(--foreground); }
	#nav svg { fill: none; }
	#nav svg, #nav img { width: 16px; height: 16px; }
	.search input[type="search"] { height: 32px; border: 1px solid var(--input); border-radius: 8px; padding: 0 28px; background-color: var(--card); font-size: 13px; transition: none; }
	.search input[type="search"]:focus { border-color: var(--foreground); background-color: var(--card); box-shadow: none; outline: 2px solid var(--ring); outline-offset: -1px; }
	.search input[type="search"]::placeholder { color: var(--muted-foreground); opacity: 1; }
	.search .icon { color: var(--muted-foreground); }
	.search .loupe { left: 9px; }
	.scroll { order: 2; flex: 0 1 216px; scrollbar-width: none; }
	.scroll > div { width: 100% !important; }
	.category .sticky { padding: 4px 2px; background-color: var(--popover); backdrop-filter: none; font-size: 12px; line-height: 16px; }
	.category .row { width: 100%; }
	.category button { width: calc(100% / 6) !important; }
	.category button .background { inset: 1px calc(50% - 18px); border-radius: 8px !important; background-color: var(--muted) !important; }
	.category:has(.padding-small:not(.sticky):empty) .sticky { display: none; }
	.category .padding-small:not(.sticky):empty { padding-block: 24px; text-align: center; color: var(--muted-foreground); }
	.category .padding-small:not(.sticky):empty::after { content: "No emoji found."; }
`;

/** Emoji picker styled to match the design system. In a column with less room than it needs, its list scrolls. */
function EmojiPicker({ onSelect, theme }: Props) {
	let root = useRef<HTMLDivElement>(null);
	let mount = useRef<HTMLDivElement>(null);
	let picker = useRef<InstanceType<typeof Picker> | null>(null);
	let select = useEffectEvent((emoji: Emoji) => onSelect?.(emoji));
	let fallback = useResolvedTheme();
	let resolved = theme || fallback;
	let [skin, setSkin] = useLocalAtom(() => 1);
	let initial = useEffectEvent(() => ({ theme: resolved, skin }));

	useEffect(() => {
		let el = mount.current;
		if (!el) return;

		let instance = new Picker({
			data,
			ref: { current: el },
			...initial(),
			perLine: 6,
			emojiSize: 20,
			emojiButtonSize: ROW,
			previewPosition: "none",
			skinTonePosition: "none",
			maxFrequentRows: 1,
			set: "native",
			categoryIcons: ICONS,
			custom: CUSTOM,
			onEmojiSelect: (e: Emoji) => select(e),
		});

		let host = el.querySelector("em-emoji-picker");
		if (host?.shadowRoot) {
			let s = document.createElement("style");
			s.textContent = SHADOW_CSS;
			host.shadowRoot.appendChild(s);
		}
		// emoji-mart's autoFocus runs before the popover can take focus, so focus search a frame later.
		let frame = requestAnimationFrame(() => host?.shadowRoot?.querySelector("input")?.focus());
		picker.current = instance;
		applyVars();

		return () => {
			cancelAnimationFrame(frame);
			picker.current = null;
			el.replaceChildren();
		};
	}, []);

	function applyVars() {
		let el = root.current;
		let host = el?.querySelector("em-emoji-picker") as HTMLElement | null;
		if (!el || !host) return;
		let vars = resolveVars(el);
		for (let [k, v] of Object.entries(vars)) host.style.setProperty(k, v);
	}

	useEffect(() => {
		picker.current?.update({ skin, theme: resolved });
		applyVars();
	}, [skin, resolved]);

	return (
		<div
			ref={root}
			className="flex w-66 max-w-(--available-width) min-h-0 flex-col gap-1.5 p-2 [&_em-emoji-picker]:min-h-0 [&_em-emoji-picker]:rounded-none [&_em-emoji-picker]:border-none [&_em-emoji-picker]:shadow-none [&_em-emoji-picker]:bg-transparent"
		>
			<div ref={mount} className="flex min-h-0 flex-col" />
			<div className="flex shrink-0 items-center gap-px border-t border-border pt-1.5">
				<span className="grow text-xs">Skin Tone</span>
				{TONES.map((tone, i) => (
					<button
						key={tone.emoji}
						type="button"
						aria-label={tone.label}
						aria-pressed={skin === i + 1}
						onClick={() => setSkin(i + 1)}
						className="grid size-6 touch:size-7 cursor-pointer place-items-center rounded-[7px] text-sm leading-none hover:bg-muted aria-pressed:bg-(--nv-sta-fill)"
					>
						{tone.emoji}
					</button>
				))}
			</div>
		</div>
	);
}

export { type Emoji, EmojiPicker };
