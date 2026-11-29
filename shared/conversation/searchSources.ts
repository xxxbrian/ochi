import type { Step } from "../contracts";
import { textArgument } from "./tools";

export type SearchResult = { title: string; url: string; description?: string; published_at?: string };
export type SearchOutput = { query: string; results: SearchResult[] };
export type WebsiteInfo = { host: string; favicon?: string };

export function publicWebUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // Never turn credentials or a local/private result into an external image request.
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (
      url.username ||
      url.password ||
      !host.includes(".") ||
      host.length > 253 ||
      host.split(".").some((label) => label.length > 63 || !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|test)$/.test(host) ||
      /^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^::|^f[cd][\da-f]:|^fe[89ab][\da-f]:/i.test(host) ||
      (url.port && (!/^\d+$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535))
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function website(url: string): WebsiteInfo | null {
  const safe = publicWebUrl(url);
  if (!safe) return null;
  const parsed = new URL(safe);
  return {
    host: parsed.hostname.replace(/^www\./, "").replace(/\.$/, ""),
    favicon: parsed.protocol === "https:" ? `${parsed.origin}/favicon.ico` : undefined,
  };
}

export function siteHue(host: string): number {
  return [...host].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 7);
}

export function parseSearchOutput(step: Step, maxResults = 60): SearchOutput | null {
  if (step.name !== "web_search") return null;
  try {
    const output: unknown = JSON.parse(step.output ?? "");
    if (!output || typeof output !== "object" || !("results" in output) || !Array.isArray(output.results)) return null;
    const record = output as Record<string, unknown>;
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const item of output.results) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const url = publicWebUrl(row.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      results.push({
        title: textArgument(row, ["title"]) || website(url)?.host || new URL(url).hostname,
        url,
        description: typeof row.description === "string" ? row.description : undefined,
        published_at: typeof row.published_at === "string" ? row.published_at : undefined,
      });
      if (results.length >= maxResults) break;
    }
    return { query: textArgument(record, ["query"]) || textArgument(step.arguments, ["query"]), results };
  } catch {
    return null;
  }
}
