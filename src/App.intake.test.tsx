// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { livePresets } from "./data/sources";
import type { ExecuteToolOptions } from "./lib";
import type {
  GraftTool,
  ModelContextToolDescriptor,
  ToolExecutionResult,
} from "./lib/types";

const deferredToolRuns = vi.hoisted(
  () =>
    [] as Array<
      (
        tool: GraftTool,
        options?: ExecuteToolOptions,
      ) => Promise<ToolExecutionResult>
    >,
);

vi.mock("./lib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib")>();
  return {
    ...actual,
    executeTool: (
      tool: GraftTool,
      args?: Record<string, unknown>,
      options?: ExecuteToolOptions,
    ) => {
      const next = deferredToolRuns.shift();
      return next ? next(tool, options) : actual.executeTool(tool, args, options);
    },
  };
});

let root: Root;
let container: HTMLDivElement;
let requests: Map<string, (response: Response) => void>;
let registry: Map<string, ModelContextToolDescriptor>;

beforeEach(async () => {
  requests = new Map();
  registry = new Map();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((address: string) => {
    const url = new URL(address, "http://localhost").searchParams.get("url")!;
    return new Promise<Response>((resolve) => requests.set(url, resolve));
  }));
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: {
      registerTool: (tool: ModelContextToolDescriptor) => registry.set(tool.name, tool),
      unregisterTool: (name: string) => registry.delete(name),
    },
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
});

