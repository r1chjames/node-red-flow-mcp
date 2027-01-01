import {
  CommsRingBuffer,
  type CommsRingBufferOptions,
  type CommsBufferStats,
  categoryForTopic,
} from "./buffer.js";
import type { TokenSource } from "../nodered/login.js";
import { redactJsonText, redactSecrets } from "../sensitive.js";

export type CommsState = "idle" | "connecting" | "connected" | "reconnecting" | "auth_failed" | "stopped";

export class CommsAuthError extends Error {
  readonly code = "ERR_COMMS_AUTH";
  readonly reason: string;

  constructor(reason: string, hint = "") {
    super(`Node-RED /comms authentication failed: ${reason}${hint}`);
    this.name = "CommsAuthError";
    this.reason = reason;
  }
}

export class CommsUnavailableError extends Error {
  readonly state: CommsState;

  constructor(state: CommsState, message: string) {
    super(message);
    this.name = "CommsUnavailableError";
    this.state = state;
  }
}

export interface CommsSocket {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type CommsWebSocketFactory = (url: string) => CommsSocket;

export interface CommsClock {
  now(): number;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultCommsClock: CommsClock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => {
    const handle = setTimeout(cb, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface CommsBackoff {
  initialMs: number;
  maxMs: number;
  factor: number;
  jitter: number;
}

export const DEFAULT_COMMS_BACKOFF: CommsBackoff = {
  initialMs: 500,
  maxMs: 30000,
  factor: 2,
  jitter: 0.2,
};

export const DEFAULT_COMMS_SUBSCRIPTIONS = ["debug/#", "status/#", "notification/#"] as const;

export function commsUrlFromBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path}/comms`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export interface CommsClientOptions {
  url: string;
  token?: string | TokenSource;
  buffer?: CommsRingBuffer;
  bufferOptions?: CommsRingBufferOptions;
  subscriptions?: readonly string[];
  wsFactory?: CommsWebSocketFactory;
  backoff?: Partial<CommsBackoff>;
  clock?: CommsClock;
  random?: () => number;
  logger?: (message: string, error?: unknown) => void;
  /**
   * Grace period for servers that do not acknowledge `{auth}` before subscribing. Node-RED
   * 5.0.10 always answers, and rejects the connection if subscribed to before it has.
   */
  authTimeoutMs?: number;
  /** How long to wait for the end of the status replay after subscribing. */
  replayTimeoutMs?: number;
}

export interface CommsClientStats {
  state: CommsState;
  reconnectAttempt: number;
  lastReconnectDelayMs?: number;
  malformedFrames: number;
  lastError?: string;
  authError?: string;
  buffer: CommsBufferStats;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class CommsClient {
  readonly buffer: CommsRingBuffer;
  state: CommsState = "idle";
  lastError?: Error;
  authError?: CommsAuthError;
  malformedFrames = 0;
  reconnectAttempt = 0;
  lastReconnectDelayMs?: number;

  private readonly url: string;
  private readonly token?: string | TokenSource;
  private readonly subscriptions: readonly string[];
  private readonly wsFactory: CommsWebSocketFactory;
  private readonly backoff: CommsBackoff;
  private readonly clock: CommsClock;
  private readonly random: () => number;
  private readonly logger: (message: string, error?: unknown) => void;
  private readonly authTimeoutMs: number;
  private readonly replayTimeoutMs: number;

  private socket?: CommsSocket;
  private socketListeners: Array<[string, (event: unknown) => void]> = [];
  private reconnectTimer?: unknown;
  private authTimer?: unknown;
  private awaitingAuth = false;
  private sentToken?: string;
  /** A renewable token gets one fresh login per connection before the failure is final. */
  private renewedToken = false;
  private replaying = false;
  private manualStop = false;
  private readonly stateWaiters = new Set<() => void>();

  constructor(options: CommsClientOptions) {
    this.url = options.url;
    this.token = options.token;
    this.buffer = options.buffer ?? new CommsRingBuffer(options.bufferOptions);
    this.subscriptions = options.subscriptions ?? DEFAULT_COMMS_SUBSCRIPTIONS;
    this.wsFactory = options.wsFactory ?? ((url) => new WebSocket(url) as unknown as CommsSocket);
    this.backoff = { ...DEFAULT_COMMS_BACKOFF, ...options.backoff };
    this.clock = options.clock ?? defaultCommsClock;
    this.random = options.random ?? Math.random;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.replayTimeoutMs = options.replayTimeoutMs ?? 500;
    this.logger =
      options.logger ??
      ((message, error) => {
        if (error === undefined) console.error(message);
        else console.error(message, error);
      });
  }

  start(): void {
    if (this.socket !== undefined || this.reconnectTimer !== undefined || this.state === "auth_failed")
      return;
    this.manualStop = false;
    this.openSocket("connecting");
  }

  stop(): void {
    this.manualStop = true;
    this.clearReconnectTimer();
    this.clearAuthTimer();
    this.awaitingAuth = false;
    const socket = this.socket;
    if (socket !== undefined) {
      this.detachSocket(socket);
      this.socket = undefined;
      try {
        socket.close();
      } catch {
        // ignore close errors during stop
      }
    }
    this.setState("stopped");
  }

  waitForConnected(timeoutMs: number): Promise<boolean> {
    if (this.state === "connected") return Promise.resolve(true);
    if (this.state === "auth_failed" || this.state === "stopped") return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        this.stateWaiters.delete(check);
        resolve(value);
      };
      const timer = this.clock.setTimeout(() => finish(false), timeoutMs);
      const check = (): void => {
        if (this.state === "connected") finish(true);
        else if (this.state === "auth_failed" || this.state === "stopped") finish(false);
      };
      this.stateWaiters.add(check);
    });
  }

  stats(): CommsClientStats {
    return {
      state: this.state,
      reconnectAttempt: this.reconnectAttempt,
      lastReconnectDelayMs: this.lastReconnectDelayMs,
      malformedFrames: this.malformedFrames,
      ...(this.lastError !== undefined ? { lastError: this.lastError.message } : {}),
      ...(this.authError !== undefined ? { authError: this.authError.message } : {}),
      buffer: this.buffer.stats(),
    };
  }

  private setState(next: CommsState): void {
    if (this.state === next) return;
    this.state = next;
    for (const waiter of [...this.stateWaiters]) waiter();
  }

  private openSocket(targetState: "connecting" | "reconnecting"): void {
    this.clearAuthTimer();
    this.awaitingAuth = false;
    this.replaying = false;
    this.setState(targetState);
    let socket: CommsSocket;
    try {
      socket = this.wsFactory(this.url);
    } catch (error) {
      this.lastError = toError(error);
      if (!this.manualStop) this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.attachSocket(socket);
  }

  private attachSocket(socket: CommsSocket): void {
    const open = (): void => this.handleOpen(socket);
    const message = (event: unknown): void => {
      void this.handleMessage(socket, event);
    };
    const error = (event: unknown): void => this.handleError(socket, event);
    const close = (event: unknown): void => this.handleClose(socket, event);
    this.socketListeners = [
      ["open", open],
      ["message", message],
      ["error", error],
      ["close", close],
    ];
    for (const [type, listener] of this.socketListeners) socket.addEventListener(type, listener);
  }

  private detachSocket(socket: CommsSocket): void {
    for (const [type, listener] of this.socketListeners) socket.removeEventListener(type, listener);
    this.socketListeners = [];
  }

  private hasToken(): boolean {
    return this.token !== undefined && this.token !== "";
  }

  private clearAuthTimer(): void {
    if (this.authTimer !== undefined) {
      this.clock.clearTimeout(this.authTimer);
      this.authTimer = undefined;
    }
  }

  private handleOpen(socket: CommsSocket): void {
    if (this.socket !== socket) return;
    this.reconnectAttempt = 0;
    try {
      if (this.hasToken()) {
        // Wait for auth resolution (ack/fail/close/grace timeout) before subscribing or
        // marking connected, so waitForConnected never resolves on an unauthenticated socket.
        this.awaitingAuth = true;
        if (typeof this.token === "object") {
          this.token.get().then(
            (token) => this.sendAuth(socket, token),
            (error: unknown) => this.handleSocketFailure(socket, error),
          );
        } else {
          this.sendAuth(socket, this.token);
        }
        return;
      }
      this.completeHandshake(socket);
    } catch (error) {
      this.handleSocketFailure(socket, error);
    }
  }

  private sendAuth(socket: CommsSocket, token: string | undefined): void {
    if (this.socket !== socket || !this.awaitingAuth) return;
    this.sentToken = token;
    try {
      socket.send(JSON.stringify({ auth: token }));
    } catch (error) {
      this.handleSocketFailure(socket, error);
      return;
    }
    this.authTimer = this.clock.setTimeout(() => {
      this.authTimer = undefined;
      if (this.socket === socket && this.awaitingAuth) this.completeHandshake(socket);
    }, this.authTimeoutMs);
  }

  private completeHandshake(socket: CommsSocket): void {
    if (this.socket !== socket || this.state === "auth_failed" || this.state === "connected") return;
    if (this.replaying) return;
    this.clearAuthTimer();
    this.awaitingAuth = false;
    this.replaying = true;
    this.buffer.beginStatusReplay();
    try {
      for (const topic of this.subscriptions) {
        socket.send(JSON.stringify({ subscribe: topic }));
      }
    } catch (error) {
      this.handleSocketFailure(socket, error);
      return;
    }
    if (this.replayTimeoutMs <= 0) this.finishReplay();
    else this.authTimer = this.clock.setTimeout(() => this.finishReplay(), this.replayTimeoutMs);
  }

  /**
   * Connected only once the replay is over: callers can then trust the current statuses, and a
   * deploy health watch does not mistake an old error status for a new one.
   */
  private finishReplay(): void {
    if (!this.replaying) return;
    this.clearAuthTimer();
    this.replaying = false;
    this.buffer.endStatusReplay();
    this.renewedToken = false;
    this.setState("connected");
  }

  private handleSocketFailure(socket: CommsSocket, error: unknown): void {
    if (this.socket !== socket) return;
    this.lastError = toError(error);
    this.clearAuthTimer();
    this.awaitingAuth = false;
    this.detachSocket(socket);
    this.socket = undefined;
    try {
      socket.close();
    } catch {
      // ignore close errors after failure
    }
    if (!this.manualStop && this.state !== "auth_failed") this.scheduleReconnect();
  }

  private handleError(socket: CommsSocket, event: unknown): void {
    if (this.socket !== socket) return;
    const e = event as { error?: unknown; message?: unknown } | null;
    if (e?.error instanceof Error) this.lastError = e.error;
    else if (typeof e?.message === "string" && e.message !== "") this.lastError = new Error(e.message);
    else this.lastError = new Error("WebSocket error");
  }

  private async handleMessage(socket: CommsSocket, event: unknown): Promise<void> {
    if (this.socket !== socket) return;
    const data = (event as { data?: unknown } | null)?.data;
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else if (ArrayBuffer.isView(data)) {
      text = new TextDecoder().decode(data);
    } else if (
      data !== null &&
      typeof data === "object" &&
      typeof (data as { text?: unknown }).text === "function"
    ) {
      try {
        text = await (data as { text(): Promise<string> }).text();
      } catch {
        this.malformedFrames++;
        return;
      }
    } else {
      this.malformedFrames++;
      return;
    }
    if (this.socket !== socket) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.malformedFrames++;
      return;
    }
    // Node-RED sends events in batches; only auth replies are single objects.
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (this.socket !== socket) return;
      this.handleParsed(socket, message);
    }
  }

  private handleParsed(socket: CommsSocket, parsed: unknown): void {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.malformedFrames++;
      return;
    }
    const msg = parsed as Record<string, unknown>;

    if (msg.topic === "hb") return; // heartbeat

    if ("auth" in msg) {
      if (msg.auth === "ok" || msg.auth === true) {
        this.completeHandshake(socket);
        return;
      }
      this.failAuth(typeof msg.auth === "string" ? msg.auth : String(msg.auth));
      return;
    }

    if (
      typeof msg.topic === "string" &&
      msg.data !== null &&
      typeof msg.data === "object" &&
      !Array.isArray(msg.data)
    ) {
      const category = categoryForTopic(msg.topic);
      const data = redactSecrets(msg.data) as Record<string, unknown>;
      if (typeof data.msg === "string") data.msg = redactJsonText(data.msg);
      this.buffer.push(category, msg.topic, data, this.clock.now());
      // Subscriptions are answered in order, so a notification means every status has arrived.
      if (category === "notification") this.finishReplay();
      return;
    }

    this.malformedFrames++;
  }

  private handleClose(socket: CommsSocket, event: unknown): void {
    if (this.socket !== socket) return;
    this.clearAuthTimer();
    this.awaitingAuth = false;
    this.detachSocket(socket);
    this.socket = undefined;
    const e = event as { code?: unknown; reason?: unknown } | null;
    const code = typeof e?.code === "number" ? e.code : 0;
    const reason = typeof e?.reason === "string" ? e.reason : "";
    if (this.isAuthFailureClose(code, reason)) {
      this.failAuth(reason === "" ? `close code ${code}` : reason);
      return;
    }
    if (!this.manualStop && this.state !== "auth_failed") this.scheduleReconnect();
  }

  private isAuthFailureClose(code: number, reason: string): boolean {
    if (code === 4001 || code === 4003) return true;
    if (/auth|token|unauthori[sz]ed|forbidden/i.test(reason)) return true;
    return this.hasToken() && code === 1008;
  }

  private failAuth(reason: string): void {
    const alreadyFailed = this.state === "auth_failed";
    const error = new CommsAuthError(
      reason,
      this.hasToken()
        ? ""
        : " (this Node-RED needs a login; the operator must set NODERED_USERNAME and NODERED_PASSWORD, or NODERED_TOKEN)",
    );
    this.lastError = error;
    this.clearReconnectTimer();
    this.clearAuthTimer();
    this.awaitingAuth = false;
    const socket = this.socket;
    if (socket !== undefined) {
      this.detachSocket(socket);
      this.socket = undefined;
      try {
        socket.close();
      } catch {
        // ignore close errors during auth failure
      }
    }
    if (typeof this.token === "object" && !this.renewedToken && !this.manualStop) {
      this.renewedToken = true;
      if (this.sentToken !== undefined) this.token.invalidate(this.sentToken);
      this.scheduleReconnect();
      return;
    }
    this.authError = error;
    this.setState("auth_failed");
    if (!alreadyFailed) this.logger(error.message, error);
  }

  private scheduleReconnect(): void {
    this.reconnectAttempt++;
    const base = Math.min(
      this.backoff.maxMs,
      this.backoff.initialMs * Math.pow(this.backoff.factor, this.reconnectAttempt - 1),
    );
    const jitter = this.backoff.jitter;
    const jittered = base * (1 - jitter + this.random() * jitter * 2);
    const delay = Math.min(this.backoff.maxMs, Math.max(0, Math.round(jittered)));
    this.lastReconnectDelayMs = delay;
    this.setState("reconnecting");
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.manualStop || this.state === "stopped" || this.state === "auth_failed") return;
      this.openSocket("reconnecting");
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
