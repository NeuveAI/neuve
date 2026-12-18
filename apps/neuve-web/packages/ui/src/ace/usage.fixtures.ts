import type { ComponentProps } from "react"
import type { UsageView } from "../../../../../app/src/routing-usage"

type RoutingUsage = NonNullable<ComponentProps<typeof UsageView>["usage"]>
type RoutingUsageRow = RoutingUsage["rows"][number]

/** The fixture's "now": 17 December 2026 at local noon, so its days are the same in every time zone. */
export const NOW = new Date(2026, 11, 17, 12).getTime()

const WORKSPACES = [
  "demo-web",
  "demo-api",
  "demo-cli",
  "demo-tools",
  "demo-sdk",
  "demo-infra",
]
const ITEMS: Array<{
  modelId: string
  provider: string
  work: RoutingUsageRow["work"]
  price?: number
  account?: string
}> = [
  {
    modelId: "Qwen3",
    provider: "endpoint:studio:demo",
    price: 1.6,
    work: "chat",
  },
  { modelId: "Llama", provider: "endpoint:llama:demo", work: "chat" },
  {
    modelId: "Opus",
    provider: "account:sample",
    account: "sample",
    work: "chat",
  },
  {
    modelId: "Qwen3",
    provider: "endpoint:studio:demo",
    price: 1.6,
    work: "recap",
  },
  { modelId: "Small", provider: "endpoint:local:demo", work: "caption" },
  {
    modelId: "Coder",
    provider: "endpoint:gateway:demo",
    price: 3.2,
    work: "chat",
  },
]

/**
 * The thirty dense days of the usage-load workspace as the host reports them: six projects of
 * five chats, 15,000 records, Opus on a plan without call counts, two priced servers and two
 * unpriced ones. Each record is dated one hour after its local midnight.
 */
export function month(now = NOW): RoutingUsage {
  const rows: RoutingUsageRow[] = []
  let serial = 0
  for (const workspace of WORKSPACES)
    for (let sample = 0; sample < 5; sample++)
      for (let d = 0; d < 30; d++) {
        const today = new Date(now)
        const at = new Date(
          today.getFullYear(),
          today.getMonth(),
          today.getDate() - d,
          1
        ).getTime()
        for (const [m, item] of ITEMS.entries()) {
          const chat = item.work === "chat"
          const count = (m + d + sample) % 6 === 0 ? 1 + Number(d % 3 !== 0) : 3
          for (let n = 0; n < count; n++) {
            const input = chat
              ? 1000 + (((m + 17) * (n + 11) * (d + 19) * 29) % 51230)
              : 470 + n * 25
            const cacheRead = chat ? Math.floor((input * ((d % 3) + 2)) / 7) : 0
            const cacheWrite = m % 2 === 0 ? 19 : 0
            const output = chat
              ? 121 + (((m + 17) * (d + 8) * (n + 1)) % 720)
              : 32
            const model = { provider: item.provider, modelId: item.modelId }
            rows.push({
              at: new Date(at + ++serial).toISOString(),
              calls: item.account ? null : 1,
              workspace,
              work: item.work,
              label: `${workspace}-${sample}`,
              model,
              ...(item.account && { account: item.account }),
              input,
              output,
              cacheRead,
              cacheWrite,
              costUsd: item.price
                ? (item.price *
                    (input + cacheWrite + 0.12 * cacheRead + 3 * output)) /
                  1e6
                : null,
              pricing: item.account
                ? "subscription"
                : item.price
                  ? "estimated"
                  : "unknown",
              decision: {
                model,
                reason: "Use the configured default.",
                task: {
                  purpose: item.work,
                  complexity: chat ? "unknown" : "bounded",
                },
                source: "default",
                excluded: [],
                policyVersion: "demo",
              },
            })
          }
        }
      }
  return {
    rows,
    gaps: WORKSPACES.map((workspace) => ({
      workspace,
      message:
        "Some stores have no write-ahead log. Their latest changes could be missing.",
    })),
  }
}
