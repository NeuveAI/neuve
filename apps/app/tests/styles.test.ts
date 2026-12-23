import { expect, test } from "bun:test";
import { join } from "node:path";
import { build } from "vite";

import { buttonVariants } from "@ace/ui";

const root = join(import.meta.dirname, "..");

/**
 * The stylesheet scan skips `lib/button-variants.ts`, so a size only it names can vanish from the build.
 * The scan does read this file: naming a class here would compile it and hide the fault.
 */
test("the compiled stylesheet sizes the icons of large and link-styled buttons", async () => {
	const result = await build({
		root,
		logLevel: "silent",
		build: { write: false, rollupOptions: { input: join(root, "src/styles.css") } },
	});
	const { output } = Array.isArray(result) ? result[0]! : result as Extract<typeof result, { output: unknown }>;
	const css = output.flatMap((file) =>
		file.type === "asset" && file.fileName.endsWith(".css") ? [String(file.source)] : []
	).join("").replaceAll("\\", "");
	const names = buttonVariants({ size: "lg" }).split(" ").filter((name) => name.includes("svg:not("));
	const sizes = [...new Set(names)];
	expect(sizes).toHaveLength(1);
	expect(css).toContain(`.${sizes[0]} svg:not(`);
});
