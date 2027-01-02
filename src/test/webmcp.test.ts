import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import { deriveTools } from "../lib/derive";
import type {
  GraftLifecycleEvent,
  ModelContextToolDescriptor,
  ToolContentResult,
} from "../lib/types";
import { getModelContext, WebMCPRegistry } from "../lib/webmcp";
import { createLocalModelContext, installLocalModelContext, LocalModelContext } from "./webmcp";

function makeDescriptor(
  name: string,
  overrides: Partial<ModelContextToolDescriptor> = {},
): ModelContextToolDescriptor {
  return {
    name,
    description: `Execute ${name}.`,
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 25 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, untrustedContentHint: true },
    execute: async (args): Promise<ToolContentResult> => ({
      content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
      structuredContent: { ok: true },
    }),
    ...overrides,
  };
}

describe("LocalModelContext", () => {
  it("keeps registration keys immutable and returns detached metadata so mutations cannot break abort", async () => {
    const context = createLocalModelContext();
    expect(context).toBeInstanceOf(LocalModelContext);
    expect(await context.getTools()).toEqual([]);

    const controller = new AbortController();
    const input = makeDescriptor("list_books");
    await context.registerTool(input, { signal: controller.signal });

    // Mutate the original input, getTools() row, descriptors view, and signals copy.
    input.name = "mutated_input";
    const [row] = await context.getTools();
    expect(row).toBeDefined();
    row!.name = "local_copy";
    row!.annotations!.readOnlyHint = false;
    row!.inputSchema.properties = {};

    const view = context.descriptors as Map<string, ModelContextToolDescriptor>;
    view.get("list_books")!.name = "mutated_view";
    view.delete("list_books");
    (context.registrationSignals as AbortSignal[]).length = 0;

    // Internal state stays intact before abort.
    const [intact] = await context.getTools();
    expect(intact).toMatchObject({
      name: "list_books",
      annotations: { readOnlyHint: true, untrustedContentHint: true },
    });
    expect(intact?.inputSchema.properties).toHaveProperty("limit");
    expect(context.registrationSignals).toEqual([controller.signal]);

    // Abort cancels the original immutable key; it is unavailable and can be registered again.
    controller.abort();
    expect(await context.getTools()).toEqual([]);
    expect(context.descriptors.size).toBe(0);
    await expect(context.executeTool("list_books")).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(context.executeTool("local_copy")).rejects.toMatchObject({ name: "NotFoundError" });

    await context.registerTool(makeDescriptor("list_books"));
    expect((await context.getTools()).map((tool) => tool.name)).toEqual(["list_books"]);
  });

  it("executes tools by name or descriptor with object, omitted, or JSON args and rejects invalid calls", async () => {
    const context = createLocalModelContext();
    const seen: Array<{ args: Record<string, unknown>; hasSignal: boolean }> = [];
    await context.registerTool(
      makeDescriptor("list_books", {
        execute: async (args, execContext) => {
          seen.push({ args, hasSignal: execContext?.signal instanceof AbortSignal });
          return { content: [{ type: "text", text: `limit=${String(args.limit ?? "default")}` }] };
        },
      }),
    );

    const [listed] = await context.getTools();
    expect((await context.executeTool("list_books", { limit: 2 })).content[0]?.text).toBe("limit=2");
    expect((await context.executeTool("list_books")).content[0]?.text).toBe("limit=default");
    expect((await context.executeTool("list_books", JSON.stringify({ limit: 4 }))).content[0]?.text).toBe("limit=4");
    expect((await context.executeTool(listed!, { limit: 5 })).content[0]?.text).toBe("limit=5");
    expect(seen).toEqual([
      { args: { limit: 2 }, hasSignal: true },
      { args: {}, hasSignal: true },
      { args: { limit: 4 }, hasSignal: true },
      { args: { limit: 5 }, hasSignal: true },
    ]);

    await expect(context.executeTool("missing")).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(context.executeTool("list_books", "{bad")).rejects.toThrow(SyntaxError);
    await expect(context.executeTool("list_books", "[1,2]")).rejects.toThrow(TypeError);

    await context.unregisterTool("list_books");
    await expect(context.executeTool(listed!)).rejects.toMatchObject({ name: "NotFoundError" });

    await context.registerTool(
      makeDescriptor("boom_tool", {
        execute: async () => {
          throw new Error("boom");
        },
      }),
    );
    await expect(context.executeTool("boom_tool")).rejects.toThrow("boom");
  });

  it("rejects duplicate names and invalid descriptors without clobbering or emitting events", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => changes.push([...context.descriptors.keys()]));

    await expect(context.registerTool(makeDescriptor("   "))).rejects.toThrow(TypeError);
    await expect(
      context.registerTool({
        ...makeDescriptor("list_books"),
        execute: undefined as unknown as ModelContextToolDescriptor["execute"],
      }),
    ).rejects.toThrow(TypeError);
    expect(changes).toEqual([]);

    const first = new AbortController();
    await context.registerTool(
      makeDescriptor("list_books", {
        execute: async () => ({ content: [{ type: "text", text: "first" }] }),
      }),
      { signal: first.signal },
    );

    const dupSignal = new AbortController();
    await expect(
      context.registerTool(
        makeDescriptor("list_books", {
          execute: async () => ({ content: [{ type: "text", text: "duplicate" }] }),
        }),
        { signal: dupSignal.signal },
      ),
    ).rejects.toMatchObject({ name: "InvalidStateError" });

    dupSignal.abort();
    expect(changes).toEqual([["list_books"]]);
    expect((await context.executeTool("list_books")).content[0]?.text).toBe("first");

    first.abort();
    await context.registerTool(
      makeDescriptor("list_books", {
        execute: async () => ({ content: [{ type: "text", text: "replacement" }] }),
      }),
    );
    expect((await context.executeTool("list_books")).content[0]?.text).toBe("replacement");
    expect(changes).toEqual([["list_books"], [], ["list_books"]]);
  });

  it("handles pre-aborted signals, stale signal isolation, and execution AbortSignal", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => changes.push([...context.descriptors.keys()]));

    const preAborted = new AbortController();
    preAborted.abort("cancelled");
    await expect(
      context.registerTool(makeDescriptor("list_books"), { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(changes).toEqual([]);

    const first = new AbortController();
    await context.registerTool(makeDescriptor("list_books"), { signal: first.signal });
    await context.unregisterTool("list_books");
    await context.unregisterTool("list_books");
    const second = new AbortController();
    await context.registerTool(makeDescriptor("list_books"), { signal: second.signal });
    first.abort();
    expect((await context.getTools()).map((tool) => tool.name)).toEqual(["list_books"]);
    expect(changes).toEqual([["list_books"], [], ["list_books"]]);

    const skipped = vi.fn(async () => ({ content: [{ type: "text" as const, text: "never" }] }));
    await context.registerTool(makeDescriptor("skip_me", { execute: skipped }));
    await expect(
      context.executeTool("skip_me", {}, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(skipped).not.toHaveBeenCalled();

    let callSignal: AbortSignal | undefined;
    const regController = new AbortController();
    await context.registerTool(
      makeDescriptor("slow_tool", {
        execute: async (_args, execContext) => {
          callSignal = execContext?.signal;
          return new Promise<ToolContentResult>(() => undefined);
        },
      }),
      { signal: regController.signal },
    );

    const execController = new AbortController();
    const byCall = context.executeTool("slow_tool", {}, { signal: execController.signal });
    execController.abort();
    expect(callSignal?.aborted).toBe(true);
    await expect(byCall).rejects.toMatchObject({ name: "AbortError" });

    const byReg = context.executeTool("slow_tool");
    expect(callSignal?.aborted).toBe(false);
    regController.abort();
    expect(callSignal?.aborted).toBe(true);
    await expect(byReg).rejects.toMatchObject({ name: "AbortError" });
  });

  it("disposes cleanly, aborts in-flight calls, and integrates with WebMCPRegistry", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => changes.push([...context.descriptors.keys()]));

    let observed: AbortSignal | undefined;
    const reg = new AbortController();
    await context.registerTool(
      makeDescriptor("slow_books", {
        execute: async (_args, execContext) => {
          observed = execContext?.signal;
          return new Promise<ToolContentResult>(() => undefined);
        },
      }),
      { signal: reg.signal },
    );

    const pending = context.executeTool("slow_books");
    context.dispose();
    expect(context.disposed).toBe(true);
    expect(observed?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(changes).toEqual([["slow_books"], []]);

    context.dispose();
    reg.abort();
    await context.unregisterTool("slow_books");
    expect(changes).toEqual([["slow_books"], []]);
    await expect(context.registerTool(makeDescriptor("x"))).rejects.toMatchObject({
      name: "InvalidStateError",
    });
    await expect(context.executeTool("slow_books")).rejects.toMatchObject({
      name: "InvalidStateError",
    });

    const empty = createLocalModelContext();
    const emptyChange = vi.fn();
    empty.addEventListener("toolchange", emptyChange);
    empty.dispose();
    expect(emptyChange).not.toHaveBeenCalled();

    const dom = new JSDOM("<!doctype html><title>Books</title><main><h1>Books</h1></main>", {
      url: "https://graft.test/books",
    });
    const live = createLocalModelContext();
    const events: GraftLifecycleEvent[] = [];
    const registry = new WebMCPRegistry({
      modelContext: live,
      root: dom.window.document,
      onEvent: (event) => events.push(event),
    });
    await registry.register(deriveTools(dom.window.document));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tools_changed",
          names: expect.arrayContaining(["get_page_summary"]),
        }),
      ]),
    );
    expect((await live.executeTool("get_page_summary")).content[0]?.text).toContain("Books");
    await registry.dispose();
    expect(await live.getTools()).toEqual([]);
  });

  it("dispatches toolchange and disposes cleanly when global Event is stubbed from JSDOM", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("Event", dom.window.Event);
    try {
      const context = createLocalModelContext();
      const seenTypes: string[] = [];
      context.addEventListener("toolchange", (event) => seenTypes.push(event.type));

      const controller = new AbortController();
      await context.registerTool(makeDescriptor("list_books"), { signal: controller.signal });
      controller.abort();
      await context.registerTool(makeDescriptor("list_books"));
      context.dispose();

      expect(seenTypes).toEqual(["toolchange", "toolchange", "toolchange", "toolchange"]);
      expect(context.disposed).toBe(true);
      expect(await context.getTools()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("installLocalModelContext", () => {
  it("installs opt-in on document or navigator and restores host state on cleanup", async () => {
    const dom = new JSDOM("<!doctype html><body></body>", { url: "https://graft.test/dev" });
    const doc = dom.window.document;
    expect(getModelContext(doc)).toBeNull();

    const docInstall = installLocalModelContext({ document: doc });
    expect(docInstall.installed).toBe(true);
    expect(docInstall.surface).toBe("document");
    expect(getModelContext(doc)).toBe(docInstall.modelContext);
    if (!docInstall.installed) throw new Error("Expected document polyfill install.");

    await docInstall.modelContext.registerTool(makeDescriptor("list_books"));
    docInstall.cleanup();
    docInstall.cleanup();
    expect(docInstall.modelContext.disposed).toBe(true);
    expect("modelContext" in doc).toBe(false);

    const navHost: { modelContext?: LocalModelContext } = { modelContext: undefined };
    const navInstall = installLocalModelContext({ target: "navigator", navigator: navHost });
    expect(navInstall.installed).toBe(true);
    expect(navInstall.surface).toBe("navigator");
    navInstall.cleanup();
    expect(Object.prototype.hasOwnProperty.call(navHost, "modelContext")).toBe(true);
    expect(navHost.modelContext).toBeUndefined();

    const globalDoc: { modelContext?: LocalModelContext } = {};
    vi.stubGlobal("document", globalDoc);
    vi.stubGlobal("navigator", {});
    try {
      const globalInstall = installLocalModelContext();
      expect(globalInstall.installed).toBe(true);
      expect(globalDoc.modelContext).toBe(globalInstall.modelContext);
      globalInstall.cleanup();
      expect("modelContext" in globalDoc).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never clobbers native document or Chrome 149 navigator modelContext", async () => {
    const docDom = new JSDOM("<!doctype html><body></body>", { url: "https://graft.test/native" });
    const nativeDoc = createLocalModelContext();
    await nativeDoc.registerTool(makeDescriptor("native_doc_tool"));
    Object.defineProperty(docDom.window.document, "modelContext", {
      configurable: true,
      value: nativeDoc,
    });

    const skippedDoc = installLocalModelContext({ document: docDom.window.document });
    expect(skippedDoc.installed).toBe(false);
    expect(skippedDoc.surface).toBe("document");
    expect(skippedDoc.modelContext).toBe(nativeDoc);
    skippedDoc.cleanup();
    expect(nativeDoc.disposed).toBe(false);
    expect(getModelContext(docDom.window.document)).toBe(nativeDoc);

    const navDom = new JSDOM("<!doctype html><body></body>", { url: "https://graft.test/c149" });
    const nativeNav = createLocalModelContext();
    await nativeNav.registerTool(makeDescriptor("chrome149_tool"));
    Object.defineProperty(navDom.window.navigator, "modelContext", {
      configurable: true,
      value: nativeNav,
    });

    const skippedNav = installLocalModelContext({ document: navDom.window.document });
    expect(skippedNav.installed).toBe(false);
    expect(skippedNav.surface).toBe("navigator");
    expect(skippedNav.modelContext).toBe(nativeNav);
    expect("modelContext" in navDom.window.document).toBe(false);
    skippedNav.cleanup();
    expect(nativeNav.disposed).toBe(false);
    expect(getModelContext(navDom.window.document)).toBe(nativeNav);
  });

  it("guards duplicate installs, external replacements, missing hosts, and disposed contexts", () => {
    const doc: { modelContext?: LocalModelContext } = {};
    const first = installLocalModelContext({ document: doc });
    expect(first.installed).toBe(true);
    if (!first.installed) throw new Error("Expected first install to succeed.");

    const second = installLocalModelContext({ document: doc });
    expect(second.installed).toBe(false);
    expect(second.modelContext).toBe(first.modelContext);
    second.cleanup();
    expect(doc.modelContext).toBe(first.modelContext);

    const replacement = createLocalModelContext();
    doc.modelContext = replacement;
    first.cleanup();
    expect(first.modelContext.disposed).toBe(true);
    expect(doc.modelContext).toBe(replacement);
    expect(replacement.disposed).toBe(false);

    expect(() => installLocalModelContext({ target: "document", navigator: {} })).toThrow(
      /document is not available/i,
    );
    const disposed = createLocalModelContext();
    disposed.dispose();
    expect(() => installLocalModelContext({ document: {}, modelContext: disposed })).toThrow(
      /disposed/i,
    );
  });
});
