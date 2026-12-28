import type {
  ReviewSetting,
  ReviewSettings,
} from "@ace/host/extension-protocol";
import { searchRuntimeFrom } from "@neuve/harness/search-config";
import { Duration, Option } from "effect";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { RUN_LIFETIME } from "../../../packages/harness/src/budget.ts";
import type { Settings } from "../../../packages/harness/src/settings.ts";
import {
  validatedSettings,
  writeSetting,
  SettingRefused,
} from "./settings-file.ts";

const setupHelp =
  "Configure search.hybrid and check the local Python, Graph, workers and model files before enabling hybrid search.";

/** Check local prerequisites without starting a search or exposing machine paths. */
const available = (settings: Settings) => {
  const { hybrid } = searchRuntimeFrom(Option.some(settings), "");
  return hybrid !== undefined && existsSync(hybrid.e0.worker);
};

/** Each tab edits the same file. Read the next edit's input after the previous rename. */
let pending = Promise.resolve();
export function workspaceReviewSettings(
  change?: ReviewSetting,
  home = homedir(),
): Promise<ReviewSettings> {
  const result = pending.then(() => reviewSettings(change, home));
  if (change)
    pending = result.then(
      () => {},
      () => {},
    );
  return result;
}

async function reviewSettings(
  change: ReviewSetting | undefined,
  home: string,
): Promise<ReviewSettings> {
  try {
    const data = change
      ? await writeSetting(change.key, change.value, home, (candidate) => {
          if (change.value === true && !available(candidate))
            throw new SettingRefused(setupHelp);
        })
      : await validatedSettings(home);
    return {
      prepare: data?.search?.hybrid?.prepare ?? false,
      hybridSearch: data?.review?.hybridSearch ?? false,
      deadline: data?.review?.deadline ?? Duration.toMinutes(RUN_LIFETIME),
      hybridAvailable: !!data && available(data),
    };
  } catch (error) {
    if (error instanceof SettingRefused)
      throw new Error(
        change?.key === "review.deadline"
          ? "Enter a review deadline from 10 to 30 minutes."
          : setupHelp,
      );
    throw new Error(
      "Check your Neuve settings file and its permissions with neuve settings review.deadline, then try again.",
    );
  }
}
