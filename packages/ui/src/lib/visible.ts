/**
 * Control, format and line-separator characters other than newline and tab: escapes, backspace,
 * bidirectional overrides and isolates, zero-width characters. Each could make the text a person
 * reads differ from the text that runs.
 */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** In a path, which is one line, a newline or tab is hidden too. */
const HIDDEN_IN_PATH = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const escape = (char: string) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`;

/** The text with each hidden character written as `\u{XXXX}`, so a person sees it. */
export function visible(text: string) {
	return text.replace(HIDDEN, escape);
}

/** A path with every control character escaped, newlines and tabs included. */
export function visiblePath(text: string) {
	return text.replace(HIDDEN_IN_PATH, escape);
}
