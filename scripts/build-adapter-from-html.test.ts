import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectTool } from "../api/verify";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliPath = join(repositoryRoot, "scripts/build-adapter-from-html.ts");
const ownerCliPath = join(repositoryRoot, "scripts/build-owner-adapter.ts");
const ownerHtmlPath = join(repositoryRoot, "examples/owner-site/index.html");
const ownerScriptPath = join(repositoryRoot, "examples/owner-site/owner.js");
const viteNodePath = join(repositoryRoot, "node_modules/vite-node/vite-node.mjs");
const fixturePath = join(repositoryRoot, "public/fixtures/catalog.html");
const temporaryDirectories: string[] = [];
const CLI_TEST_TIMEOUT_MS = 20_000;
let importSequence = 0;

interface CliRun {
  directory: string;
  outputPath: string;
  reviewPath?: string;
  reviewSource?: string;
  status: number | null;
  stdout: string;
  stderr: string;
}

function createDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "graft-html-export-review-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runCli(review?: unknown, rawReviewSource?: string, htmlSource?: string): CliRun {
  const directory = createDirectory();
  const outputPath = join(directory, "adapter.mjs");
  const sourcePath = htmlSource === undefined ? fixturePath : join(directory, "page.html");
  if (htmlSource !== undefined) writeFileSync(sourcePath, htmlSource);
  const reviewPath = review === undefined && rawReviewSource === undefined
    ? undefined
    : join(directory, "review.json");
  const reviewSource = reviewPath
    ? rawReviewSource ?? JSON.stringify(review, null, 2)
    : undefined;
  if (reviewPath && reviewSource !== undefined) writeFileSync(reviewPath, reviewSource);

  const result = spawnSync(
    process.execPath,
    [
      viteNodePath,
      cliPath,
      sourcePath,
      "https://owner.example/catalog",
      outputPath,
      ...(reviewPath ? ["--review", reviewPath] : []),
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );

  return {
    directory,
    outputPath,
    reviewPath,
    reviewSource,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function readAdapter(outputPath: string) {
  importSequence += 1;
  return import(`${pathToFileURL(outputPath).href}?test=${importSequence}`);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("HTML adapter review overlay", { timeout: CLI_TEST_TIMEOUT_MS }, () => {
  it("publishes an exactly named held candidate and records the review provenance", async () => {
    const run = runCli({
      version: 1,
      decisions: [{ name: "add_to_demo_cart", status: "published" }],
    });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("add_to_demo_cart         published");
    const adapter = await readAdapter(run.outputPath);
    const reviewedCandidate = adapter.graftManifest.tools.find(
      (tool: { name: string }) => tool.name === "add_to_demo_cart",
    );
    expect(reviewedCandidate.status).toBe("published");
    expect(reviewedCandidate.annotations).toEqual({
      readOnlyHint: false,
      untrustedContentHint: true,
      consequentialHint: true,
    });
    expect(adapter.graftTools.map((tool: { name: string }) => tool.name)).toContain(
      "add_to_demo_cart",
    );
    const exportedCart = adapter.graftTools.find(
      (tool: { name: string }) => tool.name === "add_to_demo_cart",
    );
    expect(exportedCart.annotations).toEqual({
      readOnlyHint: false,
      untrustedContentHint: true,
      consequentialHint: true,
    });
    const exportedProducts = adapter.graftTools.find(
      (tool: { name: string }) => tool.name === "list_products",
    );
    expect(exportedProducts.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
    });
    expect(adapter.graftManifest.provenance.humanReview).toEqual({
      version: 1,
      file: basename(run.reviewPath as string),
      sha256: createHash("sha256").update(run.reviewSource as string).digest("hex"),
      decisions: [{ name: "add_to_demo_cart", status: "published" }],
    });
    expect(adapter.graftManifest.provenance.generatorSourcesSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(adapter.graftManifest.provenance.graftRevision).toMatch(/^[a-f0-9]{40}$/);
    expect(["clean", "dirty"]).toContain(adapter.graftManifest.provenance.graftSourceState);
    const adapterSource = readFileSync(run.outputPath, "utf8");
    const checksumSource = readFileSync(`${run.outputPath}.sha256`, "utf8");
    expect(checksumSource).toBe(
      `${createHash("sha256").update(adapterSource).digest("hex")}  ${basename(run.outputPath)}\n`,
    );
  });

  it("leaves held candidates and provenance unchanged without a review file", async () => {
    const run = runCli();

    expect(run.status, run.stderr).toBe(0);
    const adapter = await readAdapter(run.outputPath);
    const heldCandidate = adapter.graftManifest.tools.find(
      (tool: { name: string }) => tool.name === "add_to_demo_cart",
    );
    expect(heldCandidate.status).toBe("held");
    expect(heldCandidate.annotations).toEqual({
      readOnlyHint: false,
      untrustedContentHint: true,
      consequentialHint: true,
    });
    expect(adapter.graftTools.map((tool: { name: string }) => tool.name)).not.toContain(
      "add_to_demo_cart",
    );
    expect(adapter.graftManifest.provenance).not.toHaveProperty("humanReview");
    expect(adapter.graftManifest.tools.map((tool: { name: string; status: string }) => [
      tool.name,
      tool.status,
    ])).toEqual([
      ["get_page_summary", "auto"],
      ["get_page_outline", "auto"],
      ["search_catalog", "auto"],
      ["list_products", "auto"],
      ["get_product", "auto"],
      ["list_device_controls", "rejected"],
      ["add_to_demo_cart", "held"],
    ]);
    expect(adapter.graftManifest.provenance.reviewedToolSetFingerprint).toBe("g_j4nbks");
    expect(adapter.graftManifest.provenance.exportedToolsSha256).toBe(
      "d77e6cb06373b80d37955b4f5dffa032a527be38525bf8676e3692bbc387eb56",
    );
    expect(createHash("sha256").update(JSON.stringify(adapter.graftTools)).digest("hex")).toBe(
      "d77e6cb06373b80d37955b4f5dffa032a527be38525bf8676e3692bbc387eb56",
    );
  });

  it("emits byte-identical adapters and detached checksums from the same inputs", () => {
    const first = runCli();
    const second = runCli();

    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(readFileSync(first.outputPath)).toEqual(readFileSync(second.outputPath));
    expect(readFileSync(`${first.outputPath}.sha256`)).toEqual(
      readFileSync(`${second.outputPath}.sha256`),
    );
  });

  it("requires a held list dependency to be published with its detail tool", () => {
    const source = `<!doctype html><html><head><title>Ambiguous records</title></head><body>
      <main><div id="machine-records">
        <div class="machine-record" data-machine-id="one"></div>
        <div class="machine-record" data-machine-id="two"></div>
        <div class="machine-record" data-machine-id="three"></div>
      </div></main>
    </body></html>`;
    const run = runCli(
      { version: 1, decisions: [{ name: "get_machine", status: "published" }] },
      undefined,
      source,
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      'Candidate "get_machine" depends on "list_machines", which is not published by this review.',
    );
    expect(existsSync(run.outputPath)).toBe(false);
  });

  it("publishes a dependency-gated pair when both exact decisions are present", async () => {
    const source = `<!doctype html><html><head><title>Ambiguous records</title></head><body>
      <main><div id="machine-records">
        <div class="machine-record" data-machine-id="one"></div>
        <div class="machine-record" data-machine-id="two"></div>
        <div class="machine-record" data-machine-id="three"></div>
      </div></main>
    </body></html>`;
    const run = runCli(
      {
        version: 1,
        decisions: [
          { name: "list_machines", status: "published" },
          { name: "get_machine", status: "published" },
        ],
      },
      undefined,
      source,
    );

    expect(run.status, run.stderr).toBe(0);
    const adapter = await readAdapter(run.outputPath);
    expect(adapter.graftTools.map((tool: { name: string }) => tool.name)).toEqual([
      "get_page_summary",
      "list_machines",
      "get_machine",
    ]);
  });

  it.each([
    {
      label: "an absent compiled name",
      review: { version: 1, decisions: [{ name: "missing_tool", status: "published" }] },
      error: 'No compiled candidate is named "missing_tool".',
    },
    {
      label: "a rejected candidate",
      review: {
        version: 1,
        decisions: [{ name: "list_device_controls", status: "published" }],
      },
      error: 'Candidate "list_device_controls" is rejected and cannot be published.',
    },
    {
      label: "a candidate whose compiled status is not held",
      review: {
        version: 1,
        decisions: [{ name: "get_page_summary", status: "published" }],
      },
      error: 'Candidate "get_page_summary" has status "auto"; the review requires "held".',
    },
    {
      label: "duplicate decisions",
      review: {
        version: 1,
        decisions: [
          { name: "add_to_demo_cart", status: "published" },
          { name: "add_to_demo_cart", status: "published" },
        ],
      },
      error: 'Review file contains a duplicate decision for "add_to_demo_cart".',
    },
  ])("fails closed for $label", ({ review, error }) => {
    const run = runCli(review);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(error);
    expect(existsSync(run.outputPath)).toBe(false);
  });

  it.each([
    {
      label: "invalid JSON",
      raw: "{not-json",
      error: "is not valid JSON",
    },
    {
      label: "a duplicate top-level member",
      raw: '{"version":2,"version":1,"decisions":[{"name":"add_to_demo_cart","status":"published"}]}',
      error: 'duplicate JSON member "version"',
    },
    {
      label: "a duplicate decision name",
      raw: '{"version":1,"decisions":[{"name":"missing_tool","name":"add_to_demo_cart","status":"published"}]}',
      error: 'duplicate JSON member "name"',
    },
    {
      label: "an escaped duplicate decision name",
      raw: '{"version":1,"decisions":[{"n\\u0061me":"missing_tool","name":"add_to_demo_cart","status":"published"}]}',
      error: 'duplicate JSON member "name"',
    },
    {
      label: "a duplicate decision status",
      raw: '{"version":1,"decisions":[{"name":"add_to_demo_cart","status":"held","status":"published"}]}',
      error: 'duplicate JSON member "status"',
    },
    {
      label: "an empty decision list",
      review: { version: 1, decisions: [] },
      error: "contain at least one decision",
    },
    {
      label: "a missing candidate name",
      review: { version: 1, decisions: [{ status: "published" }] },
      error: 'must contain exactly "name" and "status"',
    },
    {
      label: "an unsupported target status",
      review: { version: 1, decisions: [{ name: "add_to_demo_cart", status: "held" }] },
      error: 'must target status "published"',
    },
    {
      label: "a descriptor override",
      review: {
        version: 1,
        decisions: [
          {
            name: "add_to_demo_cart",
            status: "published",
            description: "Replace the generated contract",
          },
        ],
      },
      error: 'must contain exactly "name" and "status"',
    },
  ])("rejects malformed review input: $label", ({ review, raw, error }) => {
    const run = runCli(review, raw);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(error);
    expect(existsSync(run.outputPath)).toBe(false);
  });

  it("annotates held unbound actions with consequentialHint in manifest and reviewed export", async () => {
    const source = `<!doctype html><html><head><title>Records</title></head><body>
      <main><h1>Records</h1><button type="button">Delete invoice</button></main>
    </body></html>`;
    const unreviewed = runCli(undefined, undefined, source);
    expect(unreviewed.status, unreviewed.stderr).toBe(0);
    const unreviewedAdapter = await readAdapter(unreviewed.outputPath);
    const heldAction = unreviewedAdapter.graftManifest.tools.find(
      (tool: { name: string }) => tool.name === "delete_invoice",
    );
    expect(heldAction).toMatchObject({
      status: "held",
      readOnly: false,
      destructive: true,
      annotations: {
        readOnlyHint: false,
        untrustedContentHint: true,
        consequentialHint: true,
      },
    });
    expect(
      unreviewedAdapter.graftTools.map((tool: { name: string }) => tool.name),
    ).not.toContain("delete_invoice");
    const safeRead = unreviewedAdapter.graftTools.find(
      (tool: { name: string }) => tool.name === "get_page_summary",
    );
    expect(safeRead.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
    });

    const reviewed = runCli(
      { version: 1, decisions: [{ name: "delete_invoice", status: "published" }] },
      undefined,
      source,
    );
    expect(reviewed.status, reviewed.stderr).toBe(0);
    const reviewedAdapter = await readAdapter(reviewed.outputPath);
    const publishedAction = reviewedAdapter.graftTools.find(
      (tool: { name: string }) => tool.name === "delete_invoice",
    );
    expect(publishedAction.annotations).toEqual({
      readOnlyHint: false,
      untrustedContentHint: true,
      consequentialHint: true,
    });
  });

  it("generates the owner adapter with consequentialHint on held add_to_demo_cart only", async () => {
    const outputPath = join(createDirectory(), "owner-adapter.mjs");
    const result = spawnSync(
      process.execPath,
      [viteNodePath, ownerCliPath, outputPath],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);

    const adapter = await readAdapter(outputPath);
    const cart = adapter.graftManifest.tools.find(
      (tool: { name: string }) => tool.name === "add_to_demo_cart",
    );
    expect(cart).toMatchObject({
      status: "held",
      readOnly: false,
      destructive: true,
      annotations: {
        readOnlyHint: false,
        untrustedContentHint: true,
        consequentialHint: true,
      },
    });
    expect(adapter.graftTools.map((tool: { name: string }) => tool.name)).not.toContain(
      "add_to_demo_cart",
    );
    for (const tool of adapter.graftTools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        untrustedContentHint: true,
      });
    }
  });

  it("manually registers add_to_demo_cart with consequentialHint from examples/owner-site/owner.js", async () => {
    const dom = new JSDOM(readFileSync(ownerHtmlPath, "utf8"), {
      url: "https://graft-owner-example.vercel.app/",
    });
    dom.window.Element.prototype.scrollIntoView = vi.fn();
    const descriptors = new Map<
      string,
      {
        name: string;
        description: string;
        inputSchema: unknown;
        annotations?: Record<string, unknown>;
        execute: (args: Record<string, unknown>) => Promise<unknown>;
      }
    >();
    const modelContext = {
      registerTool: vi.fn(
        async (descriptor: {
          name: string;
          description: string;
          inputSchema: unknown;
          annotations?: Record<string, unknown>;
          execute: (args: Record<string, unknown>) => Promise<unknown>;
        }) => {
          descriptors.set(descriptor.name, descriptor);
        },
      ),
      unregisterTool: vi.fn(async (name: string) => {
        descriptors.delete(name);
      }),
      getTools: vi.fn(async () => [...descriptors.values()]),
    };
    Object.defineProperty(dom.window.document, "modelContext", {
      configurable: true,
      value: modelContext,
    });

    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: dom.window.document,
    });

    try {
      await readAdapter(ownerScriptPath);
      await vi.waitFor(() => {
        expect(
          dom.window.document.getElementById("owner-tool-status")?.textContent,
        ).toContain("6 WebMCP tools live");
      });

      expect(
        dom.window.document.getElementById("owner-tool-status")?.textContent,
      ).toContain("5 registered from the Graft adapter, plus 1 owner-bound write");
      expect(descriptors.get("add_to_demo_cart")?.annotations).toEqual({
        readOnlyHint: false,
        untrustedContentHint: true,
        consequentialHint: true,
      });
      for (const readName of [
        "get_page_summary",
        "get_page_outline",
        "search_catalog",
        "list_products",
        "get_product",
      ]) {
        expect(descriptors.get(readName)?.annotations).toEqual({
          readOnlyHint: true,
          untrustedContentHint: true,
        });
      }
      for (const descriptor of descriptors.values()) {
        const finding = inspectTool(
          {
            name: descriptor.name,
            description: descriptor.description,
            inputSchema: descriptor.inputSchema,
            annotations: descriptor.annotations ?? null,
          },
          { inputSchema: true, annotations: true },
        );
        expect(finding.issues, descriptor.name).toEqual([]);
        expect(finding.warnings, descriptor.name).toEqual([]);
      }

      await descriptors.get("add_to_demo_cart")?.execute({
        product_id: "palm-relay",
        quantity: 2,
      });
      expect(
        dom.window.document.getElementById("owner-cart-items")?.textContent,
      ).toContain("2 x Palm Relay ($118)");
    } finally {
      if (originalDocument) {
        Object.defineProperty(globalThis, "document", originalDocument);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
      dom.window.close();
    }
  });
});
