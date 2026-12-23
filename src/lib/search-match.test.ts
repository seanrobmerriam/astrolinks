import { describe, expect, it } from "vitest";
import { parseDashboard } from "./schema";
import { matchesWords, normalize, queryWords, webSearchUrl } from "./search-match";

describe("search matching", () => {
  it("ignores case and accents", () => {
    expect(normalize("Café Ünïcode")).toBe("cafe unicode");
    expect(matchesWords(normalize("Café Paris"), queryWords("CAFE"))).toBe(true);
  });
  it("needs every word, in any order", () => {
    const text = normalize("Home Assistant ha.home.lan Home automation hub");
    expect(matchesWords(text, queryWords("hub home"))).toBe(true);
    expect(matchesWords(text, queryWords("home jellyfin"))).toBe(false);
  });
  it("fills the web search template", () => {
    expect(webSearchUrl("https://duckduckgo.com/?q={query}", "a b&c")).toBe("https://duckduckgo.com/?q=a%20b%26c");
    expect(webSearchUrl("", "x")).toBe("");
  });
  it("validates search.engine in the config", () => {
    expect(parseDashboard({ search: { engine: "https://duckduckgo.com/?q={query}" } }).ok).toBe(true);
    const missing = parseDashboard({ search: { engine: "https://duckduckgo.com/" } });
    expect(missing.ok ? "" : missing.error).toMatch(/^search\.engine: must contain \{query\}/);
    expect(parseDashboard({ search: { engine: "javascript:alert('{query}')" } }).ok).toBe(false);
  });
});
