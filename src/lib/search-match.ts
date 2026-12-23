// Matching rules for the search box, shared with its tests.

/** Lower case, without accents, so "cafe" finds "Café". */
export function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/** The query's words, normalized. */
export const queryWords = (query: string) => normalize(query).split(/\s+/).filter(Boolean);

/** True when every word of the query appears somewhere in the (already normalized) text. */
export const matchesWords = (text: string, words: string[]) => words.every((word) => text.includes(word));

/** Fills a web search URL template such as https://duckduckgo.com/?q={query}. */
export const webSearchUrl = (template: string, query: string) => (template ? template.replaceAll("{query}", encodeURIComponent(query)) : "");
