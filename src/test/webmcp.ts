/**
 * Test-only shared WebMCP ModelContext helper and opt-in dev-only local polyfill.
 *
 * Excluded from the app runtime and exported adapter bundles. Use
 * `createLocalModelContext()` in tests or `installLocalModelContext()` for an
 * explicit dev-only local polyfill with cleanup.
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
  target?: ModelContextInstallTarget;
  document?: ModelContextDocumentHost;
  navigator?: ModelContextNavigatorHost;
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
  readonly name: string;
  readonly descriptor: ModelContextToolDescriptor;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

function createAbortError(signal: AbortSignal): Error {
  const { reason } = signal;
  if (reason && typeof reason === "object" && "name" in reason && reason.name === "AbortError") {
    return reason as Error;
  }
  const message =
    typeof reason === "string" && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message.length > 0
        ? reason.message
        : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

function cloneDescriptor(
  descriptor: ModelContextToolDescriptor,
  name = descriptor.name,
): ModelContextToolDescriptor {
  const clone: ModelContextToolDescriptor = {
    name,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema
      ? structuredClone(descriptor.inputSchema)
      : descriptor.inputSchema,
    execute: descriptor.execute,
  };
  if (descriptor.annotations !== undefined) {
    clone.annotations = { ...descriptor.annotations };
  }
  return clone;
}

function parseToolArguments(
  args: Record<string, unknown> | string | undefined,
): Record<string, unknown> {
  if (args === undefined) return {};
  const value: unknown = typeof args === "string" ? JSON.parse(args) : args;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Tool arguments must be a plain object or JSON object string.");
  }
  return value as Record<string, unknown>;
}

function combineSignals(
  base: AbortSignal,
  ...extras: Array<AbortSignal | undefined>
): AbortSignal {
  const active = [base, ...extras.filter((signal): signal is AbortSignal => Boolean(signal))];
  return active.length === 1 ? base : AbortSignal.any(active);
}

function awaitWithAbort<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError(signal));

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => finish(() => reject(createAbortError(signal)));

    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error) {
      finish(() => reject(error));
      return;
    }

    if (signal.aborted) {
      pending.catch(() => undefined);
      onAbort();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function resolveTargetEvent(): typeof Event | null {
  const probe = new EventTarget();
  if (typeof Event === "function") {
    try {
      probe.dispatchEvent(new Event("toolchange"));
      return Event;
    } catch {
      // globalThis.Event was replaced with an incompatible cross-realm constructor (e.g. JSDOM).
    }
  }
  const found: { ctor: typeof Event | null } = { ctor: null };
  const controller = new AbortController();
  controller.signal.addEventListener(
    "abort",
    (event) => {
      found.ctor = event.constructor as typeof Event;
    },
    { once: true },
  );
  controller.abort();
  if (found.ctor) {
    try {
      probe.dispatchEvent(new found.ctor("toolchange"));
      return found.ctor;
    } catch {
      return null;
    }
  }
  return null;
}

const TargetEvent = resolveTargetEvent();

function readModelContext(host: object | undefined | null): ModelContextLike | undefined {
  return host ? (host as { modelContext?: ModelContextLike }).modelContext : undefined;
}

export class LocalModelContext extends EventTarget implements ModelContextLike {
  private readonly entries = new Map<string, RegisteredToolEntry>();
  private readonly signals: AbortSignal[] = [];
  private readonly disposalController = new AbortController();
  private isDisposed = false;

  get descriptors(): ReadonlyMap<string, ModelContextToolDescriptor> {
    return new Map(
      [...this.entries].map(([name, entry]) => [name, cloneDescriptor(entry.descriptor, entry.name)]),
    );
  }

  get registrationSignals(): readonly AbortSignal[] {
    return [...this.signals];
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  async registerTool(
    descriptor: ModelContextToolDescriptor,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    if (this.isDisposed) {
      throw new DOMException("Cannot register a tool on a disposed ModelContext.", "InvalidStateError");
    }
    if (!descriptor || typeof descriptor.name !== "string" || descriptor.name.trim().length === 0) {
      throw new TypeError("Tool descriptor must include a non-empty string name.");
    }
    if (typeof descriptor.execute !== "function") {
      throw new TypeError(`Tool "${descriptor.name}" must provide an execute function.`);
    }

    const signal = options?.signal;
    if (signal?.aborted) throw createAbortError(signal);

    const name = descriptor.name;
    if (this.entries.has(name)) {
      throw new DOMException(`Tool "${name}" is already registered.`, "InvalidStateError");
    }

    const entry: RegisteredToolEntry = {
      name,
      descriptor: cloneDescriptor(descriptor, name),
      signal,
    };
    this.entries.set(name, entry);

    if (signal) {
      const onAbort = (): void => {
        if (this.entries.get(entry.name) !== entry) return;
        this.entries.delete(entry.name);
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
    this.detach(entry);
    this.entries.delete(name);
    this.dispatchToolChange();
  }

  async getTools(): Promise<ModelContextToolDescriptor[]> {
    return [...this.entries.values()].map((entry) => cloneDescriptor(entry.descriptor, entry.name));
  }

  async executeTool(
    nameOrTool: ToolExecutionTarget,
    args?: Record<string, unknown> | string,
    context?: ToolExecutionContext,
  ): Promise<ToolContentResult> {
    if (this.isDisposed) {
      throw new DOMException("Cannot execute a tool on a disposed ModelContext.", "InvalidStateError");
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
    if (context?.signal?.aborted) throw createAbortError(context.signal);

    const signal = combineSignals(this.disposalController.signal, context?.signal, entry.signal);
    return awaitWithAbort(
      () => Promise.resolve(entry.descriptor.execute(parsedArgs, { signal })),
      signal,
    );
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    const hadTools = this.entries.size > 0;
    for (const entry of this.entries.values()) this.detach(entry);
    this.entries.clear();
    this.disposalController.abort(new DOMException("ModelContext has been disposed.", "AbortError"));
    if (hadTools) this.dispatchToolChange();
  }

  private dispatchToolChange(): void {
    if (TargetEvent) this.dispatchEvent(new TargetEvent("toolchange"));
  }

  private detach(entry: RegisteredToolEntry): void {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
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
  const targetDocument =
    options.document ??
    (hasExplicitHost || typeof document === "undefined" ? undefined : document);
  const targetNavigator =
    options.navigator ??
    (options.document
      ? options.document.defaultView?.navigator ?? undefined
      : hasExplicitHost
        ? undefined
        : targetDocument?.defaultView?.navigator ??
          (typeof navigator === "undefined" ? undefined : navigator));

  // Never clobber or shadow an existing native (or already installed) WebMCP surface.
  const existingDocument = readModelContext(targetDocument);
  if (existingDocument) {
    return { modelContext: existingDocument, installed: false, surface: "document", cleanup: () => {} };
  }
  const existingNavigator = readModelContext(targetNavigator);
  if (existingNavigator) {
    return { modelContext: existingNavigator, installed: false, surface: "navigator", cleanup: () => {} };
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
      if (previousDescriptor) Object.defineProperty(host, "modelContext", previousDescriptor);
      else Reflect.deleteProperty(host, "modelContext");
    }
  };

  return { modelContext: context, installed: true, surface: target, cleanup };
}
