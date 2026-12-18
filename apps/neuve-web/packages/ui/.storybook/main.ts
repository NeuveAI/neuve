import { fileURLToPath } from "node:url"
import type { StorybookConfig } from "@storybook/react-vite"
import tailwindcss from "@tailwindcss/vite"

const src = fileURLToPath(new URL("../src", import.meta.url))
const ace = fileURLToPath(new URL("../../../../app/src/", import.meta.url))
/** Ace modules that reach the host or other Settings pages; stories render Ace's parts from fixtures alone. */
const hostBound = ["host.ts", "routing-settings.tsx"].map((file) => ace + file)

const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  addons: ["@storybook/addon-themes", "@storybook/addon-a11y"],
  core: { disableTelemetry: true },
  // A built Storybook keeps React's act, which its interaction checks rely on.
  features: { developmentModeForBuild: true },
  viteFinal(viteConfig) {
    viteConfig.plugins = [
      ...(viteConfig.plugins ?? []),
      tailwindcss(),
      {
        name: "no-ace-host",
        load(id) {
          if (hostBound.includes(id.split("?")[0]!))
            throw new Error(`Storybook must not load Ace's ${id}`)
        },
      },
    ]
    viteConfig.resolve = {
      ...viteConfig.resolve,
      // Ace resolves its own React; one copy keeps hooks working across both.
      dedupe: [...(viteConfig.resolve?.dedupe ?? []), "react", "react-dom"],
      alias: [
        ...(Array.isArray(viteConfig.resolve?.alias)
          ? viteConfig.resolve.alias
          : Object.entries(viteConfig.resolve?.alias ?? {}).map(
              ([find, replacement]) => ({ find, replacement })
            )),
        { find: /^@workspace\/ui\/(.*)$/, replacement: `${src}/$1` },
      ],
    }
    return viteConfig
  },
}

export default config
