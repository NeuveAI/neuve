/** How many lines a change adds and removes. One that is zero is left out, unless `all`. */
export function Counts({ adds, dels, all }: { adds: number; dels: number; all?: boolean }) {
	return (
		<>
			{(all || adds > 0) && <span className="text-success tabular-nums">+{adds}</span>}
			{(all || dels > 0) && <span className="text-destructive tabular-nums">−{dels}</span>}
		</>
	);
}
