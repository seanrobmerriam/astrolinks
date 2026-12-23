import { describe, expect, it } from "vitest";
import { parseDashboard } from "./schema";

function parseOk(input: unknown) {
  const result = parseDashboard(input);
  if (!result.ok) throw new Error(`expected valid input, got: ${result.error}`);
  return result.data;
}

function parseError(input: unknown) {
  const result = parseDashboard(input);
  if (result.ok) throw new Error("expected invalid input");
  return result.error;
}

describe("parseDashboard", () => {
  it("fills in defaults", () => {
    expect(parseOk(undefined)).toEqual({ services: [], bookmarkGroups: [] });
    const data = parseOk({
      services: [{ name: "Jellyfin", url: "http://jellyfin.lan" }],
      bookmarkGroups: [{ title: "Dev" }],
    });
    expect(data.services[0]).toMatchObject({ id: "jellyfin", description: "", status: "online" });
    expect(data.bookmarkGroups[0]).toEqual({ id: "dev", title: "Dev", links: [] });
  });

  it("derives ids from names and makes duplicates unique", () => {
    const data = parseOk({
      services: [
        { name: "Home Assistant", url: "http://a.lan" },
        { name: "Home Assistant", url: "http://b.lan" },
        { name: "home assistant!", url: "http://c.lan" },
        { id: "kept", name: "Other", url: "http://d.lan" },
        { name: "???", url: "http://e.lan" },
      ],
      bookmarkGroups: [{ title: "Dev", links: [{ label: "Docs", url: "https://a.dev" }, { label: "Docs", url: "https://b.dev" }] }],
    });
    expect(data.services.map((s) => s.id)).toEqual(["home-assistant", "home-assistant-2", "home-assistant-3", "kept", "item"]);
    expect(data.bookmarkGroups[0].links.map((l) => l.id)).toEqual(["docs", "docs-2"]);
  });

  it("trims text", () => {
    const data = parseOk({ services: [{ name: "  Gitea ", url: " http://git.lan ", description: " Forge " }] });
    expect(data.services[0]).toMatchObject({ name: "Gitea", url: "http://git.lan", description: "Forge" });
  });

  it.each(["javascript:alert(1)", "data:text/html,<b>x</b>", "/relative/path", "jellyfin.lan", "ftp://files.lan"])(
    "rejects the URL %s",
    (url) => {
      expect(parseError({ services: [{ name: "X", url }] })).toBe(
        "services[0].url: must be a full URL starting with http:// or https://",
      );
    },
  );

  it("enforces length limits and required fields", () => {
    expect(parseError({ services: [{ name: "x".repeat(101), url: "http://a.lan" }] })).toBe(
      "services[0].name: must be at most 100 characters",
    );
    expect(parseError({ services: [{ name: "  ", url: "http://a.lan" }] })).toBe("services[0].name: is required");
    expect(parseError({ services: [{ name: "A", url: "http://a.lan", description: "d".repeat(201) }] })).toBe(
      "services[0].description: must be at most 200 characters",
    );
  });

  it("formats nested error paths", () => {
    const error = parseError({
      services: [
        { name: "Ok", url: "http://ok.lan" },
        { name: "Bad", url: "nope" },
      ],
      bookmarkGroups: [{ title: "G", links: [{ label: "L", url: "javascript:void 0" }] }],
    });
    expect(error.split("\n")).toEqual([
      "services[1].url: must be a full URL starting with http:// or https://",
      "bookmarkGroups[0].links[0].url: must be a full URL starting with http:// or https://",
    ]);
  });

  it("reports at most five problems", () => {
    const services = Array.from({ length: 8 }, () => ({ name: "", url: "x" }));
    expect(parseError({ services }).split("\n")).toHaveLength(5);
  });

  it("rejects an unknown status", () => {
    expect(parseError({ services: [{ name: "A", url: "http://a.lan", status: "up" }] })).toMatch(/^services\[0\]\.status: /);
  });
});
