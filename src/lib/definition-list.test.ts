import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { inspectTool } from "../../api/verify";
import catalogHtml from "../data/fixtureHtml/catalog.html?raw";
import fieldGuideHtml from "../data/fixtureHtml/field-guide.html?raw";
import { buildAdapterModule, type GraftExportTool } from "../export-adapter";
import { createGraftHandlers } from "../runtime";
import { sanitizeFixtureHtml } from "../sanitize";
import { compileDocument, deriveToolsFromSnapshot } from "./derive";
import { snapshotFingerprint } from "./snapshot";
import { executeTool } from "./execute";
import type {
  GraftTool,
  ModelContextLike,
  ModelContextToolDescriptor,
} from "./types";
import { WebMCPRegistry } from "./webmcp";

function loadFixtureHtml(filename: string): string {
  return readFileSync(new URL(`../../public/fixtures/${filename}`, import.meta.url), "utf8");
}

function loadFixtureDocument(filename: string): Document {
  return new JSDOM(loadFixtureHtml(filename), {
    url: `https://graft.test/fixtures/${filename}`,
  }).window.document;
}

function inlineDocument(html: string, path: string): Document {
  return new JSDOM(html, { url: `https://graft.test${path}` }).window.document;
}

function requireTool(tools: readonly GraftTool[], name: string): GraftTool {
  const tool = tools.find((candidate) => candidate.name === name);
  expect(tool, `expected tool ${name}`).toBeDefined();
  return tool as GraftTool;
}

class FakeModelContext extends EventTarget implements ModelContextLike {
  descriptors = new Map<string, ModelContextToolDescriptor>();

  registerTool = vi.fn(
    async (descriptor: ModelContextToolDescriptor, options?: { signal?: AbortSignal }) => {
      this.descriptors.set(descriptor.name, descriptor);
      options?.signal?.addEventListener(
        "abort",
        () => this.descriptors.delete(descriptor.name),
        { once: true },
      );
    },
  );

  unregisterTool = vi.fn(async (name: string) => {
    this.descriptors.delete(name);
  });
}