afterEach(async () => {
  deferredToolRuns.length = 0;
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(document, "modelContext");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function choose(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(label),
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function respond(url: string, title: string, ok = true) {
  const resolve = requests.get(url);
  expect(resolve, url).toBeDefined();
  await act(async () => {
    resolve!(new Response(JSON.stringify({
      ok, title, finalUrl: url, message: title,
      html: `<!doctype html><title>${title}</title><main><h1>${title}</h1></main>`,
    }), { status: ok ? 200 : 502 }));
    await vi.advanceTimersByTimeAsync(500);
  });
}

async function snapshot() {
  const status = registry.get("graft_status");
  const candidates = registry.get("graft_list_candidates");
  const sourceTool = registry.get("get_page_summary");
  expect(sourceTool).toBeDefined();
  return {
    status: await status!.execute({}),
    candidates: await candidates!.execute({}),
    sourceTool,
    source: container.querySelector(".address-display")?.textContent,
    preview: container.querySelector("iframe")?.getAttribute("srcdoc"),
  };
}

describe("source selection", () => {
  it("compiles the initial example once when Strict Mode repeats effects", async () => {
    expect(fetch).toHaveBeenCalledTimes(1);
    const initial = livePresets[0]!;
    await respond(initial.url, "Boot article");
    expect((await snapshot()).source).toBe(initial.url);
  });

  it("keeps the latest source and registration when a slower source succeeds", async () => {
    const [, first, second] = livePresets;
    await choose(first!.label);
    await choose(second!.label);
    await respond(second!.url, "Latest article");
    const latest = await snapshot();
    expect(latest.source).toBe(second!.url);
    expect(latest.preview).toContain("Latest article");

    await respond(first!.url, "Stale article");
    expect(await snapshot()).toEqual(latest);
    expect(registry.get("get_page_summary")).toBe(latest.sourceTool);
    expect(container.querySelector<HTMLInputElement>("#intake-url")?.value).toBe(second!.url);
  });

  it("keeps a selected owned fixture when boot resolves later", async () => {
    await choose("Owned fixture");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const fixture = await snapshot();

    await respond(livePresets[0]!.url, "Late boot article");
    expect(await snapshot()).toEqual(fixture);
    expect(registry.get("get_page_summary")).toBe(fixture.sourceTool);
  });

  it("keeps the latest loading state when an earlier intake fails", async () => {
    const [, first, second] = livePresets;
    await choose(first!.label);
    await choose(second!.label);
    await respond(first!.url, "Stale network failure", false);

    expect(container.querySelector("button[aria-busy='true']")).not.toBeNull();
    expect(container.textContent).not.toContain("Stale network failure");
    await respond(second!.url, "Latest article");
    expect((await snapshot()).source).toBe(second!.url);
  });
});

function queueDeferredToolRun() {
  let resolve!: (result: ToolExecutionResult) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<ToolExecutionResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const control = {
    tool: undefined as GraftTool | undefined,
    toolName: undefined as string | undefined,
    signal: undefined as AbortSignal | undefined,
    confirm: undefined as ExecuteToolOptions["confirm"],
    resolve: async (result: ToolExecutionResult) => {
      await act(async () => {
        resolve(result);
        await Promise.resolve();
        await Promise.resolve();
      });
    },
    reject: async (error: unknown) => {
      await act(async () => {
        reject(error);
        await Promise.resolve();
        await Promise.resolve();
      });
    },
  };
  deferredToolRuns.push((tool, options) => {
    control.tool = tool;
    control.toolName = tool.name;
    control.signal = options?.signal;
    control.confirm = options?.confirm;
    return promise;
  });
  return control;
}

function runButton() {
  const button = container.querySelector<HTMLButtonElement>("button.run-button");
  expect(button).not.toBeNull();
  return button!;
}

async function chooseTool(name: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".tool-row")].find(
    (item) => item.textContent?.includes(name),
  );
  expect(button, name).toBeDefined();
  await act(async () => button!.click());
}

async function runSelectedToolFromUi() {
  await act(async () => {
    runButton().click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function timelineRows() {
  return [...container.querySelectorAll(".timeline-row")].map(
    (row) => row.textContent ?? "",
  );
}

describe("tool test lifecycle across source switches", () => {
  it("ignores stale success from source A and keeps owned fixture B and its newer run intact", async () => {
    const sourceA = livePresets[0]!;
    await respond(sourceA.url, "Source A Page");
    expect((await snapshot()).preview).toContain("Source A Page");

    const staleRunA = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(staleRunA.toolName).toBe("get_page_summary");
    expect(staleRunA.signal?.aborted).toBe(false);
    expect(runButton().getAttribute("aria-busy")).toBe("true");
    expect(runButton().disabled).toBe(true);

    await choose("Owned fixture");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(staleRunA.signal?.aborted).toBe(true);

    const fixtureBefore = await snapshot();
    expect(fixtureBefore.source).toBe("/fixtures/catalog.html");
    expect(fixtureBefore.preview).toContain("Signal Cabinet");
    expect(fixtureBefore.preview).not.toContain("Source A Page");
    expect(timelineRows()).toEqual([]);
    expect(runButton().disabled).toBe(false);
    expect(runButton().getAttribute("aria-busy")).toBe("false");

    await chooseTool("list_products");
    const runB = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(runB.toolName).toBe("list_products");
    expect(runButton().getAttribute("aria-busy")).toBe("true");
    expect(runButton().disabled).toBe(true);

    await staleRunA.resolve({
      ok: true,
      message: "Stale Source A summary",
      data: { title: "Source A Page" },
    });

    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(fixtureBefore.preview);
    expect(timelineRows()).toEqual([]);
    expect(container.querySelector(".system-error")).toBeNull();
    expect(runButton().getAttribute("aria-busy")).toBe("true");
    expect(runButton().disabled).toBe(true);
    expect(runButton().textContent).toContain("Running tool");

    await runB.resolve({
      ok: true,
      message: "Current Signal Cabinet products",
      data: { total: 6 },
    });

    expect(runButton().getAttribute("aria-busy")).toBe("false");
    expect(runButton().disabled).toBe(false);
    expect(runButton().textContent).toContain("Run tool");
    expect(container.querySelector(".system-error")).toBeNull();
    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("Signal Cabinet");
    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).not.toContain("Source A Page");
    const rows = timelineRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("list_products");
    expect(rows[0]).toContain("Current Signal Cabinet products");
    expect(container.textContent).not.toContain("Stale Source A summary");
  });

  it("ignores stale failure from source A without clobbering B current results, preview, error, or running state", async () => {
    const sourceA = livePresets[0]!;
    await respond(sourceA.url, "Source A Page");

    const staleRunA = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(runButton().getAttribute("aria-busy")).toBe("true");

    await choose("Owned fixture");
    await act(async () => vi.advanceTimersByTimeAsync(500));

    await chooseTool("list_products");
    // Run the real executor on source B to verify normal execution still works.
    await runSelectedToolFromUi();
    const rowsAfterRealRun = timelineRows();
    expect(rowsAfterRealRun).toHaveLength(1);
    expect(rowsAfterRealRun[0]).toContain("list_products");
    expect(rowsAfterRealRun[0]).toContain("returned");
    expect(container.querySelector(".system-error")).toBeNull();
    const previewAfterRealRun = container.querySelector("iframe")?.getAttribute("srcdoc");
    expect(previewAfterRealRun).toContain("Signal Cabinet");

    const runB2 = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(runButton().getAttribute("aria-busy")).toBe("true");
    expect(runButton().disabled).toBe(true);

    await staleRunA.reject(new Error("Stale Source A failure"));

    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(previewAfterRealRun);
    expect(timelineRows()).toEqual(rowsAfterRealRun);
    expect(container.querySelector(".system-error")).toBeNull();
    expect(container.textContent).not.toContain("Stale Source A failure");
    expect(runButton().getAttribute("aria-busy")).toBe("true");
    expect(runButton().disabled).toBe(true);

    await runB2.resolve({
      ok: true,
      message: "Second fixture result",
    });

    expect(runButton().getAttribute("aria-busy")).toBe("false");
    expect(runButton().disabled).toBe(false);
    expect(container.querySelector(".system-error")).toBeNull();
    const finalRows = timelineRows();
    expect(finalRows).toHaveLength(2);
    expect(finalRows[0]).toContain("Second fixture result");
    expect(finalRows[1]).toBe(rowsAfterRealRun[0]);
  });

  it("ignores stale non-ok tool result from source A after switching to owned fixture B", async () => {
    const sourceA = livePresets[0]!;
    await respond(sourceA.url, "Source A Page");

    const staleRunA = queueDeferredToolRun();
    await runSelectedToolFromUi();

    await choose("Owned fixture");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const previewB = container.querySelector("iframe")?.getAttribute("srcdoc");
    expect(previewB).toContain("Signal Cabinet");

    await staleRunA.resolve({
      ok: false,
      message: "Stale Source A returned error",
    });

    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toBe(previewB);
    expect(timelineRows()).toEqual([]);
    expect(container.querySelector(".system-error")).toBeNull();
    expect(container.textContent).not.toContain("Stale Source A returned error");
    expect(runButton().disabled).toBe(false);
  });

  it("settles pending confirmation and blocks stale confirmation prompts after switching sources", async () => {
    const dialogProto = HTMLDialogElement.prototype;
    const originalShowModal = dialogProto.showModal;
    const originalClose = dialogProto.close;
    dialogProto.showModal = function showModal() {
      this.setAttribute("open", "");
    };
    dialogProto.close = function close() {
      this.removeAttribute("open");
    };

    try {
      const sourceA = livePresets[0]!;
      await respond(sourceA.url, "Source A Page");

      const staleRunA = queueDeferredToolRun();
      await runSelectedToolFromUi();

      let firstConfirm!: boolean | Promise<boolean>;
      await act(async () => {
        firstConfirm = staleRunA.confirm!({
          tool: staleRunA.tool!,
          args: { item: "a" },
          target: null,
        });
      });

      const dialog = container.querySelector<HTMLDialogElement>("dialog.confirm-dialog")!;
      expect(dialog.open).toBe(true);
      expect(dialog.textContent).toContain("get_page_summary");

      await choose("Owned fixture");
      await act(async () => vi.advanceTimersByTimeAsync(500));

      await expect(Promise.resolve(firstConfirm)).resolves.toBe(false);
      expect(dialog.open).toBe(false);

      let lateConfirm!: boolean | Promise<boolean>;
      await act(async () => {
        lateConfirm = staleRunA.confirm!({
          tool: staleRunA.tool!,
          args: { item: "late" },
          target: null,
        });
      });
      await expect(Promise.resolve(lateConfirm)).resolves.toBe(false);
      expect(dialog.open).toBe(false);

      await staleRunA.resolve({
        ok: false,
        message: "Cancelled: the user did not confirm.",
      });
      expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("Signal Cabinet");
      expect(timelineRows()).toEqual([]);
      expect(container.querySelector(".system-error")).toBeNull();
      expect(runButton().disabled).toBe(false);
    } finally {
      dialogProto.showModal = originalShowModal;
      dialogProto.close = originalClose;
    }
  });

  it("blocks running a tool during compile and live-to-live switch without leaving the next source stuck", async () => {
    const [sourceA, sourceB] = livePresets;
    await respond(sourceA!.url, "Source A Page");

    const staleRunA = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(staleRunA.signal?.aborted).toBe(false);

    // Live-to-live switch aborts the active run and disables Run while loading.
    await choose(sourceB!.label);
    expect(staleRunA.signal?.aborted).toBe(true);
    expect(runButton().disabled).toBe(true);

    const blockedDuringLoad = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(blockedDuringLoad.toolName).toBeUndefined();

    // Finish live source B compile and confirm stale A does not disturb B.
    await respond(sourceB!.url, "Source B Page");
    expect((await snapshot()).source).toBe(sourceB!.url);
    expect(runButton().disabled).toBe(false);

    await staleRunA.resolve({ ok: true, message: "Stale live A result" });
    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("Source B Page");
    expect(timelineRows()).toEqual([]);

    // Switch to Owned fixture and attempt a run both before commit and mid-compile during WAIT(100).
    const fixtureButton = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Owned fixture"),
    )!;
    await act(async () => {
      fixtureButton.click();
      runButton().click();
      await Promise.resolve();
    });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(runButton().disabled).toBe(true);

    await runSelectedToolFromUi();
    expect(blockedDuringLoad.toolName).toBeUndefined();
    deferredToolRuns.length = 0;

    // Complete Owned fixture compile and verify the new source is usable and unblocked.
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect((await snapshot()).source).toBe("/fixtures/catalog.html");
    expect(runButton().disabled).toBe(false);
    expect(runButton().getAttribute("aria-busy")).toBe("false");

    await chooseTool("list_products");
    await runSelectedToolFromUi();
    expect(timelineRows()).toHaveLength(1);
    expect(timelineRows()[0]).toContain("list_products");
    expect(runButton().disabled).toBe(false);
  });

  it("aborts and ignores a pending tool test on unmount", async () => {
    const sourceA = livePresets[0]!;
    await respond(sourceA.url, "Source A Page");

    const pending = queueDeferredToolRun();
    await runSelectedToolFromUi();
    expect(pending.signal?.aborted).toBe(false);

    await act(async () => root.unmount());
    expect(pending.signal?.aborted).toBe(true);

    await expect(
      pending.resolve({ ok: true, message: "After unmount" }),
    ).resolves.toBeUndefined();
  });
});
