// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Exercise the bundled catalog through the normal offline fallback.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline")));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
  await act(async () => vi.advanceTimersByTimeAsync(500));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.removeItem("graft:review:catalog");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function button(label: string) {
  return [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(label),
  )!;
}

async function press(label: string) {
  const target = button(label);
  target.focus();
  await act(async () => target.click());
}

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("tool editor keyboard focus", () => {
  it("focuses the name, then returns to Edit on cancellation or save", async () => {
    await press("Edit");
    const name = container.querySelector<HTMLInputElement>("#tool-name-edit")!;
    expect(document.activeElement).toBe(name);
    await typeInto(name, "filter_catalog");
    await press("Cancel");
    expect(document.activeElement).toBe(button("Edit"));
    expect(container.querySelector(".tool-name-line h3")?.textContent).toBe("search_catalog");

    await press("Edit");
    await typeInto(container.querySelector("#tool-name-edit")!, "filter_catalog");
    await press("Save and register");
    expect(document.activeElement).toBe(button("Edit"));
    expect(container.querySelector(".tool-name-line h3")?.textContent).toBe("filter_catalog");
  });

  it.each([
    ["#tool-name-edit", "Bad Name", "lowercase"],
    ["#tool-name-edit", "list_products", "already uses"],
    ["#tool-description-edit", " ".repeat(21), "20 to 500"],
  ])("focuses and describes an invalid %s (%s)", async (selector, value, reason) => {
    await press("Edit");
    const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    const original = field.value;
    await typeInto(field, value);
    await press("Save and register");
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const error = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(error?.textContent).toContain(reason);
    expect(localStorage.getItem("graft:review:catalog")).toBeNull();

    await typeInto(field, original);
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.hasAttribute("aria-describedby")).toBe(false);
    expect(error?.isConnected).toBe(false);
  });

  it("leaves focus on a newly selected candidate", async () => {
    await press("Edit");
    await press("list_products");
    expect(document.activeElement).toBe(button("list_products"));
    expect(container.querySelector(".contract-edit-form")).toBeNull();
  });
});
