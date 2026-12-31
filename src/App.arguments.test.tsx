// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, defaultArguments } from "./App";
import { livePresets } from "./data/sources";
import { coerceToolArguments } from "./lib";
import type { GraftTool } from "./lib/types";

const BOOK_SEARCH_HTML = `<!doctype html>
<html lang="en">
<head><title>Book Archive</title></head>
<body>
  <main>
    <h1>Book Archive</h1>
    <form id="book-search" action="/search" method="get">
      <label for="q">Search books</label>
      <input id="q" name="q" type="search">
      <label for="category">Category</label>
      <select id="category" name="category">
        <option value="fiction">Fiction</option>
        <option value="history">History</option>
      </select>
      <label for="min_price">Minimum price</label>
      <input id="min_price" name="min_price" type="number" min="10">
      <label for="in_stock">In stock only</label>
      <input id="in_stock" name="in_stock" type="checkbox" value="true">
      <button type="submit">Search</button>
    </form>
    <h2>Books</h2>
    <ul id="books">
      <li data-book-id="dune"><h3><a href="/books/dune">Dune</a></h3><p class="price">$15</p></li>
      <li data-book-id="cosmos"><h3><a href="/books/cosmos">Cosmos</a></h3><p class="price">$20</p></li>
      <li data-book-id="beagle"><h3><a href="/books/beagle">Beagle</a></h3><p class="price">$25</p></li>
    </ul>
  </main>
</body>
</html>`;

const REQUIRED_FILTER_HTML = `<!doctype html>
<html lang="en">
<head><title>Archive Index</title></head>
<body>
  <main>
    <h1>Archive Index</h1>
    <form id="archive-search" action="/archive" method="get">
      <label for="q">Search archive</label>
      <input id="q" name="q" type="search" required>
      <label for="edition">Edition</label>
      <select id="edition" name="edition" required>
        <option value="print">Print</option>
        <option value="digital">Digital</option>
      </select>
      <label for="page">Page</label>
      <input id="page" name="page" type="number" min="0" required>
      <label for="min_price">Minimum price</label>
      <input id="min_price" name="min_price" type="number" min="10">
      <button type="submit">Search</button>
    </form>
    <h2>Volumes</h2>
    <ul id="volumes">
      <li data-volume-id="vol-1"><h3><a href="/v/1">Volume 1</a></h3></li>
      <li data-volume-id="vol-2"><h3><a href="/v/2">Volume 2</a></h3></li>
      <li data-volume-id="vol-3"><h3><a href="/v/3">Volume 3</a></h3></li>
    </ul>
  </main>
</body>
</html>`;

let root: Root;
let container: HTMLDivElement;
let fetchedUrls: string[];

function fixtureForUrl(target: string): { title: string; html: string } {
  const secondPreset = livePresets[1];
  if (secondPreset && target.startsWith(secondPreset.url)) {
    return { title: "Archive Index", html: REQUIRED_FILTER_HTML };
  }
  return { title: "Book Archive", html: BOOK_SEARCH_HTML };
}

