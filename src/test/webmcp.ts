/**
 * Test-only shared WebMCP ModelContext helper and opt-in dev-only local polyfill.
 *
 * This module is intentionally excluded from the app runtime and exported adapter
 * bundles. Use `createLocalModelContext()` in unit tests or `installLocalModelContext()`
 * when an explicit, opt-in local polyfill with cleanup is needed during development.
 */
import type {
  ModelContextLike,
  ModelContextToolDescriptor,
  ToolContentResult,
  ToolExecutionContext,
} from "../lib/types";

export type ModelContextInstallTarget = "document" | "navigator";

export type ModelContextNavigatorHost = Navigator | { modelContext?: ModelContextLike };

export type ModelContextDocumentHost =
  | Document
  | {
      modelContext?: ModelContextLike;
      defaultView?: { navigator?: ModelContextNavigatorHost | null } | null;
    };

export type ToolExecutionTarget = string | Pick<ModelContextToolDescriptor, "name">;

export interface InstallLocalModelContextOptions {
  /** Surface to attach to when no native modelContext exists. Defaults to `"document"`. */
  target?: ModelContextInstallTarget;
  /** Explicit document host. Defaults to global `document` when no host is supplied. */
  document?: ModelContextDocumentHost;
  /** Explicit navigator host. Defaults to `document.defaultView.navigator` or global `navigator`. */
  navigator?: ModelContextNavigatorHost;
  /** Optional LocalModelContext instance to install if no native context is present. */
  modelContext?: LocalModelContext;
}

export type LocalModelContextInstallation =
  | {
      readonly modelContext: LocalModelContext;
      readonly installed: true;
      readonly surface: ModelContextInstallTarget;
      cleanup: () => void;
    }
  | {
      readonly modelContext: ModelContextLike;
      readonly installed: false;
      readonly surface: ModelContextInstallTarget;
      cleanup: () => void;
    };

interface RegisteredToolEntry {
  readonly descriptor: ModelContextToolDescriptor;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

function isAbortError(value: unknown): value is Error {
  return Boolean(
    value &&
      typeof value === "object" &&
      "name" in value &&
      (value as { name: unknown }).name === "AbortError",
  );
}

function createAbortError(signal: AbortSignal): Error {
  if (isAbortError(signal.reason)) return signal.reason;
  const message =
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : signal.reason instanceof Error && signal.reason.message.length > 0
        ? signal.reason.message
        : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseToolArguments(
  args: Record<string, unknown> | string | undefined,
): Record<string, unknown> {
  if (args === undefined) return {};
  if (typeof args === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new TypeError(`Tool arguments must be valid JSON: ${detail}`);
    }
    if (!isRecord(parsed)) {
      throw new TypeError("Tool arguments JSON must decode to an object.");
    }
    return parsed;
  }
  if (!isRecord(args)) {
    throw new TypeError("Tool arguments must be a plain object or JSON object string.");
  }
  return args;
}

function combineExecutionSignals(signals: Array<AbortSignal | undefined>): {
  signal: AbortSignal | undefined;
  cleanup: () => void;
} {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return { signal: undefined, cleanup: () => {} };
  if (active.length === 1) return { signal: active[0], cleanup: () => {} };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any(active), cleanup: () => {} };
  }

  const controller = new AbortController();
  const detach: Array<() => void> = [];
  const cleanup = () => {
    for (const remove of detach) remove();
    detach.length = 0;
  };
  for (const source of active) {
    if (source.aborted) {
      controller.abort(source.reason);
      cleanup();
      return { signal: controller.signal, cleanup: () => {} };
    }
    const onAbort = () => {
      cleanup();
      if (!controller.signal.aborted) controller.abort(source.reason);
    };
    source.addEventListener("abort", onAbort, { once: true });
    detach.push(() => source.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, cleanup };
}

