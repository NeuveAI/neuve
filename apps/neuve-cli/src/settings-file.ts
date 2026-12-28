import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  Settings,
  settingsPath,
} from "../../../packages/harness/src/settings.ts";

export class SettingsUnreadable extends Error {}
export class SettingRefused extends Error {}

export type JsonValue = z.infer<ReturnType<typeof z.json>>;
type Span = { start: number; end: number; members?: Map<string, Span> };

/** Records value spans in validated JSON. Duplicate keys resolve to their last value. */
const spans = (text: string): Span => {
  const token = /\s*("(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+)/gy;
  const next = () => {
    const lexeme = token.exec(text)?.[1];
    if (lexeme === undefined) throw new Error("Expected a JSON token.");
    return lexeme;
  };
  const value = (lexeme = next()): Span => {
    const start = token.lastIndex - lexeme.length;
    if (lexeme === "{") {
      const members = new Map<string, Span>();
      for (let key = next(); key !== "}"; key = next()) {
        next();
        members.set(JSON.parse(key), value());
        if (next() === "}") break;
      }
      return { start, end: token.lastIndex, members };
    }
    if (lexeme === "[") {
      for (let item = next(); item !== "]"; item = next()) {
        value(item);
        if (next() === "]") break;
      }
    }
    return { start, end: token.lastIndex };
  };
  return value();
};

/** Replaces one value or inserts one member, preserving the rest of the text. */
const withSetting = (
  text: string,
  parts: [string, ...string[]],
  value: JsonValue,
) => {
  let current = spans(text);
  for (const [index, key] of parts.entries()) {
    if (current.members === undefined)
      throw new SettingRefused(
        `${parts.slice(0, index).join(".")} must be an object to contain ${key}.`,
      );
    const child = current.members.get(key);
    if (child === undefined) {
      const nested = parts
        .slice(index + 1)
        .reduceRight(
          (child, name) => `{${JSON.stringify(name)}: ${child}}`,
          JSON.stringify(value),
        );
      const member = `${JSON.stringify(key)}: ${nested}`;
      if (index > 0) {
        const open = current.start + 1;
        return `${text.slice(0, open)}${member}${current.members.size ? ", " : ""}${text.slice(open)}`;
      }
      const close = text.slice(0, current.end - 1).trimEnd().length;
      return `${text.slice(0, close)}, ${member}${text.slice(close)}`;
    }
    current = child;
  }
  return `${text.slice(0, current.start)}${JSON.stringify(value)}${text.slice(current.end)}`;
};

const keyParts = (key: string): [string, ...string[]] => {
  const [first, ...rest] = key.split(".");
  if (!first || rest.includes(""))
    throw new SettingRefused(
      "Use a key such as review.effort, with a name between dots.",
    );
  return [first, ...rest];
};

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Validates the file before exposing its contents or allowing an edit. */
const readSettingsFile = async (path: string, file?: string) => {
  const bytes = await readFile(file ?? path).catch((error: unknown) => {
    if (file === undefined && isMissing(error)) return undefined;
    throw new SettingsUnreadable(
      `Neuve can't read ${path}, so it changed nothing.`,
    );
  });
  if (bytes === undefined) return undefined;
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
    parsed = JSON.parse(text);
  } catch {
    throw new SettingsUnreadable(
      `${path} isn't valid JSON, so Neuve changed nothing. Fix it or remove it, then run this again.`,
    );
  }
  const checked = Settings.safeParse(parsed);
  if (!checked.success)
    throw new SettingsUnreadable(
      `${path} isn't valid Neuve settings, so Neuve changed nothing. Fix it or remove it, then run this again.`,
    );
  return { text, data: checked.data };
};

export const validatedSettings = async (home: string) =>
  (await readSettingsFile(settingsPath(home)))?.data;

export const settingsRoute = async (home: string) =>
  (await validatedSettings(home))?.review?.route;