beforeEach(async () => {
  fetchedUrls = [];
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (address: string) => {
      const target = new URL(address, "http://localhost").searchParams.get("url")!;
      fetchedUrls.push(target);
      const fixture = fixtureForUrl(target);
      return new Response(
        JSON.stringify({
          ok: true,
          title: fixture.title,
          finalUrl: target,
          html: fixture.html,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function button(label: string): HTMLButtonElement {
  const target = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  expect(target, label).toBeDefined();
  return target!;
}

async function press(label: string) {
  const target = button(label);
  await act(async () => {
    target.click();
    await vi.advanceTimersByTimeAsync(500);
  });
}

async function typeInto(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function selectOption(field: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function latestTimelineArgs(): Record<string, unknown> {
  const pre = container.querySelector(".timeline-row .timeline-json-grid pre");
  expect(pre).not.toBeNull();
  return JSON.parse(pre!.textContent ?? "{}") as Record<string, unknown>;
}

describe("inspector default arguments", () => {
  it("omits optional enum and minimum filters unless chosen, and sends deliberate selections", async () => {
    expect(container.querySelector(".tool-name-line h3")?.textContent).toBe("search_books");

    const queryInput = container.querySelector<HTMLInputElement>("#argument-q")!;
    const categorySelect = container.querySelector<HTMLSelectElement>("#argument-category")!;
    const minPriceInput = container.querySelector<HTMLInputElement>("#argument-min_price")!;
    const inStockSelect = container.querySelector<HTMLSelectElement>("#argument-in_stock")!;

    expect(queryInput.value).toBe("");
    expect(categorySelect.value).toBe("");
    expect(categorySelect.selectedOptions[0]?.textContent).toBe("Any");
    expect(minPriceInput.value).toBe("");
    expect(inStockSelect.value).toBe("");
    expect(inStockSelect.selectedOptions[0]?.textContent).toBe("Any");

    await typeInto(queryInput, "dune");
    await press("Run tool");

    const queryOnlyUrl = new URL(fetchedUrls.at(-1)!);
    expect(queryOnlyUrl.pathname).toBe("/search");
    expect([...queryOnlyUrl.searchParams.entries()]).toEqual([["q", "dune"]]);
    expect(latestTimelineArgs()).toEqual({ q: "dune" });

    await selectOption(categorySelect, "fiction");
    await typeInto(minPriceInput, "25");
    await selectOption(inStockSelect, "false");
    await press("Run tool");

    const filteredUrl = new URL(fetchedUrls.at(-1)!);
    expect(filteredUrl.pathname).toBe("/search");
    expect([...filteredUrl.searchParams.entries()]).toEqual([
      ["q", "dune"],
      ["category", "fiction"],
      ["min_price", "25"],
      ["in_stock", "false"],
    ]);
    expect(latestTimelineArgs()).toEqual({
      q: "dune",
      category: "fiction",
      min_price: 25,
      in_stock: false,
    });
  });

  it("preserves explicit schema defaults and required defaults in the inspector", async () => {
    await press("list_books");
    expect(container.querySelector<HTMLInputElement>("#argument-offset")?.value).toBe("0");
    expect(container.querySelector<HTMLInputElement>("#argument-limit")?.value).toBe("10");
    await press("Run tool");
    expect(latestTimelineArgs()).toEqual({ offset: 0, limit: 10 });

    await press("get_book");
    expect(container.querySelector<HTMLSelectElement>("#argument-book_id")?.value).toBe("dune");
    await press("Run tool");
    expect(latestTimelineArgs()).toEqual({ book_id: "dune" });

    const secondPreset = livePresets[1]!;
    await press(secondPreset.label);
    expect(container.querySelector(".tool-name-line h3")?.textContent).toBe("search_archive");

    const queryInput = container.querySelector<HTMLInputElement>("#argument-q")!;
    const editionSelect = container.querySelector<HTMLSelectElement>("#argument-edition")!;
    const pageInput = container.querySelector<HTMLInputElement>("#argument-page")!;
    const minPriceInput = container.querySelector<HTMLInputElement>("#argument-min_price")!;

    expect(editionSelect.value).toBe("print");
    expect(pageInput.value).toBe("0");
    expect(minPriceInput.value).toBe("");

    await typeInto(queryInput, "atlas");
    await press("Run tool");

    const archiveUrl = new URL(fetchedUrls.at(-1)!);
    expect(archiveUrl.pathname).toBe("/archive");
    expect([...archiveUrl.searchParams.entries()]).toEqual([
      ["q", "atlas"],
      ["edition", "print"],
      ["page", "0"],
    ]);
    expect(latestTimelineArgs()).toEqual({ q: "atlas", edition: "print", page: 0 });
  });

  it("preserves explicit 0, false, empty string defaults and required fallbacks through coercion", () => {
    expect(defaultArguments(null)).toEqual({});

    const tool: GraftTool = {
      id: "synthetic-search",
      name: "search_items",
      description: "Synthetic tool covering optional, required and falsy schema defaults.",
      recipe: "R1",
      selector: "#search",
      fallbackSelectors: [],
      action: "fill_submit",
      readOnly: true,
      destructive: false,
      confidence: 100,
      confidenceReasons: [],
      status: "auto",
      origin: "derived",
      binding: { kind: "summary" },
      inputSchema: {
        type: "object",
        required: [
          "req_enum",
          "req_min_zero",
          "req_min_ten",
          "req_false_default",
          "req_empty_default",
        ],
        properties: {
          opt_enum: { type: "string", enum: ["fiction", "history"] },
          opt_min_ten: { type: "number", minimum: 10 },
          opt_min_zero: { type: "integer", minimum: 0 },
          opt_bool: { type: "boolean" },
          opt_zero_default: { type: "integer", minimum: 0, default: 0 },
          opt_false_default: { type: "boolean", default: false },
          opt_empty_default: { type: "string", enum: ["fiction", "history"], default: "" },
          opt_enum_default: { type: "string", enum: ["fiction", "history"], default: "history" },
          req_enum: { type: "string", enum: ["fiction", "history"] },
          req_min_zero: { type: "integer", minimum: 0 },
          req_min_ten: { type: "number", minimum: 10 },
          req_false_default: { type: "boolean", default: false },
          req_empty_default: { type: "string", enum: ["fiction", "history"], default: "" },
        },
        additionalProperties: false,
      },
    };

    const defaults = defaultArguments(tool);
    expect(defaults).toEqual({
      opt_enum: "",
      opt_min_ten: "",
      opt_min_zero: "",
      opt_bool: "",
      opt_zero_default: "0",
      opt_false_default: "false",
      opt_empty_default: "",
      opt_enum_default: "history",
      req_enum: "fiction",
      req_min_zero: "0",
      req_min_ten: "10",
      req_false_default: "false",
      req_empty_default: "",
    });

    expect(coerceToolArguments(tool, defaults)).toEqual({
      opt_zero_default: 0,
      opt_false_default: false,
      opt_enum_default: "history",
      req_enum: "fiction",
      req_min_zero: 0,
      req_min_ten: 10,
      req_false_default: false,
      req_empty_default: "",
    });

    expect(
      coerceToolArguments(tool, {
        ...defaults,
        opt_enum: "fiction",
        opt_min_ten: "15",
        opt_min_zero: "0",
        opt_bool: "false",
      }),
    ).toEqual({
      opt_enum: "fiction",
      opt_min_ten: 15,
      opt_min_zero: 0,
      opt_bool: false,
      opt_zero_default: 0,
      opt_false_default: false,
      opt_enum_default: "history",
      req_enum: "fiction",
      req_min_zero: 0,
      req_min_ten: 10,
      req_false_default: false,
      req_empty_default: "",
    });
  });
});
