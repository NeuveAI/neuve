import { type RefObject, useCallback, useEffect, useRef } from "react";
import { media } from "../lib/screens";

const CLS = "utils:no-motion";
const QUERIES = [media.sm, media.md, media.lg, media.xl];

/**
 * Suppresses CSS transitions on an element during initial mount,
 * window resize, and media query breakpoint crossings. Returns a function that
 * does the same for one change made at once.
 *
 * @example
 * useSuppressMotion(ref);
 */
export function useSuppressMotion(ref: RefObject<HTMLElement | null>) {
	let frame = useRef(0);
	let suppress = useCallback(() => {
		ref.current?.classList.add(CLS);
		cancelAnimationFrame(frame.current);
		frame.current = requestAnimationFrame(() => {
			frame.current = requestAnimationFrame(() => ref.current?.classList.remove(CLS));
		});
	}, [ref]);

	useEffect(() => {
		suppress();

		window.addEventListener("resize", suppress);
		let mqls = QUERIES.map(q => window.matchMedia(q));
		mqls.forEach(mql => mql.addEventListener("change", suppress));

		return () => {
			cancelAnimationFrame(frame.current);
			window.removeEventListener("resize", suppress);
			mqls.forEach(mql => mql.removeEventListener("change", suppress));
		};
	}, [suppress]);

	return suppress;
}
