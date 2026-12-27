import { relative } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite";

// Builds credit the packages and copied code this bundle actually contains (apps/desktop/scripts/notices.ts, scripts/release/ace.ts).
const modules: Plugin = {
	name: "ace-modules",
	apply: "build",
	generateBundle(_, bundle) {
		const ids = Object.values(bundle).flatMap((output) =>
			output.type === "chunk" ? Object.keys(output.modules) : output.originalFileNames
		);
		// Rollup marks virtual and transformed modules with a \0 prefix or a query.
		const paths = ids.map((id) => (id.startsWith("\0") ? id.slice(1) : id).split("?")[0]!);
		const files = [...new Set(paths.filter((path) => path.includes("/node_modules/") || path.includes("/packages/")))];
		this.emitFile({
			type: "asset",
			fileName: ".vite/modules.json",
			source: JSON.stringify(files.map((file) => relative(import.meta.dirname, file)).sort()),
		});
	},
};

// A canvas's sandboxed frame has no origin to load modules with, so in dev it gets one classic script, as in a build.
const canvasFrame: Plugin = {
	name: "ace-canvas-frame",
	apply: "serve",
	configureServer(server) {
		// One build at a time; every request meanwhile takes its result.
		let building: ReturnType<typeof build> | undefined;
		server.middlewares.use("/canvas-frame.js", (_, response, next) => {
			building ??= build({
				configFile: false,
				root: import.meta.dirname,
				logLevel: "warn",
				define: { "process.env.NODE_ENV": JSON.stringify("production") },
				build: {
					lib: { entry: "src/panels/canvas-frame.ts", formats: ["iife"], name: "CanvasFrame" },
					write: false,
				},
			}).finally(() => {
				building = undefined;
			});
			building.then((result) => {
				const [built] = [result].flat();
				if (!built || !("output" in built)) return next();
				response.setHeader("Content-Type", "text/javascript");
				response.end(built.output[0].code);
			}).catch(next);
		});
	},
};

export default defineConfig({
	plugins: [react(), tailwindcss(), modules, canvasFrame],
	server: {
		host: "127.0.0.1",
		port: 1111,
	},
});
