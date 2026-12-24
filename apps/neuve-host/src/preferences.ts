import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { ModelRef } from "@ace/channel/protocol";

import { config } from "./config";
import { config as host } from "./host-config";
import { PluginPreferences } from "./plugin-manifest";
import type { Compute, Settings } from "./protocol";

export function isModel(value: unknown): value is ModelRef {
	return typeof value === "object" && value !== null && "provider" in value && "modelId" in value
		&& typeof value.provider === "string" && value.provider.length > 0
		&& typeof value.modelId === "string" && value.modelId.length > 0;
}

type LanePreferences = Pick<Settings, "lanesFolder" | "branchPrefix">;
/** New channels' branches are `neuve/<channel>/<lane>` unless the person sets another prefix. */
const DEFAULT_BRANCH_PREFIX = "neuve";
export const DEFAULT_PROJECTS_FOLDER = "~/code";
const vm = z.strictObject({
	enabled: z.boolean().optional(),
	store: z.string().min(1).optional(),
	budgetBytes: z.int().positive().optional(),
});
type VmPreferences = z.infer<typeof vm>;
type Saved = Partial<LanePreferences> & { model?: ModelRef | null; compute?: Compute; folder?: string; plugins?: Record<string, boolean>; vm?: VmPreferences };

/** Unset follows runtime availability. A saved choice also applies to workers that are already open. */
export function vmPreferences(): VmPreferences {
	return vm.parse(saved().vm ?? {});
}

export function hostedAgentsPaused(): boolean {
	return !!host.hosted && vmPreferences().enabled === false;
}

export function saveVmPreferences(patch: Partial<VmPreferences>): void {
	save({ vm: vm.parse({ ...vmPreferences(), ...patch }) });
}

function saved(): Saved {
	let text: string;
	try {
		text = readFileSync(join(config.settings, "settings.json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const value: unknown = JSON.parse(text);
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("Neuve settings must contain a settings object");
	}
	return value as Saved;
}

export function preference(): ModelRef | null {
	const { model } = saved();
	if (model === undefined || model === null) return null;
	if (!isModel(model)) throw new Error("The default model in Neuve settings is invalid");
	return model;
}

export function computePreference(): Compute | undefined {
	return saved().compute;
}

/** Kept as entered, with `~` unexpanded, so the app shows and suggests paths the way people type them. */
export function folder(): string {
	return saved().folder || DEFAULT_PROJECTS_FOLDER;
}

export function lanePreferences(): LanePreferences {
	const { lanesFolder, branchPrefix } = saved();
	return { lanesFolder: lanesFolder || host.lanes || "", branchPrefix: branchPrefix || DEFAULT_BRANCH_PREFIX };
}

export function saveLanePreferences(patch: Partial<LanePreferences>): void {
	save(patch);
}

export function pluginPreferences(): Record<string, boolean> {
	const { plugins } = saved();
	return plugins === undefined ? {} : PluginPreferences.parse(plugins);
}

function save(patch: Saved): void {
	const previous = saved();
	const next = { ...previous, ...patch };
	if (patch.plugins) {
		const existing = PluginPreferences.safeParse(previous.plugins);
		next.plugins = { ...(existing.success ? existing.data : {}), ...patch.plugins };
	}
	mkdirSync(config.settings, { recursive: true, mode: 0o700 });
	const temporary = join(config.settings, `.settings-${randomUUID()}.json`);
	try {
		writeFileSync(temporary, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, join(config.settings, "settings.json"));
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function savePreference(model: ModelRef | null): void {
	if (model !== null && !isModel(model)) throw new Error("Choose a provider and model");
	save({ model });
}

export function saveCompute(value: Compute): void {
	save({ compute: value });
}

export function savePlugins(plugins: Record<string, boolean>): void {
	save({ plugins });
}

export function saveFolder(value: string): void {
	save({ folder: value });
}
