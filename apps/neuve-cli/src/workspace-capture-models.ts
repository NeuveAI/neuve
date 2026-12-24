import type { Models, MutableModels } from "@earendil-works/pi-ai";
import {
  createRouteModels,
  type RouteModelsOptions,
} from "@neuve/harness/coding";
import { captureNativeModels } from "@neuve/harness/native-models-capture";
import { workspaceModels } from "./workspace-models.ts";

/**
 * Hosted endpoints supply their own transport. Claude models come from the account runtime.
 * Both use the native capture layer without adding a personal API route.
 */
export function workspaceCaptureModels(
  native: Models,
  options:
    RouteModelsOptions | (Omit<RouteModelsOptions, "route"> & { route: null }),
  configured?: MutableModels,
): Models {
  const captured = captureNativeModels(native, {
    capture: options.capture,
    retry: options.retry,
    credentialInspection: options.credentialInspection,
    runId: options.runId,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.conversationId === undefined
      ? {}
      : { conversationId: options.conversationId }),
    ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  if (!options.route || options.route.provider === "claude") return captured;
  return workspaceModels(
    captured,
    createRouteModels(options, configured),
    options.route,
  );
}
