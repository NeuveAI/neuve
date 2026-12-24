import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { MONO, SANS } from "../packages/ui/src/components/blocks/constants";

// Ace and the desk draw from one colour file. These hold what no compiler sees: that neither
// keeps a colour of its own beside it, and that what paints before the sheet loads agrees with it.
const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const styles = "apps/neuve-web/packages/ui/src/styles";
const colours = read(`${styles}/colour.css`);
const desk = read(`${styles}/globals.css`);
const ace = read("packages/ui/src/styles/neuve.css");
const sheet = read("packages/ui/src/shadcn.css");

/** The `--nv-*` names a sheet gives a value of its own; pointing one at another is not one. */
const declared = (css: string) =>
  [...css.matchAll(/^\s*(--nv-[\w-]+):(?!\s*var\(--nv-)/gm)].map(
    (match) => match[1]!,
  );

test.each([
  ["the desk", desk, "./colour.css"],
  ["Ace", ace, `../../../../${styles}/colour.css`],
])("%s takes its colours from the shared file", (_, css, path) => {
  expect(css).toContain(`@import "${path}";`);
  const shared = new Set(declared(colours));
  expect(shared.size).toBeGreaterThan(20);
  expect(declared(css).filter((name) => shared.has(name))).toEqual([]);
});

test("Ace's own rules name the sheet's variables, not Tailwind's", () => {
  // Tailwind writes a --color-* variable only when a class happens to need it.
  const rules = [
    "shadcn.css",
    "styles/syntax.css",
    "components/blocks/blocks.css",
    "components/rich-text/rich-text.css",
    "components/composer/composer.css",
  ];
  for (const file of rules)
    expect([file, read(`packages/ui/src/${file}`)]).not.toEqual([
      file,
      expect.stringContaining("var(--color-"),
    ]);
});

test("the first paint is the shell's colour", () => {
  const [, light, dark] = colours.match(
    /--nv-raised:\s*light-dark\(\s*(#\w+),\s*(#\w+)\s*\)/,
  )!;
  const html = read("apps/app/index.html");
  expect(ace).toContain("--sidebar: var(--nv-raised);");
  for (const [mode, colour] of [
    ["light", light],
    ["dark", dark],
  ]) {
    expect(html).toContain(
      `media="(prefers-color-scheme: ${mode})" content="${colour}"`,
    );
  }
  expect(html).toMatch(new RegExp(`\\sbody \\{\\s*background: ${light};`));
  expect(html).toMatch(new RegExp(`\\.dark body \\{\\s*background: ${dark};`));
});

test("measured text names the faces the sheet renders", () => {
  const family = (stack: string) =>
    stack.split(",")[0]!.replaceAll("'", "").trim();
  expect(sheet).toContain(`--font-sans: "${family(SANS)}"`);
  expect(sheet).toContain(`--font-mono: "${family(MONO)}"`);
});

test("Ace's app code leaves keyboard focus to the sheet", () => {
  const app = "apps/app/src";
  const silent = readdirSync(join(root, app), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".tsx"))
    .filter((file) =>
      /\boutline-none\b|[\s"`]focus-visible:(?:ring|outline)/.test(
        read(`${app}/${file}`),
      ),
    )
    .sort();
  // The split grip paints itself, and a tab's panel takes focus only from the app.
  expect(silent).toEqual(["layout/grip.tsx", "layout/layout.tsx"]);
});
