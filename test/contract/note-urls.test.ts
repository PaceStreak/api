/**
 * App contract, part 3: every in-app link the API writes into a notification, a push or an email (`url: "/..."` in
 * src/) is a page of the app's router (test/contract/app-pages.json, vendored from PaceStreak/app src/App.tsx by
 * scripts/extract-app-routes.ts). A link to no page opens the app's NotFound from the inbox and a Cloudflare Pages
 * 404 from a push or an email.
 */
import { describe, expect, it } from "vitest";
import pages from "./app-pages.json";

const sources = import.meta.glob<string>("../../src/**/*.ts", {
  eager: true,
  query: "?raw",
  import: "default",
});

/** Router path syntax to a regex: `:name` takes one segment. */
const compile = (page: string) =>
  new RegExp(
    `^${page
      .split("/")
      .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("/")}$`,
  );

/**
 * The app-relative links on `url:` lines: string and template literals starting with `/`, each `${...}` made one
 * plausible segment and the query string dropped. Absolute links (the calendar feed) start with `${` and are skipped.
 */
function noteUrls(files: Record<string, string>): { url: string; where: string }[] {
  const out: { url: string; where: string }[] = [];
  for (const [file, text] of Object.entries(files)) {
    text.split("\n").forEach((line, i) => {
      if (!/\burl\??:\s/.test(line)) return;
      for (const m of line.matchAll(/(["`])(\/[^"`]*)\1/g)) {
        const url = (m[2] as string).replace(/\$\{[^}]*\}/g, "x").replace(/[?#].*$/, "");
        out.push({ url, where: `${file.replace("../../", "")}:${i + 1}` });
      }
    });
  }
  return out;
}

describe("notification links", () => {
  const routes = pages.paths.map(compile);
  const urls = noteUrls(sources);

  it("finds the links the API writes", () => {
    const seen = new Set(urls.map((u) => u.url));
    for (const url of ["/achievements", "/records", "/buddies", "/settings/security", "/habits/x", "/u/x"])
      expect(seen).toContain(url);
  });

  it("each one is a page of the app", () => {
    const dead = urls.filter((u) => !routes.some((re) => re.test(u.url)));
    expect(dead).toEqual([]);
  });
});
