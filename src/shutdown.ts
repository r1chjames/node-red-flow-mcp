/**
 * Graceful shutdown gate: SIGTERM stops new work, lets in-flight tool calls finish
 * within the pod's grace period, and ends signal-aware waits (watch, health watch) early.
 */

/** Kubernetes' default termination grace period is 30s; draining leaves a margin to exit. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 25_000;

export class ShutdownGate {
  private readonly controller = new AbortController();
  private readonly active = new Set<Promise<void>>();

  /** Aborted as soon as shutdown is requested; signal-aware waits end early. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get shuttingDown(): boolean {
    return this.controller.signal.aborted;
  }

  get activeCount(): number {
    return this.active.size;
  }

  requestShutdown(): void {
    if (!this.shuttingDown) this.controller.abort();
  }

  /** Tracks in-flight work so drain() can wait for it; the returned promise is unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    const tracker: Promise<void> = work
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.active.delete(tracker);
      });
    this.active.add(tracker);
    return work;
  }

  /** Sleeps up to ms; resolves true when shutdown was requested first. */
  sleep(ms: number): Promise<boolean> {
    if (this.shuttingDown) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onShutdown = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.controller.signal.removeEventListener("abort", onShutdown);
        resolve(false);
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      this.controller.signal.addEventListener("abort", onShutdown, { once: true });
    });
  }

  /** Waits for tracked work; resolves true when all settled, false when timeoutMs ran out. */
  async drain(timeoutMs: number): Promise<boolean> {
    if (this.active.size === 0) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    });
    const settled = Promise.all([...this.active]).then(() => true as const);
    const drained = await Promise.race([settled, timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return drained;
  }
}

/** Process-wide gate the server, tools and clients consult. */
export const shutdown = new ShutdownGate();

export interface GracefulShutdownOptions {
  gate?: ShutdownGate;
  graceMs?: number;
  /** Stop accepting new connections/requests (e.g. http.close()); runs before draining. */
  close?: () => void;
  /** Final synchronous cleanup after draining or timeout (e.g. stop the comms socket). */
  cleanup?: () => void;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

/**
 * SIGTERM path: stop new work, drain in-flight work for at most graceMs, clean up and
 * exit 0. Returns true when work drained, false when the grace period expired first.
 */
export async function gracefulShutdown(options: GracefulShutdownOptions = {}): Promise<boolean> {
  const gate = options.gate ?? shutdown;
  const graceMs = options.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const log = options.log ?? ((message: string) => console.log(message));
  const inFlight = gate.activeCount;
  gate.requestShutdown();
  log(`node-red-flow-mcp: SIGTERM received; draining ${inFlight} in-flight task(s) within ${graceMs}ms`);
  options.close?.();
  const drained = await gate.drain(graceMs);
  options.cleanup?.();
  log(
    drained
      ? "node-red-flow-mcp: drained in-flight work; exiting cleanly"
      : `node-red-flow-mcp: grace period ${graceMs}ms expired with ${gate.activeCount} task(s) still running; exiting`,
  );
  (options.exit ?? ((code: number) => process.exit(code)))(0);
  return drained;
}
