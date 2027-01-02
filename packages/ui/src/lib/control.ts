/** What a text field, a text area and a select share: their line, their text, and how each shows that it is unavailable or wrong. */
export const CONTROL =
	"rounded-md border border-input [--focus-offset:-1px] bg-card text-ui text-foreground transition-colors placeholder:text-(--nv-ink-2) disabled:cursor-not-allowed disabled:border-border disabled:bg-transparent disabled:text-(--nv-ink-2) aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40";

/** One outlined list: its rows stand on the surface with a hairline between them. */
export const LIST = "flex flex-col divide-y divide-[light-dark(#f0ebe0,var(--nv-line-2))] rounded-lg border border-edge bg-card *:px-3.5";

/** Fills a button in red, for the one that carries out a destructive action. One that only opens the question keeps the `destructive` variant. */
export const DESTRUCTIVE_ACTION = "bg-destructive text-destructive-foreground hover:bg-destructive/90";