/** Reads a stored value, with OTLP credentials masked before any member is selected. */
export const readSetting = async (
  key: string,
  home: string,
): Promise<unknown> => {
  const parts = keyParts(key);
  const data = await validatedSettings(home);
  const otlp = data?.telemetry?.otlp;
  if (otlp !== undefined) {
    if (otlp.headers !== undefined)
      otlp.headers = Object.fromEntries(
        Object.keys(otlp.headers).map((name) => [name, "<redacted>"]),
      );
    if (otlp.baseUrl !== new URL(otlp.baseUrl).origin)
      otlp.baseUrl = "<redacted>";
  }
  return parts.reduce<unknown>((object, part) => {
    if (typeof object === "object" && object !== null && !Array.isArray(object))
      return Object.getOwnPropertyDescriptor(object, part)?.value;
    return undefined;
  }, data);
};

/** Resolves a write to the user's regular file, keeping any settings symlink in place. */
const settingsFile = async (path: string) => {
  const info = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw new SettingsUnreadable(
      `Neuve can't read ${path}, so it changed nothing.`,
    );
  });
  if (info === undefined) return undefined;
  if (info.isFile()) return { file: path, mode: info.mode & 0o777 };
  if (!info.isSymbolicLink())
    throw new SettingsUnreadable(
      `${path} isn't a regular file, so Neuve changed nothing.`,
    );
  const file = await realpath(path).catch(() => undefined);
  const target =
    file === undefined ? undefined : await lstat(file).catch(() => undefined);
  if (
    file === undefined ||
    target === undefined ||
    !target.isFile() ||
    target.uid !== (process.getuid?.() ?? target.uid)
  )
    throw new SettingsUnreadable(
      `${path} is a link that doesn't lead to a file of yours, so Neuve changed nothing. Point it at your settings file, or remove it, then run this again.`,
    );
  return { file, mode: target.mode & 0o777 };
};

const requiredKeys = (object: z.ZodObject): string[] =>
  Object.entries(object.shape).flatMap(([name, schema]) => {
    if (schema.isOptional()) return [];
    return schema instanceof z.ZodObject
      ? requiredKeys(schema).map((key) => `${name}.${key}`)
      : [name];
  });

const issueMessage = (issue: z.core.$ZodIssue, key = ""): string => {
  const path =
    (issue.code === "unrecognized_keys" && key) || issue.path.join(".") || key;
  const message =
    issue.code === "invalid_union"
      ? issue.errors
          .map((branch) => branch.map((error) => issueMessage(error)).join(" "))
          .join(" Or ")
      : issue.message;
  return path ? `${path}: ${message}` : message;
};

/** Writes a validated value by atomic rename while retaining the file's permissions. */
export const writeSetting = async (
  key: string,
  value: JsonValue,
  home: string,
  beforeWrite?: (candidate: Settings) => void,
) => {
  const parts = keyParts(key);
  const path = settingsPath(home);
  const existing = await settingsFile(path);
  const text =
    existing === undefined
      ? undefined
      : (await readSettingsFile(path, existing.file))?.text;
  const candidate = withSetting(text ?? '{"version": 1}', parts, value);
  const parsed: unknown = JSON.parse(candidate);
  const checked = Settings.safeParse(parsed, {
    error: (issue) => {
      if (issue.code === "unrecognized_keys")
        return "Contains an unknown setting.";
      if (issue.input === undefined && issue.inst instanceof z.ZodObject)
        return `Required settings: ${requiredKeys(issue.inst)
          .map((name) => `${issue.path?.join(".")}.${name}`)
          .join(", ")}.`;
      if (issue.code === "invalid_type")
        return issue.input === undefined
          ? `Required (${issue.expected}).`
          : `Expected ${issue.expected}.`;
      if (issue.code === "invalid_value")
        return `Expected ${issue.values.map(String).join(" or ")}.`;
      return undefined;
    },
  });
  if (!checked.success)
    throw new SettingRefused(
      checked.error.issues.map((issue) => issueMessage(issue, key)).join("\n"),
    );
  beforeWrite?.(checked.data);
  const file = existing?.file ?? path;
  const output =
    text === undefined ? `${JSON.stringify(parsed, null, 2)}\n` : candidate;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, output, { mode: 0o600, flag: "wx" });
    await chmod(temporary, existing?.mode ?? 0o600);
    await rename(temporary, file);
    return checked.data;
  } finally {
    await rm(temporary, { force: true });
  }
};