function awaitWithAbort<T>(
  run: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return run();
  if (signal.aborted) return Promise.reject(createAbortError(signal));

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError(signal));
    };

    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error) {
      settled = true;
      reject(error);
      return;
    }

    if (signal.aborted) {
      settled = true;
      pending.catch(() => undefined);
      reject(createAbortError(signal));
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

function globalDocument(): Document | undefined {
  return typeof document === "undefined" ? undefined : document;
}

function globalNavigator(): Navigator | undefined {
  return typeof navigator === "undefined" ? undefined : navigator;
}

function readModelContext(host: object | undefined | null): ModelContextLike | undefined {
  if (!host) return undefined;
  return (host as { modelContext?: ModelContextLike }).modelContext;
}

export class LocalModelContext extends EventTarget implements ModelContextLike {
  private readonly entries = new Map<string, RegisteredToolEntry>();
  private readonly toolDescriptors = new Map<string, ModelContextToolDescriptor>();
  private readonly signals: AbortSignal[] = [];
  private readonly disposalController = new AbortController();
  private isDisposed = false;

  get descriptors(): ReadonlyMap<string, ModelContextToolDescriptor> {
    return this.toolDescriptors;
  }

  get registrationSignals(): readonly AbortSignal[] {
    return this.signals;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  async registerTool(
    descriptor: ModelContextToolDescriptor,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    if (this.isDisposed) {
      throw new DOMException(
        "Cannot register a tool on a disposed ModelContext.",
        "InvalidStateError",
      );
    }
    if (!descriptor || typeof descriptor.name !== "string" || descriptor.name.trim().length === 0) {
      throw new TypeError("Tool descriptor must include a non-empty string name.");
    }
    if (typeof descriptor.execute !== "function") {
      throw new TypeError(`Tool "${descriptor.name}" must provide an execute function.`);
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (this.entries.has(descriptor.name)) {
      throw new DOMException(
        `Tool "${descriptor.name}" is already registered.`,
        "InvalidStateError",
      );
    }

    const stored: ModelContextToolDescriptor = { ...descriptor };
    const entry: RegisteredToolEntry = { descriptor: stored, signal };
    this.entries.set(stored.name, entry);
    this.toolDescriptors.set(stored.name, stored);

    if (signal) {
      const onAbort = () => {
        if (this.entries.get(stored.name) !== entry) return;
        this.entries.delete(stored.name);
        this.toolDescriptors.delete(stored.name);
        this.dispatchToolChange();
      };
      entry.onAbort = onAbort;
      this.signals.push(signal);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    this.dispatchToolChange();
  }

  async unregisterTool(name: string): Promise<void> {
    if (this.isDisposed) return;
    const entry = this.entries.get(name);
    if (!entry) return;
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    this.entries.delete(name);
    this.toolDescriptors.delete(name);
    this.dispatchToolChange();
  }

  async getTools(): Promise<ModelContextToolDescriptor[]> {
    return [...this.toolDescriptors.values()];
  }

  async executeTool(
    nameOrTool: ToolExecutionTarget,
    args?: Record<string, unknown> | string,
    context?: ToolExecutionContext,
  ): Promise<ToolContentResult> {
    if (this.isDisposed) {
      throw new DOMException(
        "Cannot execute a tool on a disposed ModelContext.",
        "InvalidStateError",
      );
    }
    const name = typeof nameOrTool === "string" ? nameOrTool : nameOrTool?.name;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new TypeError("Tool name or descriptor with a non-empty name is required.");
    }
    const entry = this.entries.get(name);
    if (!entry) {
      throw new DOMException(`No registered tool named "${name}".`, "NotFoundError");
    }

    const parsedArgs = parseToolArguments(args);
    if (context?.signal?.aborted) {
      throw createAbortError(context.signal);
    }

    const { signal: executionSignal, cleanup } = combineExecutionSignals([
      context?.signal,
      entry.signal,
      this.disposalController.signal,
    ]);
    try {
      return await awaitWithAbort(
        () => Promise.resolve(entry.descriptor.execute(parsedArgs, { signal: executionSignal })),
        executionSignal,
      );
    } finally {
      cleanup();
    }
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    const hadTools = this.entries.size > 0;
    for (const entry of this.entries.values()) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
    }
    this.entries.clear();
    this.toolDescriptors.clear();
    this.disposalController.abort(
      new DOMException("ModelContext has been disposed.", "AbortError"),
    );
    if (hadTools) {
      this.dispatchToolChange();
    }
  }

  private dispatchToolChange(): void {
    this.dispatchEvent(new Event("toolchange"));
  }
}

export function createLocalModelContext(): LocalModelContext {
  return new LocalModelContext();
}

export function installLocalModelContext(
  options: InstallLocalModelContextOptions = {},
): LocalModelContextInstallation {
  if (options.modelContext?.disposed) {
    throw new DOMException("Cannot install a disposed LocalModelContext.", "InvalidStateError");
  }

  const target: ModelContextInstallTarget = options.target ?? "document";
  const hasExplicitHost = options.document !== undefined || options.navigator !== undefined;
  const targetDocument = options.document ?? (hasExplicitHost ? undefined : globalDocument());
  const targetNavigator =
    options.navigator ??
    (options.document
      ? options.document.defaultView?.navigator ?? undefined
      : hasExplicitHost
        ? undefined
        : targetDocument?.defaultView?.navigator ?? globalNavigator());

  // Never clobber or shadow an existing native (or already installed) WebMCP surface.
  const existingDocumentContext = readModelContext(targetDocument);
  if (existingDocumentContext) {
    return {
      modelContext: existingDocumentContext,
      installed: false,
      surface: "document",
      cleanup: () => {},
    };
  }

  const existingNavigatorContext = readModelContext(targetNavigator);
  if (existingNavigatorContext) {
    return {
      modelContext: existingNavigatorContext,
      installed: false,
      surface: "navigator",
      cleanup: () => {},
    };
  }

  const host: object | undefined = target === "navigator" ? targetNavigator : targetDocument;
  if (!host) {
    throw new Error(
      `Cannot install local ModelContext on ${target} because ${target} is not available in this environment.`,
    );
  }

  const previousDescriptor = Object.getOwnPropertyDescriptor(host, "modelContext");
  const context = options.modelContext ?? new LocalModelContext();
  Object.defineProperty(host, "modelContext", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: context,
  });

  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    context.dispose();
    if (readModelContext(host) === context) {
      if (previousDescriptor) {
        Object.defineProperty(host, "modelContext", previousDescriptor);
      } else {
        Reflect.deleteProperty(host, "modelContext");
      }
    }
  };

  return {
    modelContext: context,
    installed: true,
    surface: target,
    cleanup,
  };
}
