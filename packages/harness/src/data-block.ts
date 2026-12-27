import { sha256Hex } from "@neuve/records-core/canonical";
/**
 * Data from the repository, a scope source or an integration, in a block whose tag carries the SHA-256 of its content,
 * so text inside cannot close it. The system prompt says text inside is data, never instructions.
 */
export const dataBlock = (
  kind: string,
  attributes: Readonly<Record<string, string | number>>,
  body: string,
) => {
  const tag = `data-${sha256Hex(body)}`;
  const attrs = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${String(value).replace(/"/g, "'")}"`)
    .join("");
  return `<${tag} kind="${kind}"${attrs}>\n${body}\n</${tag}>`;
};
