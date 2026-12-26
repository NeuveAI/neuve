/**
 * One long file, 2,400 lines with three of them changed: the large diff that the desk's stories,
 * Ace's stories and Ace's browser tests all open. It imports nothing, so each can read it.
 */
export const LONG_FILE_PATH = "src/sharing/audit-log.ts"
export const LONG_FILE_LINES = 2400
export const LONG_CHANGES = [122, 1210, 2330]

function longLine(n: number): string {
  const block = Math.floor((n - 1) / 8)
  switch ((n - 1) % 8) {
    case 0:
      return `export function auditEvent${block}(entry: AuditEntry) {`
    case 1:
      return `  const at = clock.now(); // event ${block}`
    case 2:
      return `  if (!entry.linkId) return skip("missing link", ${block});`
    case 3:
      return `  const actor = await actors.find(entry.actorId);`
    case 4:
      return `  await log.write({ kind: "share.${block}", actor, at });`
    case 5:
      return `  return { ok: true, id: entry.id };`
    case 6:
      return "}"
    default:
      return ""
  }
}

export const longOld = Array.from({ length: LONG_FILE_LINES }, (_, i) =>
  longLine(i + 1)
)
export const longNew = longOld.map((line, i) =>
  LONG_CHANGES.includes(i + 1)
    ? line.replace("clock.now()", "clock.monotonic()")
    : line
)
