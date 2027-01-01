// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

let root: Root;
let container: HTMLDivElement;
const warning = "Missing explicit confirmation metadata";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function showReport(warnings?: Array<{ name: string; warnings: string[] }>) {
  vi.stubGlobal("fetch", vi.fn(async (address: string) => {
    if (String(address).startsWith("/api/verify?")) {
      return Response.json({ ok: true, url: "https://example.invalid", verdict: "pass", passed: 1,
        total: 1, skipped: 0, checks: [], tools: ["sample_tool"], schemasVisible: 1,
        findings: [], warnings, drift: null, userAgent: "fixture" });
    }
    return Response.json({ ok: true, title: "Fixture", finalUrl: "https://example.invalid", html: "<main><h1>Fixture</h1></main>" });
  }));
  await act(async () => { root.render(<App />); });
  const button = container.querySelector<HTMLButtonElement>("button[aria-label^='Verify the live OmniDev']");
  expect(button).not.toBeNull();
  await act(async () => { button!.click(); });
  return container.querySelector("section[aria-labelledby='verification-findings']");
}

describe("verification report warnings", () => {
  it("shows warning details rather than declaring a clean contract", async () => {
    const findings = await showReport([{ name: "sample_tool", warnings: [warning] }]);
    expect(findings?.textContent).toContain(warning);
    expect(findings?.textContent).toContain("1 warning");
    expect(findings?.textContent).not.toContain("No contract findings");
  });

  it("accepts older verification reports without a warnings array", async () => {
    const findings = await showReport();
    expect(findings?.textContent).toContain("No contract findings");
  });
});
