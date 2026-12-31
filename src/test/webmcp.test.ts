import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

import type {
  GraftLifecycleEvent,
  GraftTool,
  ModelContextToolDescriptor,
  ToolContentResult,
} from "../lib/types";
import { getModelContext, WebMCPRegistry } from "../lib/webmcp";
import {
  createLocalModelContext,
  installLocalModelContext,
  LocalModelContext,
} from "./webmcp";

function makeDescriptor(
  name: string,
  overrides: Partial<ModelContextToolDescriptor> = {},
): ModelContextToolDescriptor {
  return {
    name,
    description: `Execute ${name} in tests.`,
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      untrustedContentHint: true,
    },
    execute: async (args): Promise<ToolContentResult> => ({
      content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
      structuredContent: { ok: true },
    }),
    ...overrides,
  };
}

describe("LocalModelContext", () => {
  it("lists registered tools in order and returns a fresh snapshot array", async () => {
    const context = createLocalModelContext();
    expect(context).toBeInstanceOf(LocalModelContext);
    expect(context.disposed).toBe(false);
    expect(await context.getTools()).toEqual([]);

    await context.registerTool(makeDescriptor("list_books"));
    await context.registerTool(makeDescriptor("get_book"));

    const listed = await context.getTools();
    expect(listed.map((tool) => tool.name)).toEqual(["list_books", "get_book"]);
    expect(listed[0]?.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
    });
    expect(context.descriptors.size).toBe(2);

    // Mutating the returned array must not affect internal registrations.
    listed.pop();
    expect((await context.getTools()).map((tool) => tool.name)).toEqual([
      "list_books",
      "get_book",
    ]);
  });

  it("executes tools by name or descriptor with object, omitted, or JSON string arguments", async () => {
    const context = createLocalModelContext();
    const seen: Array<{ args: Record<string, unknown>; hasSignal: boolean }> = [];
    await context.registerTool(
      makeDescriptor("list_books", {
        execute: async (args, execContext) => {
          seen.push({ args, hasSignal: execContext?.signal instanceof AbortSignal });
          return {
            content: [{ type: "text", text: `limit=${String(args.limit ?? "default")}` }],
            structuredContent: { count: typeof args.limit === "number" ? args.limit : 0 },
          };
        },
      }),
    );

    const byNameObject = await context.executeTool("list_books", { limit: 2 });
    expect(byNameObject).toEqual({
      content: [{ type: "text", text: "limit=2" }],
      structuredContent: { count: 2 },
    });

    const byNameOmitted = await context.executeTool("list_books");
    expect(byNameOmitted.content[0]?.text).toBe("limit=default");

    const byNameJson = await context.executeTool("list_books", JSON.stringify({ limit: 4 }));
    expect(byNameJson.content[0]?.text).toBe("limit=4");

    const [listedTool] = await context.getTools();
    expect(listedTool).toBeDefined();
    const byDescriptor = await context.executeTool(listedTool!, { limit: 5 });
    expect(byDescriptor.content[0]?.text).toBe("limit=5");

    expect(seen).toEqual([
      { args: { limit: 2 }, hasSignal: true },
      { args: {}, hasSignal: true },
      { args: { limit: 4 }, hasSignal: true },
      { args: { limit: 5 }, hasSignal: true },
    ]);
  });

  it("rejects unknown, unregistered, or malformed execution calls", async () => {
    const context = createLocalModelContext();
    await expect(context.executeTool("missing_tool")).rejects.toMatchObject({
      name: "NotFoundError",
    });

    await context.registerTool(makeDescriptor("list_books"));
    const [staleDescriptor] = await context.getTools();
    expect(staleDescriptor).toBeDefined();

    await expect(context.executeTool("list_books", "{bad-json")).rejects.toThrow(TypeError);
    await expect(context.executeTool("list_books", "[1,2]")).rejects.toThrow(TypeError);
    await expect(context.executeTool("list_books", "null")).rejects.toThrow(TypeError);

    await context.unregisterTool("list_books");
    await expect(context.executeTool("list_books")).rejects.toMatchObject({
      name: "NotFoundError",
    });
    await expect(context.executeTool(staleDescriptor!)).rejects.toMatchObject({
      name: "NotFoundError",
    });

    await context.registerTool(
      makeDescriptor("failing_tool", {
        execute: async () => {
          throw new Error("boom");
        },
      }),
    );
    await expect(context.executeTool("failing_tool")).rejects.toThrow("boom");
  });

  it("rejects duplicate names without clobbering the active tool and allows re-registration after removal", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => {
      changes.push([...context.descriptors.keys()]);
    });

    const firstExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "first" }],
    }));
    const duplicateExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "duplicate" }],
    }));

    const firstController = new AbortController();
    await context.registerTool(
      makeDescriptor("list_books", { execute: firstExecute }),
      { signal: firstController.signal },
    );

    const rejectedController = new AbortController();
    await expect(
      context.registerTool(
        makeDescriptor("list_books", { execute: duplicateExecute }),
        { signal: rejectedController.signal },
      ),
    ).rejects.toMatchObject({ name: "InvalidStateError" });

    // Rejected registration must not overwrite, emit toolchange, or bind its signal.
    expect(changes).toEqual([["list_books"]]);
    rejectedController.abort();
    expect((await context.getTools()).map((tool) => tool.name)).toEqual(["list_books"]);
    expect((await context.executeTool("list_books")).content[0]?.text).toBe("first");
    expect(duplicateExecute).not.toHaveBeenCalled();

    // Once unregistered via abort, the name can be registered again cleanly.
    firstController.abort();
    expect(changes).toEqual([["list_books"], []]);

    await context.registerTool(makeDescriptor("list_books", { execute: duplicateExecute }));
    expect((await context.executeTool("list_books")).content[0]?.text).toBe("duplicate");
    expect(changes).toEqual([["list_books"], [], ["list_books"]]);
  });

  it("validates descriptor name and execute callback before registering", async () => {
    const context = createLocalModelContext();
    const onChange = vi.fn();
    context.addEventListener("toolchange", onChange);

    await expect(context.registerTool(makeDescriptor("   "))).rejects.toThrow(TypeError);
    await expect(
      context.registerTool({
        ...makeDescriptor("list_books"),
        execute: undefined as unknown as ModelContextToolDescriptor["execute"],
      }),
    ).rejects.toThrow(TypeError);

    expect(await context.getTools()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("handles pre-aborted registration signals, abort removal, and stale signal isolation", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => {
      changes.push([...context.descriptors.keys()]);
    });

    const preAborted = new AbortController();
    preAborted.abort("already cancelled");
    await expect(
      context.registerTool(makeDescriptor("list_books"), { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await context.getTools()).toEqual([]);
    expect(changes).toEqual([]);

    const firstController = new AbortController();
    await context.registerTool(makeDescriptor("list_books"), { signal: firstController.signal });
    expect(context.registrationSignals).toEqual([firstController.signal]);

    await context.unregisterTool("list_books");
    // Repeated unregister is a silent no-op.
    await context.unregisterTool("list_books");

    const secondController = new AbortController();
    await context.registerTool(makeDescriptor("list_books"), { signal: secondController.signal });

    // Aborting the old signal after replacement must not remove the new registration.
    firstController.abort();
    expect((await context.getTools()).map((tool) => tool.name)).toEqual(["list_books"]);
    expect(changes).toEqual([["list_books"], [], ["list_books"]]);

    // Aborting the active signal removes the tool and fires toolchange once.
    secondController.abort();
    expect(await context.getTools()).toEqual([]);
    expect(changes).toEqual([["list_books"], [], ["list_books"], []]);
  });

  it("forwards execution AbortSignal and aborts in-flight executions on call or registration abort", async () => {
    const context = createLocalModelContext();
    const executeSpy = vi.fn(async (_args: Record<string, unknown>) => ({
      content: [{ type: "text" as const, text: "done" }],
    }));
    await context.registerTool(makeDescriptor("list_books", { execute: executeSpy }));

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      context.executeTool("list_books", {}, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(executeSpy).not.toHaveBeenCalled();

    let observedCallSignal: AbortSignal | undefined;
    await context.registerTool(
      makeDescriptor("slow_call", {
        execute: async (_args, execContext) => {
          observedCallSignal = execContext?.signal;
          return new Promise<ToolContentResult>(() => undefined);
        },
      }),
    );

    const callController = new AbortController();
    const inFlightCall = context.executeTool("slow_call", {}, { signal: callController.signal });
    expect(observedCallSignal?.aborted).toBe(false);
    callController.abort();
    expect(observedCallSignal?.aborted).toBe(true);
    await expect(inFlightCall).rejects.toMatchObject({ name: "AbortError" });

    let observedRegistrationSignal: AbortSignal | undefined;
    const regController = new AbortController();
    await context.registerTool(
      makeDescriptor("slow_registered", {
        execute: async (_args, execContext) => {
          observedRegistrationSignal = execContext?.signal;
          return new Promise<ToolContentResult>(() => undefined);
        },
      }),
      { signal: regController.signal },
    );

    const inFlightRegistered = context.executeTool("slow_registered", {});
    expect(observedRegistrationSignal?.aborted).toBe(false);
    regController.abort();
    expect(observedRegistrationSignal?.aborted).toBe(true);
    await expect(inFlightRegistered).rejects.toMatchObject({ name: "AbortError" });
    expect(await context.getTools()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "slow_registered" })]),
    );
  });

  it("clears tools, aborts in-flight calls, and rejects reuse after dispose", async () => {
    const context = createLocalModelContext();
    const changes: string[][] = [];
    context.addEventListener("toolchange", () => {
      changes.push([...context.descriptors.keys()]);
    });

    let observedSignal: AbortSignal | undefined;
    const regController = new AbortController();
    await context.registerTool(
      makeDescriptor("slow_books", {
        execute: async (_args, execContext) => {
          observedSignal = execContext?.signal;
          return new Promise<ToolContentResult>(() => undefined);
        },
      }),
      { signal: regController.signal },
    );

    const pending = context.executeTool("slow_books");
    context.dispose();

    expect(context.disposed).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(await context.getTools()).toEqual([]);
    expect(changes).toEqual([["slow_books"], []]);

    // Repeated dispose, stale abort, and unregister after dispose are silent no-ops.
    context.dispose();
    regController.abort();
    await context.unregisterTool("slow_books");
    expect(changes).toEqual([["slow_books"], []]);

    await expect(context.registerTool(makeDescriptor("list_books"))).rejects.toMatchObject({
      name: "InvalidStateError",
    });
    await expect(context.executeTool("slow_books")).rejects.toMatchObject({
      name: "InvalidStateError",
    });

    const emptyContext = createLocalModelContext();
    const onEmptyChange = vi.fn();
    emptyContext.addEventListener("toolchange", onEmptyChange);
    emptyContext.dispose();
    expect(emptyContext.disposed).toBe(true);
    expect(onEmptyChange).not.toHaveBeenCalled();
  });

  it("dispatches toolchange events that WebMCPRegistry surfaces as tools_changed", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><head><title>Books</title></head><body><main><h1>Books</h1></main></body></html>`,
      { url: "https://graft.test/books" },
    );
    const context = createLocalModelContext();
    const events: GraftLifecycleEvent[] = [];
    const summaryTool: GraftTool = {
      id: "summary",
      name: "get_page_summary",
      description: "Return a concise summary of the page.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      recipe: "R9",
      selector: "main",
      fallbackSelectors: [],
      action: "summarize",
      readOnly: true,
      destructive: false,
      confidence: 100,
      confidenceReasons: ["+20: summary"],
      status: "auto",
      origin: "derived",
      binding: { kind: "summary" },
    };

    const registry = new WebMCPRegistry({
      modelContext: context,
      root: dom.window.document,
      onEvent: (event) => events.push(event),
    });

    await registry.register([summaryTool]);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tools_changed",
          names: ["get_page_summary"],
        }),
      ]),
    );

    const executed = await context.executeTool("get_page_summary", {});
    expect(executed.content[0]?.text).toContain("Books");

    await registry.dispose();
    expect(await context.getTools()).toEqual([]);
  });
});

describe("installLocalModelContext", () => {
  it("installs opt-in on document, integrates with getModelContext, and cleans up completely", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "https://graft.test/dev",
    });
    const doc = dom.window.document;

    expect("modelContext" in doc).toBe(false);
    expect(getModelContext(doc)).toBeNull();

    const installation = installLocalModelContext({ document: doc });
    expect(installation.installed).toBe(true);
    expect(installation.surface).toBe("document");
    expect(getModelContext(doc)).toBe(installation.modelContext);

    if (!installation.installed) throw new Error("Expected local polyfill to install.");

    await installation.modelContext.registerTool(makeDescriptor("list_books"));
    expect((await installation.modelContext.getTools()).map((tool) => tool.name)).toEqual([
      "list_books",
    ]);

    installation.cleanup();
    expect(installation.modelContext.disposed).toBe(true);
    expect(await installation.modelContext.getTools()).toEqual([]);
    expect("modelContext" in doc).toBe(false);
    expect(getModelContext(doc)).toBeNull();

    // Idempotent second cleanup must not throw.
    installation.cleanup();
  });

  it("supports opt-in installation on navigator and restores prior own property descriptors", async () => {
    const host: { modelContext?: LocalModelContext } = { modelContext: undefined };
    const installation = installLocalModelContext({ target: "navigator", navigator: host });

    expect(installation.installed).toBe(true);
    expect(installation.surface).toBe("navigator");
    expect(host.modelContext).toBe(installation.modelContext);

    installation.cleanup();
    expect(Object.prototype.hasOwnProperty.call(host, "modelContext")).toBe(true);
    expect(host.modelContext).toBeUndefined();
  });

  it("never clobbers an existing native document.modelContext", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "https://graft.test/native-doc",
    });
    const doc = dom.window.document;
    const nativeContext = createLocalModelContext();
    await nativeContext.registerTool(makeDescriptor("native_tool"));
    Object.defineProperty(doc, "modelContext", {
      configurable: true,
      value: nativeContext,
    });

    const installation = installLocalModelContext({ document: doc });
    expect(installation.installed).toBe(false);
    expect(installation.surface).toBe("document");
    expect(installation.modelContext).toBe(nativeContext);
    expect(getModelContext(doc)).toBe(nativeContext);

    // Cleanup of a non-installed handle must leave the native context intact.
    installation.cleanup();
    expect(getModelContext(doc)).toBe(nativeContext);
    expect(nativeContext.disposed).toBe(false);
    expect((await nativeContext.getTools()).map((tool) => tool.name)).toEqual(["native_tool"]);
  });

  it("never shadows an existing native navigator.modelContext when targeting document", async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "https://graft.test/native-nav",
    });
    const doc = dom.window.document;
    const nav = dom.window.navigator;
    const nativeNavigatorContext = createLocalModelContext();
    await nativeNavigatorContext.registerTool(makeDescriptor("chrome149_tool"));
    Object.defineProperty(nav, "modelContext", {
      configurable: true,
      value: nativeNavigatorContext,
    });

    const installation = installLocalModelContext({ document: doc });
    expect(installation.installed).toBe(false);
    expect(installation.surface).toBe("navigator");
    expect(installation.modelContext).toBe(nativeNavigatorContext);
    expect("modelContext" in doc).toBe(false);
    expect(getModelContext(doc)).toBe(nativeNavigatorContext);

    installation.cleanup();
    expect(getModelContext(doc)).toBe(nativeNavigatorContext);
    expect(nativeNavigatorContext.disposed).toBe(false);
    expect((await nativeNavigatorContext.getTools()).map((tool) => tool.name)).toEqual([
      "chrome149_tool",
    ]);
  });

  it("preserves an already installed local context on duplicate install and avoids clobbering replacements on cleanup", () => {
    const doc: { modelContext?: LocalModelContext } = {};
    const first = installLocalModelContext({ document: doc });
    expect(first.installed).toBe(true);
    if (!first.installed) throw new Error("Expected first local polyfill install to succeed.");

    const second = installLocalModelContext({ document: doc });
    expect(second.installed).toBe(false);
    expect(second.modelContext).toBe(first.modelContext);

    second.cleanup();
    expect(doc.modelContext).toBe(first.modelContext);

    // If something else replaced document.modelContext before cleanup, do not delete it.
    const replacement = createLocalModelContext();
    doc.modelContext = replacement;
    first.cleanup();
    expect(first.modelContext.disposed).toBe(true);
    expect(doc.modelContext).toBe(replacement);
    expect(replacement.disposed).toBe(false);
  });

  it("installs onto global document when called with default options and cleans up", () => {
    const fakeDoc: { modelContext?: LocalModelContext } = {};
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("navigator", {});

    try {
      const installation = installLocalModelContext();
      expect(installation.installed).toBe(true);
      expect(installation.surface).toBe("document");
      expect(fakeDoc.modelContext).toBe(installation.modelContext);

      installation.cleanup();
      expect("modelContext" in fakeDoc).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects missing target host or pre-disposed LocalModelContext", () => {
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
