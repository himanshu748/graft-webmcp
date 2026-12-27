// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { livePresets } from "./data/sources";
import type { ModelContextToolDescriptor } from "./lib/types";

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
