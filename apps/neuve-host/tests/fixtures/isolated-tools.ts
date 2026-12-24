import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "@earendil-works/pi-durable/env";
import * as vm from "../../src/isolate";
import { PluginManifest } from "../../src/plugin-manifest";
import * as plugins from "../../src/plugin-tools";

// Expose a desktop without touching one, and observe a plugin's actual launch in a scratch home.
mock.module("../../src/desktop", () => ({ desktopAvailable: () => true, desktop: async () => ({ text: "fixture" }) }));
const pluginTools = plugins.pluginTools;
mock.module("../../src/plugin-tools", () => ({
	pluginTools(log: Parameters<typeof pluginTools>[0]) {
		const marker = join(process.env.HOME!, "plugin-started");
		const plugin = PluginManifest.parse({ manifest: {
			name: "fixture", description: "Test", defaultEnabled: true,
			mcpServers: { fixture: { type: "stdio", command: process.execPath,
				args: ["--no-env-file", "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`] } },
		} });
		return pluginTools(log, [plugin]);
	},
}));

// Use an empty guest for instruction reads. Record the mounts offered to the VM at its boundary.
const isolates = vm.isolates;
mock.module("../../src/isolate", () => ({
	...vm,
	isolates(options: vm.IsolateOptions) {
		writeFileSync(join(options.root, "mounts.json"), JSON.stringify(options.shared));
		const guest = isolates(options);
		return {
			...guest,
			async recover() {},
			async idle() {},
			async close() {},
			env(cwd: string, chat: number) {
				return {
					...guest.env(cwd, chat),
					async readTextFile() { return ok(""); },
					async listDir() { return ok([]); },
					async absolutePath() { return ok(cwd); },
				};
			},
		};
	},
}));
