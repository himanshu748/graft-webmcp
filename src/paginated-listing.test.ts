import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureHtmlById, getFixture } from "./data/fixtures";
import { compileDocument, executeTool } from "./lib";
import { sanitizeFixtureHtml } from "./sanitize";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const publicHtml = readFileSync(resolve(rootDir, "public/fixtures/paginated-listing.html"), "utf8");
const srcHtml = readFileSync(resolve(rootDir, "src/data/fixtureHtml/paginated-listing.html"), "utf8");
const PRODUCT_IDS = ["p1", "p2", "p3", "p4", "p5", "p6"];
const NAV_RELS = ["a[rel='prev']", "a[aria-current='page']", "a[rel='next']"];
const plainDoc = () => new JSDOM(publicHtml, { url: "https://graft.test/fixtures/paginated-listing.html" }).window.document;
const navHrefs = (doc: Document) => NAV_RELS.map((sel) => doc.querySelector(`nav.pagination[aria-label] ${sel}`)?.getAttribute("href") ?? null);

describe("paginated listing offline fixture", () => {
  beforeAll(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("Event", dom.window.Event);
  });
  afterAll(() => vi.unstubAllGlobals());

  it("keeps public and bundled copies identical with valid local prev/current/next anchors", () => {
    expect(publicHtml).toBe(srcHtml);
    expect(fixtureHtmlById["paginated-listing"]).toBe(publicHtml);
    expect(getFixture("paginated-listing").sourceUrl).toBe("/fixtures/paginated-listing.html");

    const doc = plainDoc();
    const list = doc.querySelector("[role='list']");
    expect(list?.getAttribute("aria-label") || list?.getAttribute("aria-labelledby")).toBeTruthy();
    expect([...(list?.querySelectorAll(":scope > article[role='listitem']") ?? [])].map((el) => el.getAttribute("data-product-id"))).toEqual(PRODUCT_IDS);
    expect(navHrefs(doc)).toEqual(["#p1", "#p3", "#p5"]);

    for (const link of doc.querySelectorAll("a[href]")) {
      const href = link.getAttribute("href") ?? "";
      expect(href).toMatch(/^#[A-Za-z][\w:.-]*$/);
      expect(doc.getElementById(href.slice(1)), href).not.toBeNull();
    }
  });

  it.each(["plain", "sanitized"] as const)("compiles offset/limit schema and slices disjoint pairs (%s)", async (mode) => {
    let doc = plainDoc();
    if (mode === "sanitized") {
      const sanitized = sanitizeFixtureHtml(fixtureHtmlById["paginated-listing"]);
      expect(sanitized).toMatchObject({ removedAttributes: 0, neutralizedCssReferences: 0 });
      doc = sanitized.document;
      expect(navHrefs(doc)).toEqual(["#p1", "#p3", "#p5"]);
    }

    const compilation = compileDocument(doc);
    const collections = compilation.tools.filter((t) => t.recipe === "R3" && t.binding.kind === "collection");
    expect(collections.map((t) => t.name)).toEqual(["list_products"]);
    const listProducts = collections[0]!;
    expect(listProducts).toMatchObject({
      status: "auto",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          offset: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
        },
        additionalProperties: false,
      },
    });
    expect(compilation.tools.find((t) => t.name === "get_product")?.inputSchema.properties?.product_id?.enum).toEqual(PRODUCT_IDS);
    expect(compilation.snapshot.collections.filter((c) => !c.chrome)).toHaveLength(1);

    const seen: string[] = [];
    for (const [offset, expected, nextOffset, hasMore] of [
      [0, ["p1", "p2"], 2, true],
      [2, ["p3", "p4"], 4, true],
      [4, ["p5", "p6"], null, false],
      [6, [], null, false],
    ] as const) {
      const res = await executeTool(listProducts, { offset, limit: 2 }, { root: doc });
      expect(res.ok).toBe(true);
      expect(res.data).toMatchObject({ total: 6, offset, limit: 2, returnedRows: expected.length, nextOffset, hasMore });
      const rowIds = (res.data?.rows as Array<Record<string, unknown>>).map((row) => String(row.product_id));
      expect(rowIds).toEqual([...expected]);
      expect(JSON.stringify(res.data?.rows)).not.toMatch(/Previous|Next/);
      seen.push(...rowIds);
    }
    expect(seen).toEqual(PRODUCT_IDS);

    for (const [args, path] of [
      [{ offset: -1 }, "$.offset"], [{ limit: 0 }, "$.limit"], [{ limit: 26 }, "$.limit"],
      [{ limit: "2" }, "$.limit"], [{ page: 2 }, "$.page"],
    ] as Array<[Record<string, unknown>, string]>) {
      await expect(executeTool(listProducts, args, { root: doc })).rejects.toThrow(path);
    }
  });
});