describe("definition-list lookup recipe (R5)", () => {
  beforeAll(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("Event", dom.window.Event);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("treats missing or undefined definitionLists in stored snapshots like an empty list", () => {
    const { snapshot, tools } = compileDocument(inlineDocument(catalogHtml, "/catalog.html"));
    const { definitionLists, ...stored } = snapshot;
    expect(definitionLists).toEqual([]);

    for (const input of [stored, { ...stored, definitionLists: undefined }]) {
      expect(deriveToolsFromSnapshot(input)).toEqual(tools);
      expect(snapshotFingerprint(input)).toBe(snapshotFingerprint(snapshot));
    }
  });

  it.each(["plain", "sanitized"] as const)(
    "compiles distinct product/spec and FAQ definition lists with evidence and preserves unrelated tools (%s)",
    async (mode) => {
      const html = loadFixtureHtml("definition-list-product-faq.html");
      const document =
        mode === "sanitized"
          ? sanitizeFixtureHtml(html).document
          : new JSDOM(html, {
              url: "https://graft.test/fixtures/definition-list-product-faq.html",
            }).window.document;

      const compilation = compileDocument(document);
      expect(compilation.snapshot.definitionLists.map((list) => list.selector)).toEqual([
        "#technical-specs",
        "#shipping-faq",
      ]);
      expect(compilation.tools.map((tool) => tool.name)).toEqual([
        "get_page_summary",
        "get_page_outline",
        "list_navigation",
        "list_accessories",
        "get_accessory",
        "list_bundles",
        "get_bundle",
        "lookup_technical_specs",
        "lookup_shipping_faq",
      ]);

      const specs = requireTool(compilation.tools, "lookup_technical_specs");
      const faq = requireTool(compilation.tools, "lookup_shipping_faq");

      expect(specs).toMatchObject({
        recipe: "R5",
        selector: "#technical-specs",
        action: "read",
        readOnly: true,
        destructive: false,
        status: "auto",
        confidence: 100,
        binding: { kind: "definition_list" },
        inputSchema: {
          type: "object",
          properties: {
            term: { type: "string", minLength: 1, maxLength: 200 },
            offset: { type: "integer", minimum: 0, default: 0 },
            limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
          },
          additionalProperties: false,
        },
      });
      expect(specs.confidenceReasons).toEqual(
        expect.arrayContaining([
          expect.stringContaining("+20: Definition list is labelled"),
          expect.stringContaining("+15: Definition list selector resolves uniquely"),
          expect.stringContaining("+15: Native definition list pairs terms with descriptions"),
          expect.stringContaining("+10: Lookup term and pagination map to typed parameters"),
        ]),
      );

      expect(faq).toMatchObject({
        recipe: "R5",
        selector: "#shipping-faq",
        action: "read",
        readOnly: true,
        destructive: false,
        status: "auto",
        confidence: 90,
        binding: { kind: "definition_list" },
      });
      expect(faq.confidenceReasons).toEqual(
        expect.arrayContaining([
          expect.stringContaining("-20: One or more terms are repeated in this definition list"),
        ]),
      );

      for (const tool of [specs, faq]) {
        expect(
          inspectTool(
            {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              annotations: { readOnlyHint: tool.readOnly, untrustedContentHint: true },
            },
            { inputSchema: true, annotations: true },
          ).issues,
        ).toEqual([]);
      }

      const clicks = vi.fn();
      document.addEventListener("click", clicks);
      const htmlBefore = document.body.innerHTML;

      const allSpecs = await executeTool(specs, {}, { root: document });
      expect(allSpecs.ok).toBe(true);
      expect(allSpecs.data).toMatchObject({
        total: 6,
        offset: 0,
        limit: 10,
        returnedRows: 6,
        hasMore: false,
        nextOffset: null,
        rows: [
          { term: "Inputs", definitions: ["2 balanced XLR"] },
          { term: "Output", definitions: ["Stereo TRS pair"] },
          { term: "Power options", definitions: ["USB-C 5V", "9V DC center-negative"] },
          { term: "Color", definitions: ["Anodized matte black"] },
          { term: "Finish", definitions: ["Anodized matte black"] },
          { term: "Weight:", definitions: ["640 g"] },
        ],
      });
      const serializedSpecs = JSON.stringify(allSpecs);
      for (const secret of [
        "internal-rev-4",
        "factory-only",
        "debug-tag",
        "KST-INTERNAL-99",
        "IGNORED-BATCH",
      ]) {
        expect(serializedSpecs).not.toContain(secret);
      }

      const pagedSpecs = await executeTool(specs, { offset: 1, limit: 2 }, { root: document });
      expect(pagedSpecs.data).toMatchObject({
        total: 6,
        offset: 1,
        limit: 2,
        returnedRows: 2,
        hasMore: true,
        nextOffset: 3,
        rows: [
          { term: "Output", definitions: ["Stereo TRS pair"] },
          { term: "Power options", definitions: ["USB-C 5V", "9V DC center-negative"] },
        ],
      });

      const byTerm = await executeTool(specs, { term: "  weight  " }, { root: document });
      expect(byTerm.ok).toBe(true);
      expect(byTerm.data).toMatchObject({
        term: "weight",
        found: true,
        duplicate: false,
        total: 1,
        rows: [{ term: "Weight:", definitions: ["640 g"] }],
      });

      const synonym = await executeTool(specs, { term: "finish" }, { root: document });
      expect(synonym.data).toMatchObject({
        found: true,
        duplicate: false,
        rows: [{ term: "Finish", definitions: ["Anodized matte black"] }],
      });

      const missing = await executeTool(specs, { term: "Bluetooth" }, { root: document });
      expect(missing.ok).toBe(true);
      expect(missing.message).toContain("no visible entry matched");
      expect(missing.data).toMatchObject({
        term: "Bluetooth",
        found: false,
        duplicate: false,
        total: 0,
        rows: [],
        returnedRows: 0,
        hasMore: false,
        nextOffset: null,
      });

      const blank = await executeTool(specs, { term: "   " }, { root: document });
      expect(blank.ok).toBe(true);
      expect(blank.data).toMatchObject({ found: false, total: 0, rows: [] });

      const allFaq = await executeTool(faq, {}, { root: document });
      expect(allFaq.data).toMatchObject({
        total: 4,
        rows: [
          {
            term: "How long does shipping take?",
            definitions: ["Orders ship within 2 business days."],
          },
          {
            term: "What is the return window?",
            definitions: ["30 days unopened or inspected."],
          },
          {
            term: "Warranty",
            definitions: ["Two-year hardware warranty for original buyers."],
          },
          {
            term: "Warranty",
            definitions: ["Extended studio fleet coverage is available by invoice."],
          },
        ],
      });
      const serializedFaq = JSON.stringify(allFaq);
      for (const secret of [
        "Secret freight partner",
        "Orphaned visible reply",
        "Collapsed hidden reply",
      ]) {
        expect(serializedFaq).not.toContain(secret);
      }

      const duplicate = await executeTool(faq, { term: "warranty" }, { root: document });
      expect(duplicate.ok).toBe(true);
      expect(duplicate.message).toContain("2 duplicate entries");
      expect(duplicate.data).toMatchObject({
        term: "warranty",
        found: true,
        duplicate: true,
        total: 2,
        returnedRows: 2,
        rows: [
          {
            term: "Warranty",
            definitions: ["Two-year hardware warranty for original buyers."],
          },
          {
            term: "Warranty",
            definitions: ["Extended studio fleet coverage is available by invoice."],
          },
        ],
      });

      // Unrelated tools continue executing normally.
      const bundles = requireTool(compilation.tools, "list_bundles");
      const bundleResult = await executeTool(bundles, {}, { root: document });
      expect(bundleResult.data).toMatchObject({ total: 2 });

      expect(clicks).not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe(htmlBefore);
    },
  );

  it("reads live DOM changes, enforces argument validation, respects cancellation and fails closed on stale targets", async () => {
    const document = loadFixtureDocument("definition-list-product-faq.html");
    const compilation = compileDocument(document);
    const specs = requireTool(compilation.tools, "lookup_technical_specs");
    const faq = requireTool(compilation.tools, "lookup_shipping_faq");

    for (const [args, path] of [
      [{ term: "" }, "$.term"],
      [{ term: 42 }, "$.term"],
      [{ term: "x".repeat(201) }, "$.term"],
      [{ offset: -1 }, "$.offset"],
      [{ limit: 0 }, "$.limit"],
      [{ limit: 26 }, "$.limit"],
      [{ invented: true }, "$.invented"],
    ] as Array<[Record<string, unknown>, string]>) {
      await expect(executeTool(specs, args, { root: document })).rejects.toThrow(path);
    }

    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(
      executeTool(specs, { term: "Inputs" }, { root: document, signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Tight output budget bounds serialized payload and preserves continuation metadata.
    const budgeted = await executeTool(specs, { offset: 0, limit: 10 }, {
      root: document,
      maxOutputChars: 350,
    });
    expect(budgeted.ok).toBe(true);
    expect(JSON.stringify(budgeted).length).toBeLessThanOrEqual(350);
    expect(budgeted.data).toMatchObject({ total: 6, hasMore: true, truncated: true });

    // Live DOM text updates and hiding are reflected immediately on subsequent reads.
    const firstDd = document.querySelector("#technical-specs dd") as HTMLElement;
    firstDd.textContent = "4 balanced XLR";
    const updated = await executeTool(specs, { term: "Inputs" }, { root: document });
    expect(updated.data).toMatchObject({
      found: true,
      rows: [{ term: "Inputs", definitions: ["4 balanced XLR"] }],
    });

    const firstGroup = document.querySelector("#technical-specs > div") as HTMLElement;
    firstGroup.setAttribute("hidden", "");
    const afterHide = await executeTool(specs, { term: "Inputs" }, { root: document });
    expect(afterHide.data).toMatchObject({ found: false, total: 0, rows: [] });

    // Hiding the target <dl> itself fails closed with a stale-contract error.
    const specsDl = document.getElementById("technical-specs") as HTMLElement;
    specsDl.setAttribute("hidden", "");
    await expect(executeTool(specs, {}, { root: document })).rejects.toThrow(
      "hidden or no longer well formed",
    );

    // Malforming a live <dl> fails closed with a stale-contract error.
    const faqDl = document.getElementById("shipping-faq") as HTMLElement;
    const orphanDd = document.createElement("dd");
    orphanDd.textContent = "Orphan";
    faqDl.prepend(orphanDd);
    await expect(executeTool(faq, {}, { root: document })).rejects.toThrow(
      "hidden or no longer well formed",
    );

    // Removing the target element fails closed with a stale-selector error.
    specsDl.remove();
    await expect(executeTool(specs, {}, { root: document })).rejects.toThrow(
      "selector no longer resolves uniquely",
    );
  });

  it("emits no definition-list tools for malformed, hidden, ignored, form-layout or chrome definition lists", () => {
    const document = loadFixtureDocument("definition-list-malformed.html");
    const compilation = compileDocument(document);

    expect(compilation.snapshot.definitionLists).toEqual([]);
    expect(compilation.tools.filter((tool) => tool.recipe === "R5")).toEqual([]);
    expect(compilation.tools.map((tool) => tool.name)).toEqual(["get_page_summary"]);
  });

  it("keeps distinct lists separate on heading collisions and scores confidence evidence consistently", async () => {
    const collisionDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Dual specs</title></head><body>
        <main>
          <h1>Dual specs</h1>
          <section class="audio-group">
            <h2>Specifications</h2>
            <dl id="audio-specs">
              <dt>Inputs</dt><dd>2 XLR</dd>
              <dt>Gain</dt><dd>60 dB</dd>
            </dl>
          </section>
          <section class="power-group">
            <h2>Specifications</h2>
            <dl id="power-specs">
              <dt>Supply</dt><dd>9V DC</dd>
              <dt>Draw</dt><dd>120 mA</dd>
            </dl>
          </section>
        </main>
      </body></html>`,
      "/dual-specs.html",
    );

    const collisionCompile = compileDocument(collisionDoc);
    const first = requireTool(collisionCompile.tools, "lookup_specifications");
    const second = requireTool(collisionCompile.tools, "lookup_specifications_2");
    expect(first).toMatchObject({ selector: "#audio-specs", confidence: 85, status: "auto" });
    expect(second).toMatchObject({ selector: "#power-specs", confidence: 85, status: "auto" });
    expect(second.confidenceReasons.some((reason) => reason.includes("-15:"))).toBe(true);

    expect((await executeTool(first, { term: "Inputs" }, { root: collisionDoc })).data).toMatchObject({
      found: true,
      rows: [{ term: "Inputs", definitions: ["2 XLR"] }],
    });
    expect((await executeTool(first, { term: "Supply" }, { root: collisionDoc })).data).toMatchObject({
      found: false,
      total: 0,
    });
    expect((await executeTool(second, { term: "Supply" }, { root: collisionDoc })).data).toMatchObject({
      found: true,
      rows: [{ term: "Supply", definitions: ["9V DC"] }],
    });

    // Positional selectors and duplicate terms adjust confidence and status transparently.
    const positionalDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Positional lists</title></head><body>
        <main>
          <h1>Positional lists</h1>
          <h2>Audio specs</h2>
          <dl>
            <dt>Inputs</dt><dd>2 XLR</dd>
            <dt>Gain</dt><dd>60 dB</dd>
          </dl>
          <h2>Power specs</h2>
          <dl>
            <dt>Supply</dt><dd>9V DC</dd>
            <dt>Supply</dt><dd>USB-C 5V</dd>
          </dl>
        </main>
      </body></html>`,
      "/positional-lists.html",
    );
    const positionalTools = compileDocument(positionalDoc).tools;
    const audioPos = requireTool(positionalTools, "lookup_audio_specs");
    const powerPos = requireTool(positionalTools, "lookup_power_specs");
    expect(audioPos).toMatchObject({ confidence: 70, status: "auto" });
    expect(audioPos.confidenceReasons.some((reason) => reason.includes("-25:"))).toBe(true);
    expect(powerPos).toMatchObject({ confidence: 50, status: "held" });
    expect(powerPos.confidenceReasons.some((reason) => reason.includes("-25:"))).toBe(true);
    expect(powerPos.confidenceReasons.some((reason) => reason.includes("-20:"))).toBe(true);

    // Class-only labels carry a class-inference penalty; unlabelled positional lists are rejected.
    const classDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Class label</title></head><body>
        <main>
          <dl class="warranty-terms">
            <dt>Coverage</dt><dd>2 years</dd>
            <dt>Coverage</dt><dd>Parts and labor</dd>
          </dl>
        </main>
      </body></html>`,
      "/class-label.html",
    );
    const classTool = requireTool(compileDocument(classDoc).tools, "lookup_warranty_terms");
    expect(classTool).toMatchObject({ confidence: 50, status: "held" });
    expect(classTool.confidenceReasons.some((reason) => reason.includes("class attribute"))).toBe(true);

    const unlabelledPositionalDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Unlabelled</title></head><body>
        <main>
          <dl><dt>A</dt><dd>1</dd><dt>B</dt><dd>2</dd></dl>
          <dl><dt>C</dt><dd>3</dd><dt>D</dt><dd>4</dd></dl>
        </main>
      </body></html>`,
      "/unlabelled-positional.html",
    );
    const unlabelledR5 = compileDocument(unlabelledPositionalDoc).tools.filter(
      (tool) => tool.recipe === "R5",
    );
    expect(unlabelledR5).toHaveLength(2);
    expect(unlabelledR5.every((tool) => tool.status === "rejected")).toBe(true);
  });

  it("stops heading search across sibling definition lists, skips nested dl and closed details text, and leaves existing fixtures intact", async () => {
    const boundaryDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Boundaries</title></head><body>
        <main>
          <section>
            <h2>Audio specs</h2>
            <dl id="outer-specs">
              <dt>Channel</dt>
              <dd>
                Stereo
                <details><summary>Details</summary><p>Hidden collapsed note</p></details>
                <dl id="nested-dl"><dt>Nested A</dt><dd>1</dd><dt>Nested B</dt><dd>2</dd></dl>
              </dd>
              <dt>Gain</dt>
              <dd>60 dB</dd>
            </dl>
            <dl id="second-unlabelled">
              <dt>Width</dt><dd>14 cm</dd>
              <dt>Depth</dt><dd>9 cm</dd>
            </dl>
          </section>
        </main>
      </body></html>`,
      "/boundaries.html",
    );

    const boundaryCompile = compileDocument(boundaryDoc);
    expect(boundaryCompile.snapshot.definitionLists.map((list) => list.selector)).toEqual([
      "#outer-specs",
      "#second-unlabelled",
    ]);
    const outer = requireTool(boundaryCompile.tools, "lookup_audio_specs");
    const second = requireTool(boundaryCompile.tools, "lookup_definitions");
    expect(second).toMatchObject({ selector: "#second-unlabelled", confidence: 70, status: "auto" });
    expect(second.confidenceReasons.some((reason) => reason.includes("no heading"))).toBe(true);

    const channel = await executeTool(outer, { term: "Channel" }, { root: boundaryDoc });
    expect(JSON.stringify(channel.data?.rows)).toContain("Stereo");
    expect(JSON.stringify(channel.data?.rows)).not.toContain("Hidden collapsed note");

    // Existing catalog and field-guide fixtures do not emit spurious R5 tools.
    const catalogCompile = compileDocument(inlineDocument(catalogHtml, "/fixtures/catalog.html"));
    expect(catalogCompile.snapshot.definitionLists).toEqual([]);
    expect(catalogCompile.tools.filter((tool) => tool.recipe === "R5")).toEqual([]);
    expect(catalogCompile.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["search_catalog", "list_products", "get_product", "add_to_demo_cart"]),
    );

    const guideCompile = compileDocument(
      inlineDocument(fieldGuideHtml, "/fixtures/field-guide.html"),
    );
    expect(guideCompile.snapshot.definitionLists).toEqual([]);
    expect(guideCompile.tools.filter((tool) => tool.recipe === "R5")).toEqual([]);
  });

  it("integrates with WebMCPRegistry, createGraftHandlers and exported adapters", async () => {
    const document = loadFixtureDocument("definition-list-product-faq.html");
    const compilation = compileDocument(document);
    const r5Tools = compilation.tools.filter((tool) => tool.recipe === "R5");
    expect(r5Tools.map((tool) => tool.name)).toEqual([
      "lookup_technical_specs",
      "lookup_shipping_faq",
    ]);

    const context = new FakeModelContext();
    const registry = new WebMCPRegistry({ modelContext: context, root: document });
    const report = await registry.register(r5Tools);
    expect(report.registered).toEqual(["lookup_technical_specs", "lookup_shipping_faq"]);
    expect(context.descriptors.get("lookup_technical_specs")?.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
    });

    const wire = await context.descriptors
      .get("lookup_technical_specs")
      ?.execute({ term: "Inputs" });
    expect(wire?.isError).toBeUndefined();
    expect(wire?.content?.[0]?.type).toBe("text");
    expect(wire?.structuredContent).toMatchObject({
      found: true,
      rows: [{ term: "Inputs", definitions: ["2 balanced XLR"] }],
    });
    await registry.dispose();

    const handlers = createGraftHandlers(r5Tools, { root: document });
    const specsHandler = handlers.lookup_technical_specs;
    const faqHandler = handlers.lookup_shipping_faq;
    expect(specsHandler).toBeDefined();
    expect(faqHandler).toBeDefined();

    const specsWire = await specsHandler!({ term: "Power options" });
    expect(specsWire.isError).toBeUndefined();
    expect(specsWire.structuredContent).toMatchObject({
      found: true,
      rows: [{ term: "Power options", definitions: ["USB-C 5V", "9V DC center-negative"] }],
    });

    const faqWire = await faqHandler!({ term: "Warranty" });
    expect(faqWire.structuredContent).toMatchObject({
      found: true,
      duplicate: true,
      total: 2,
    });

    const exportTools: GraftExportTool[] = r5Tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: tool.readOnly, untrustedContentHint: true },
      recipe: tool.recipe,
      selector: tool.selector,
      action: tool.action,
      destructive: tool.destructive,
    }));
    const adapterSource = buildAdapterModule(
      { product: "Graft", version: 1, tools: r5Tools },
      exportTools,
      "var GraftRuntime = {};",
    );
    expect(adapterSource).toContain("// Tools: lookup_technical_specs, lookup_shipping_faq");
    expect(adapterSource).toContain("// Every automatically exported tool is read-only.");
    expect(adapterSource).toContain("// No exported tool performs a consequential mutation.");
    expect(adapterSource).toContain('"kind": "definition_list"');
  });

  it("keeps snapshots bounded at 100 entries while live lookup and pagination read past 100 entries without many-to-many amplification", async () => {
    const pairs = Array.from(
      { length: 101 },
      (_, index) => `<dt>Term ${index + 1}</dt><dd>Definition ${index + 1}</dd>`,
    ).join("");
    const largeDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Large specs</title></head><body>
        <main>
          <h1>Large specs</h1>
          <h2>Large specs</h2>
          <dl id="large-specs">${pairs}</dl>
        </main>
      </body></html>`,
      "/large-specs.html",
    );

    const largeCompile = compileDocument(largeDoc);
    expect(largeCompile.snapshot.definitionLists[0]?.entries).toHaveLength(100);
    expect(largeCompile.snapshot.definitionLists[0]?.hasDuplicateTerms).toBe(false);

    const largeTool = requireTool(largeCompile.tools, "lookup_large_specs");
    expect(largeTool).toMatchObject({ status: "auto", confidence: 100 });

    const lastTerm = await executeTool(largeTool, { term: "Term 101" }, { root: largeDoc });
    expect(lastTerm.ok).toBe(true);
    expect(lastTerm.data).toMatchObject({
      term: "Term 101",
      found: true,
      duplicate: false,
      total: 1,
      returnedRows: 1,
      hasMore: false,
      nextOffset: null,
      rows: [{ term: "Term 101", definitions: ["Definition 101"] }],
    });

    const lastPage = await executeTool(largeTool, { offset: 100, limit: 10 }, { root: largeDoc });
    expect(lastPage.ok).toBe(true);
    expect(lastPage.data).toMatchObject({
      total: 101,
      offset: 100,
      limit: 10,
      returnedRows: 1,
      hasMore: false,
      nextOffset: null,
      rows: [{ term: "Term 101", definitions: ["Definition 101"] }],
    });

    const missing = await executeTool(largeTool, { term: "Term 102" }, { root: largeDoc });
    expect(missing.ok).toBe(true);
    expect(missing.data).toMatchObject({
      term: "Term 102",
      found: false,
      duplicate: false,
      total: 0,
      rows: [],
    });

    // Many terms paired to many definitions share the group definitions array rather than cloning M x N.
    const manyTerms = Array.from({ length: 120 }, (_, i) => `<dt>Alias ${i + 1}</dt>`).join("");
    const manyDefs = Array.from({ length: 120 }, (_, i) => `<dd>Value ${i + 1}</dd>`).join("");
    const sharedDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Shared aliases</title></head><body>
        <main>
          <h1>Shared aliases</h1>
          <h2>Shared aliases</h2>
          <dl id="shared-aliases">${manyTerms}${manyDefs}</dl>
        </main>
      </body></html>`,
      "/shared-aliases.html",
    );

    const sharedCompile = compileDocument(sharedDoc);
    const sharedEntries = sharedCompile.snapshot.definitionLists[0]?.entries ?? [];
    expect(sharedEntries).toHaveLength(100);
    expect(sharedEntries[0]?.definitions).toHaveLength(120);
    expect(sharedEntries[0]?.definitions).toBe(sharedEntries[99]?.definitions);

    const sharedTool = requireTool(sharedCompile.tools, "lookup_shared_aliases");
    const lastAlias = await executeTool(
      sharedTool,
      { term: "Alias 120" },
      { root: sharedDoc, maxOutputChars: 1_500 },
    );
    expect(lastAlias.ok).toBe(true);
    expect(JSON.stringify(lastAlias).length).toBeLessThanOrEqual(1_500);
    expect(lastAlias.data).toMatchObject({
      term: "Alias 120",
      found: true,
      duplicate: false,
      total: 1,
      returnedRows: 1,
      hasMore: false,
      nextOffset: null,
      truncated: true,
      rows: [
        {
          term: "Alias 120",
          definitions: Array.from({ length: 10 }, (_, i) => `Value ${i + 1}`),
        },
      ],
    });

    const tailPage = await executeTool(
      sharedTool,
      { offset: 115, limit: 10 },
      { root: sharedDoc, maxOutputChars: 1_500 },
    );
    expect(tailPage.ok).toBe(true);
    expect(JSON.stringify(tailPage).length).toBeLessThanOrEqual(1_500);
    expect(tailPage.data).toMatchObject({
      total: 120,
      offset: 115,
      limit: 10,
      returnedRows: 5,
      hasMore: false,
      nextOffset: null,
      truncated: true,
    });
    expect(
      (tailPage.data?.rows as Array<{ term: string }>).map((row) => row.term),
    ).toEqual(["Alias 116", "Alias 117", "Alias 118", "Alias 119", "Alias 120"]);
  });

  it("limits closed-details text skipping to definition lists without altering section groups", () => {
    const sectionDoc = inlineDocument(
      `<!doctype html><html lang="en"><head><title>Section details</title></head><body>
        <main id="surface">
          <section id="cap-one" data-graft-section="capability">
            <h2>First capability</h2>
            <div data-field="summary">Visible <details><summary>More</summary><span>Nested detail</span></details></div>
          </section>
          <section id="cap-two" data-graft-section="capability">
            <h2>Second capability</h2>
            <p data-field="summary">Plain summary.</p>
          </section>
        </main>
      </body></html>`,
      "/section-details.html",
    );

    const compiled = compileDocument(sectionDoc);
    expect(compiled.snapshot.sectionGroups[0]?.sections[0]?.summary).toContain("Nested detail");
  });
});
