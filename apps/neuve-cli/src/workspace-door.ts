import { receivePush } from "@ace/host/door";

/**
 * Receives one push for `chat` into the bare `repository` over stdin and stdout,
 * through the same door as an isolate's push.
 */
export async function runWorkspaceDoor(
  args: readonly string[],
): Promise<number> {
  const [repository, chat, ...extra] = args;
  if (repository === undefined || chat === undefined || extra.length) {
    console.error("Usage: neuve workspace door <repository> <chat>");
    return 1;
  }
  try {
    await receivePush({
      repository,
      chat,
      stream: { output: Bun.stdin.stream(), input: Bun.stdout.writer() },
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
