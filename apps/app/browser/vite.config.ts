import { defineConfig, mergeConfig } from "vite";

import base from "../vite.config";
import { COUNTER } from "./counter";

/**
 * The production build with React counted inside canvas frames. Chrome can start a sandboxed frame
 * before DevTools reaches it, so the counter must be part of the frame's own script, ahead of React.
 * A frame in its parent's process already has the parent's counter, which must stay the only one.
 */
export default mergeConfig(base, defineConfig({
	worker: {
		rollupOptions: {
			output: {
				banner: (chunk) => chunk.isEntry && chunk.name === "canvas-frame" ? `globalThis.__count || ${COUNTER};` : "",
			},
		},
	},
}));
