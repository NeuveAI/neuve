/**
 * The checklist lines a plan or ticket states under its "Done when" and out-of-scope headings, read
 * from its text alone. A cycle's opening records them word for word, and a review's Frame is given
 * the same lines as candidates.
 */

const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
/** The desk's contract names "Done when"; acceptance criteria are its common synonym. */
const DONE_WHEN =
  /\bdone when\b|\bacceptance criteria\b|\bdefinition of done\b|^acceptance\b/i;
const ITEM = /^\s{0,6}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/;

/** A request digest's title: the implementer's short written account of what the person asked for. */
const DIGEST_TITLE = /^request digest$/i;

/**
 * Whether a document is a request digest: its first heading is "Request digest". A digest stands
 * in for a plan where the work has none, and its lines are recorded as the digest's, not a plan's.
 */
export const isRequestDigest = (text: string) => {
  for (const line of text.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading !== null) return DIGEST_TITLE.test(heading[2]!.trim());
  }
  return false;
};

/** What a plan or ticket says is left out. */
const OUT_OF_SCOPE = /^(?:out of scope|not in scope|non-goals?)\b/i;

/** A checklist line as its document wrote it: the text after the list marker, its 1-based line and its heading. */
export interface ChecklistItem {
  readonly text: string;
  readonly line: number;
  /** The headings that qualify this line, from the document down to the containing section. */
  readonly heading: string;
  /** The checklist heading on its own, as earlier scope reads recorded it. */
  readonly checklist: string;
}

/** A fenced code block's opening or closing line. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** A line's indent, a tab counted as four spaces. */
const indentOf = (line: string) =>
  (/^[ \t]*/.exec(line)?.[0] ?? "").replace(/\t/g, "    ").length;

/**
 * The list items under the headings `wanted` matches, to the next heading of the same or a higher
 * level. Only the section's outermost items are items: one indented deeper than the section's first
 * item is a detail of the item above it, never one of its own. A heading that `unwanted` matches
 * excludes its whole section, including any nested checklist, even before the first wanted heading.
 * Lines inside a fenced code block are text, never items. Either line ending is read.
 */
const itemsUnder = (text: string, wanted: RegExp, unwanted?: RegExp) => {
  const out: Array<ChecklistItem> = [];
  const lists: Array<{ level: number; heading: string; indent?: number }> = [];
  const headings: string[] = [];
  let section = "";
  let excluded: number | undefined;
  let fence: string | undefined;
  text.split(/\r?\n/).forEach((line, index) => {
    const mark = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (
        mark !== undefined &&
        mark[0] === fence[0] &&
        mark.length >= fence.length
      )
        fence = undefined;
      return;
    }
    if (mark !== undefined) {
      fence = mark;
      return;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const depth = heading[1]!.length;
      const title = heading[2]!;
      const digest = headings.length === 0 && DIGEST_TITLE.test(title);
      headings.length = depth - 1;
      headings.push(digest ? "" : title);
      if (excluded !== undefined && depth <= excluded) excluded = undefined;
      while (lists.length && depth <= lists.at(-1)!.level) lists.pop();
      const parts = title.split(/\p{P}\s+/u);
      if (unwanted && parts.some((part) => unwanted.test(part)))
        excluded = Math.min(excluded ?? depth, depth);
      else if (
        excluded === undefined &&
        parts.some((part) => wanted.test(part))
      )
        lists.push({ level: depth, heading: title });
      if (lists.length) section = headings.filter(Boolean).join(" · ");
      return;
    }
    const open = lists.at(-1);
    if (open === undefined || excluded !== undefined) return;
    const item = ITEM.exec(line);
    if (item === null) return;
    const indent = indentOf(line);
    open.indent ??= indent;
    if (indent > open.indent) return;
    const words = item[1]!.trim();
    if (words !== "")
      out.push({
        text: words,
        line: index + 1,
        heading: section,
        checklist: open.heading,
      });
  });
  return out;
};

/** The checklist items under a document's "Done when" or acceptance headings, word for word. */
export const doneWhenItems = (text: string) =>
  itemsUnder(text, DONE_WHEN, OUT_OF_SCOPE);

/** The checklist items under a document's out-of-scope headings, word for word. */
export const outOfScopeItems = (text: string) => itemsUnder(text, OUT_OF_SCOPE);

type ListedLines = readonly Pick<ChecklistItem, "text">[];

/** Only a heading and a complete list already printed in this order can be replaced by a reference. */
export const suppliedList = (
  text: string,
  lists: {
    conditions?: ListedLines | undefined;
    outOfScope?: ListedLines | undefined;
  },
) => {
  if (!lists.conditions && !lists.outOfScope?.length) return;
  const lines = text.split("\n").filter((line) => line.trim()).length;
  for (const [label, rows, read] of [
    ["conditions", lists.conditions, doneWhenItems],
    ["out-of-scope", lists.outOfScope, outOfScopeItems],
  ] as const) {
    if (!rows?.length || lines !== rows.length + 1) continue;
    const items = read(text);
    if (
      items.length === rows.length &&
      items.every((item, i) => item.text === rows[i]?.text)
    )
      return label;
  }
};
