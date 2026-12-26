import parser from "@typescript-eslint/parser"
import { stateRule } from "./neuve-react-rules.js"

export default [
  {
    ignores: [
      "apps/neuve-graph/**",
      "apps/neuve-web/apps/web/src/routeTree.gen.ts",
      "**/dist/**",
      "**/.types/**",
      "**/{test,tests}/**",
      "**/*.{test,spec}.{ts,tsx}",
    ],
  },
  {
    ...stateRule,
    // These workspaces already run the rule with their own lint configuration.
    ignores: [
      "apps/app/**",
      "packages/ui/**",
      "apps/neuve-web/apps/web/**",
      "apps/neuve-web/packages/ui/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: { parser },
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            ":matches(TSAsExpression, TSTypeAssertion) > :matches(TSAnyKeyword, TSNeverKeyword)",
          message:
            "Narrow the value or validate it at the boundary instead of asserting any or never.",
        },
      ],
    },
  },
]
