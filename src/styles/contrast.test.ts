// Checks WCAG AA contrast for the theme tokens in global.css, in both themes and every accent.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { accents } from "../lib/schema";

const css = readFileSync(new URL("./global.css", import.meta.url), "utf8");

/** Variables declared in the first block whose selector is exactly `selector`. */
function block(selector: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const pattern = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "g");
  for (const match of css.matchAll(pattern)) {
    for (const [, name, value] of match[2].matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[name] = value.trim();
  }
  return vars;
}

const primitives = block(":root");
const light = { ...primitives, ...Object.fromEntries(Object.entries(block(":root")).filter(([k]) => !/^\w+-\d+$/.test(k))) };
const dark = block(".dark");

function resolve(vars: Record<string, string>, name: string): string {
  let value = vars[name] ?? primitives[name];
  for (let i = 0; value?.startsWith("var("); i++) {
    const ref = value.slice(6, -1);
    value = vars[ref] ?? primitives[ref];
    if (i > 5) break;
  }
  if (!value) throw new Error(`no value for --${name}`);
  return value;
}

/** Relative luminance of an oklch() colour. */
function luminance(oklch: string): number {
  const [l, c, h] = oklch.match(/oklch\(([^)]+)\)/)![1].split(/\s+/).map(Number);
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const r = clamp(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_);
  const g = clamp(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_);
  const bl = clamp(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

const contrast = (x: string, y: string) => {
  const [a, b] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (a + 0.05) / (b + 0.05);
};

const themes = { light, dark } as const;
const pairs: [text: string, background: string][] = [
  ["foreground", "background"],
  ["foreground", "surface"],
  ["foreground", "surface-raised"],
  ["muted", "background"],
  ["muted", "surface"],
  ["primary", "background"],
  ["primary", "surface"],
  ["primary-foreground", "primary"],
  ["success", "surface"],
  ["warning", "surface"],
  ["danger", "surface"],
  ["background", "danger"],
];

describe.each(Object.keys(themes) as (keyof typeof themes)[])("%s theme", (theme) => {
  it.each([...accents])("meets WCAG AA (4.5:1) with the %s accent", (accent) => {
    const accentLight = accent === "amber" ? {} : block(`[data-accent="${accent}"]`);
    const accentDark = accent === "amber" ? {} : block(`[data-accent="${accent}"].dark`);
    const vars = theme === "light" ? { ...themes.light, ...accentLight } : { ...themes.light, ...themes.dark, ...accentLight, ...accentDark };
    const failures = pairs
      .map(([text, background]) => [text, background, contrast(resolve(vars, text), resolve(vars, background))] as const)
      .filter(([, , ratio]) => ratio < 4.5)
      .map(([text, background, ratio]) => `${text} on ${background}: ${ratio.toFixed(2)}`);
    expect(failures).toEqual([]);
  });
});
