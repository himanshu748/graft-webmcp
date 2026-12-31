import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

import { compileDocument } from "./derive";
import { executeTool } from "./execute";
import type { GraftTool } from "./types";

function loadFixtureDocument(filename: string): Document {
  const html = readFileSync(new URL(`../../public/fixtures/${filename}`, import.meta.url), "utf8");
  return new JSDOM(html, { url: `https://graft.test/fixtures/${filename}` }).window.document;
}

function inlineDocument(html: string, path: string): Document {
  return new JSDOM(html, { url: `https://graft.test${path}` }).window.document;
}

function requireTool(tools: readonly GraftTool[], name: string): GraftTool {
  const tool = tools.find((candidate) => candidate.name === name);
  expect(tool, `expected tool ${name}`).toBeDefined();
  return tool as GraftTool;
}

describe("table edge-case fixtures", () => {
  it("preserves normal control tables and aligns colspan rows without inventing spanned values", async () => {
    const document = loadFixtureDocument("table-colspan.html");
    const compilation = compileDocument(document);

    expect(compilation.snapshot.collections).toEqual([]);
    expect(compilation.snapshot.tables.map((table) => table.selector)).toEqual([
      "#standard-units",
      "#bundle-offers",
      "#grouped-packages",
    ]);
    expect(compilation.tools.filter((tool) => tool.recipe === "R4").map((tool) => tool.name)).toEqual([
      "list_units",
      "get_unit",
      "list_bundle_offers",
      "list_grouped_packages",
    ]);

    const listUnits = requireTool(compilation.tools, "list_units");
    const getUnit = requireTool(compilation.tools, "get_unit");
    const expectedUnits = [
      { unit_id: "UN-101", name: "Patch Cable", owner: "Priya", price: "$18" },
      { unit_id: "UN-102", name: "Field Mic", owner: "Devon", price: "$64" },
    ];
    expect(compilation.snapshot.tables[0]?.rows.map((row) => row.fields)).toEqual(expectedUnits);

    const unitsResult = await executeTool(listUnits, {}, { root: document });
    expect(unitsResult.ok).toBe(true);
    expect(unitsResult.data).toMatchObject({ total: 2, rows: expectedUnits });

    const priyaUnits = await executeTool(listUnits, { owner: "priya" }, { root: document });
    expect(priyaUnits.data).toMatchObject({ total: 1, rows: [expectedUnits[0]] });

    const unitDetail = await executeTool(getUnit, { unit_id: "UN-102" }, { root: document });
    expect(unitDetail.ok).toBe(true);
    expect(unitDetail.data).toMatchObject({ row: expectedUnits[1], key: "UN-102" });

    const listBundles = requireTool(compilation.tools, "list_bundle_offers");
    const expectedBundles = [
      { name: "Bench Stand", owner: "Elena", price: "$25" },
      { name: "Shared bundle", owner: "", price: "$42" },
      { name: "Adapter Pack", owner: "Internal loan", price: "" },
      { name: "Seasonal clearance note", owner: "", price: "" },
    ];
    expect(compilation.snapshot.tables[1]?.rows.map((row) => row.fields)).toEqual(expectedBundles);

    const bundlesResult = await executeTool(listBundles, {}, { root: document });
    expect(bundlesResult.ok).toBe(true);
    expect(bundlesResult.data).toMatchObject({ total: 4, rows: expectedBundles });

    const byPrice = await executeTool(listBundles, { price: "$42" }, { root: document });
    expect(byPrice.data).toMatchObject({
      total: 1,
      rows: [{ name: "Shared bundle", owner: "", price: "$42" }],
    });

    const priceInOwner = await executeTool(listBundles, { owner: "$42" }, { root: document });
    expect(priceInOwner.data).toMatchObject({ total: 0, rows: [] });

    const duplicatedSpanInOwner = await executeTool(
      listBundles,
      { owner: "Shared bundle" },
      { root: document },
    );
    expect(duplicatedSpanInOwner.data).toMatchObject({ total: 0, rows: [] });

    const listPackages = requireTool(compilation.tools, "list_grouped_packages");
    expect(compilation.snapshot.tables[2]?.columns).toEqual([
      { key: "contact", label: "Contact", index: 0 },
      { key: "price", label: "Price", index: 2 },
    ]);
    const expectedPackages = [
      { contact: "Ada North Desk", price: "$55" },
      { contact: "Shared Desk", price: "$90" },
    ];
    expect(compilation.snapshot.tables[2]?.rows.map((row) => row.fields)).toEqual(expectedPackages);

    const packagesResult = await executeTool(listPackages, {}, { root: document });
    expect(packagesResult.data).toMatchObject({ total: 2, rows: expectedPackages });

    const filteredPackages = await executeTool(listPackages, { price: "$55" }, { root: document });
    expect(filteredPackages.data).toMatchObject({ total: 1, rows: [expectedPackages[0]] });

    const filteredByDesk = await executeTool(
      listPackages,
      { contact: "North Desk" },
      { root: document },
    );
    expect(filteredByDesk.data).toMatchObject({ total: 1, rows: [expectedPackages[0]] });
  });

  it("ignores headerless wrapper tables and isolates nested table rows", async () => {
    const document = loadFixtureDocument("table-nested.html");
    const compilation = compileDocument(document);

    expect(compilation.snapshot.collections).toEqual([]);
    expect(compilation.snapshot.tables.map((table) => table.selector)).toEqual([
      "#nested-rates",
      "#outer-orders",
      "#inner-line-items",
    ]);
    expect(compilation.tools.some((tool) => tool.selector === "#layout-wrapper")).toBe(false);
    expect(compilation.tools.filter((tool) => tool.recipe === "R4").map((tool) => tool.name)).toEqual([
      "list_service_rates",
      "list_orders",
      "get_order",
      "list_line_items",
    ]);

    const listRates = requireTool(compilation.tools, "list_service_rates");
    expect(listRates.selector).toBe("#nested-rates");
    const expectedRates = [
      { service: "Calibration", team: "Lab A", rate: "$80" },
      { service: "Inspection", team: "Lab B", rate: "$110" },
    ];
    expect(compilation.snapshot.tables[0]?.rows.map((row) => row.fields)).toEqual(expectedRates);

    const ratesResult = await executeTool(listRates, {}, { root: document });
    expect(ratesResult.data).toMatchObject({ total: 2, rows: expectedRates });
    expect(JSON.stringify(ratesResult.data?.rows)).not.toContain("Layout banner");
    expect(JSON.stringify(ratesResult.data?.rows)).not.toContain("Wrapper footnote");

    const labARates = await executeTool(listRates, { team: "Lab A" }, { root: document });
    expect(labARates.data).toMatchObject({ total: 1, rows: [expectedRates[0]] });

    const listOrders = requireTool(compilation.tools, "list_orders");
    const getOrder = requireTool(compilation.tools, "get_order");
    const expectedOrders = [
      { order_id: "ORD-101", summary: "Priority shipment", total: "$140" },
      { order_id: "ORD-102", summary: "Standard shipment", total: "$65" },
      { order_id: "ORD-103", summary: "Express Dock 4", total: "$95" },
    ];
    expect(compilation.snapshot.tables[1]?.rows.map((row) => row.fields)).toEqual(expectedOrders);

    const ordersResult = await executeTool(listOrders, {}, { root: document });
    expect(ordersResult.data).toMatchObject({ total: 3, rows: expectedOrders });
    expect(JSON.stringify(ordersResult.data?.rows)).not.toContain("Sensor Probe");
    expect(JSON.stringify(ordersResult.data?.rows)).not.toContain("Mount Bracket");

    const orderDetail = await executeTool(getOrder, { order_id: "ORD-101" }, { root: document });
    expect(orderDetail.data).toMatchObject({ row: expectedOrders[0], key: "ORD-101" });

    const headerlessNestedOrder = await executeTool(
      getOrder,
      { order_id: "ORD-103" },
      { root: document },
    );
    expect(headerlessNestedOrder.data).toMatchObject({ row: expectedOrders[2], key: "ORD-103" });

    const filteredHeaderlessOrder = await executeTool(
      listOrders,
      { summary: "Dock 4" },
      { root: document },
    );
    expect(filteredHeaderlessOrder.data).toMatchObject({ total: 1, rows: [expectedOrders[2]] });

    const listLineItems = requireTool(compilation.tools, "list_line_items");
    const expectedLineItems = [
      { part: "Sensor Probe", qty: "2" },
      { part: "Mount Bracket", qty: "4" },
    ];
    expect(compilation.snapshot.tables[2]?.rows.map((row) => row.fields)).toEqual(expectedLineItems);

    const lineItemsResult = await executeTool(listLineItems, {}, { root: document });
    expect(lineItemsResult.data).toMatchObject({ total: 2, rows: expectedLineItems });
    expect(JSON.stringify(lineItemsResult.data?.rows)).not.toContain("Priority shipment");
    expect(JSON.stringify(lineItemsResult.data?.rows)).not.toContain("ORD-101");
  });

  it("emits no table tools for an independent headerless tables fixture", () => {
    const document = loadFixtureDocument("table-headerless.html");
    const compilation = compileDocument(document);

    expect(compilation.snapshot.tables).toEqual([]);
    expect(compilation.tools.filter((tool) => tool.recipe === "R4")).toEqual([]);
    expect(compilation.tools.map((tool) => tool.name)).toEqual(["get_page_summary"]);
  });

  it("handles extreme and malformed colspan attributes without expanding unbounded arrays", async () => {
    const document = inlineDocument(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bounded colspan</title></head><body>
        <main>
          <table id="bounded-spans">
            <caption>Bounded items</caption>
            <thead>
              <tr>
                <th>Name</th>
                <th>Owner</th>
                <th>Price</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colspan="99999999">Wide notice</td>
                <td>Trailing cell</td>
              </tr>
              <tr>
                <td colspan="0">Zero span</td>
                <td colspan="-2">Negative span</td>
                <td colspan="abc">$12</td>
              </tr>
              <tr>
                <th scope="row" colspan="2">Row header bundle</th>
                <td>$99</td>
              </tr>
            </tbody>
          </table>
          <table id="wide-header">
            <caption>Wide headers</caption>
            <thead>
              <tr>
                <th colspan="99999999">Primary</th>
                <th>Tail</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colspan="99999999">Lead</td>
                <td>End</td>
              </tr>
            </tbody>
          </table>
          <table id="trailing-header-span">
            <caption>Trailing spans</caption>
            <thead>
              <tr>
                <th>Item</th>
                <th colspan="2">Contact</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Kit</td>
                <td>Ada</td>
                <td>North Desk</td>
              </tr>
            </tbody>
          </table>
        </main>
      </body></html>`,
      "/bounded-colspan.html",
    );

    const compilation = compileDocument(document);
    expect(compilation.snapshot.tables).toHaveLength(3);
    expect(compilation.snapshot.tables[1]?.columns).toHaveLength(2);

    const expectedBounded = [
      { name: "Wide notice", owner: "", price: "" },
      { name: "Zero span", owner: "Negative span", price: "$12" },
      { name: "Row header bundle", owner: "", price: "$99" },
    ];
    expect(compilation.snapshot.tables[0]?.rows.map((row) => row.fields)).toEqual(expectedBounded);

    const listBounded = requireTool(compilation.tools, "list_bounded_items");
    const boundedResult = await executeTool(listBounded, {}, { root: document });
    expect(boundedResult.data).toMatchObject({ total: 3, rows: expectedBounded });

    const listWideHeaders = requireTool(compilation.tools, "list_wide_headers");
    const wideHeaderResult = await executeTool(listWideHeaders, {}, { root: document });
    expect(wideHeaderResult.data).toMatchObject({
      total: 1,
      rows: [{ primary: "Lead", tail: "End" }],
    });

    const listTrailingSpans = requireTool(compilation.tools, "list_trailing_spans");
    expect(compilation.snapshot.tables[2]?.rows.map((row) => row.fields)).toEqual([
      { item: "Kit", contact: "Ada North Desk" },
    ]);
    const trailingSpanResult = await executeTool(listTrailingSpans, {}, { root: document });
    expect(trailingSpanResult.data).toMatchObject({
      total: 1,
      rows: [{ item: "Kit", contact: "Ada North Desk" }],
    });
  });
});
