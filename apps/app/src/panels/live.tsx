import { useEffect, useEffectEvent, useRef } from "react";

import type { LiveStatus } from "@ace/desktop/protocol";
import { Button } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

import { desktop } from "../desktop";
import type { Content } from "../layout/storage";
import { Note } from "./note";

/** How often a still pane asks whether its window is still there. */
const CHECK = 500;

/** An empty box keeps the capture running while nothing is drawn. */
const HIDDEN = new DOMRect();

/**
 * The page can't draw over the native view, so it hides under any modal, since its backdrop dims
 * the whole window, and under a menu, list or popover that reaches the pane.
 */
function isCovered(rect: DOMRect): boolean {
	if (document.querySelector('[data-slot="dialog-backdrop"]')) return true;
	const overlays = document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"]');
	return [...overlays].some((overlay) => {
		const other = overlay.getBoundingClientRect();
		if (other.right <= rect.left || other.left >= rect.right) return false;
		return other.bottom > rect.top && other.top < rect.bottom;
	});
}

/** Another app's window, drawn natively over this pane at its own frame rate. */
export function Live(
	{ id, window, app, active, update }: {
		id: string;
		window: number;
		app?: string;
		active: boolean;
		update: (patch: Partial<Content>) => void;
	},
) {
	const ref = useRef<HTMLElement>(null);
	const relink = useRef<{ app?: string }>(undefined);
	// After Ace restarts, only the tab knows the app, so a lost window tries it once on its own.
	const tried = useRef(false);
	const [lost, setLost] = useLocalAtom(() => false);

	const report = useEffectEvent((status: LiveStatus | null) => {
		if (!status) return;
		if (status.state === "lost" && app && !tried.current) {
			tried.current = true;
			relink.current = { app };
			return;
		}
		setLost(status.state === "lost");
		// A relink moves the tab to the app's new window, and the app is kept for the next one.
		if (status.state !== "live") return;
		tried.current = false;
		if (status.window !== window || status.app !== app) {
			update({ window: status.window, app: status.app });
		}
	});

	useEffect(() => {
		const live = desktop?.live;
		const element = ref.current;
		if (!live || !element || !active) return;
		const box = () => {
			const rect = element.getBoundingClientRect();
			return !element.checkVisibility({ visibilityProperty: true }) || isCovered(rect) ? HIDDEN : rect;
		};
		const send = () => {
			const request = relink.current;
			relink.current = undefined;
			live(id, window, box(), request).then(report).catch(() => {});
		};
		// Pane drags and window resizes move the box without a React render, so follow it per frame.
		let last = "";
		let frame = requestAnimationFrame(function follow() {
			frame = requestAnimationFrame(follow);
			const rect = box();
			const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
			if (key === last) return;
			last = key;
			send();
		});
		// Frames pause while Ace is covered, and a closed window must still show its relink prompt.
		const timer = setInterval(send, CHECK);
		return () => {
			cancelAnimationFrame(frame);
			clearInterval(timer);
			live(id, null).catch(() => {});
		};
	}, [id, window, active]);

	return (
		<Note ref={ref}>
			{(!desktop || lost) && (
				<div className="grid max-w-[44ch] justify-items-center gap-3 leading-[22px] text-pretty text-foreground">
					{desktop ? "This window closed. If its app is open again, relink to its current window." : "Live windows show only in Neuve on the Mac running the app."}
					{desktop && (
						<Button type="button" variant="outline" onClick={() => (relink.current = { app })}>
							Relink
						</Button>
					)}
				</div>
			)}
		</Note>
	);
}
