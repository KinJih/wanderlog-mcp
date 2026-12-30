import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { Config } from "../config.js";
import { WanderlogAuthError, WanderlogError } from "../errors.js";
import type { Json0Op } from "../ot/apply.js";
import type { TripPlan } from "../types.js";

export type { Json0Op };

export const WS_TIMEOUT_MS = 30_000;

type InitFrame = {
  a: "init";
  id: string;
  protocol: number;
  protocolMinor: number;
  type: string;
};

type HandshakeAckFrame = {
  a: "hs";
  id: string;
  protocol: number;
  protocolMinor: number;
  type: string;
};

type SubscribeAckFrame = {
  a: "s";
  c: string;
  d: string;
  data?: { v: number; data: TripPlan };
};

type OpFrame = {
  a: "op";
  c: string;
  d: string;
  v: number;
  seq?: number;
  src?: string;
  op?: Json0Op[];
};

type Frame = InitFrame | HandshakeAckFrame | SubscribeAckFrame | OpFrame;

export interface ShareDBClient {
  /** Fired when a remote op (not one we submitted) is received. */
  on(event: "remoteOp", listener: (ops: Json0Op[], version: number) => void): this;
  on(event: "reconnected", listener: () => void): this;
  on(event: "closed", listener: (code: number) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
}

/**
 * ShareDB JSONv0 client bound to a single trip key.
 * Exposes subscribe() for the initial snapshot, submit() for outgoing ops
 * (with version tracking and ack waiting), and a `remoteOp` event for ops
 * pushed by the server from other clients.
 */
export class ShareDBClient extends EventEmitter {
  private ws?: WebSocket;
  private sessionId?: string;
  private handshakeComplete = false;
  private closedByUser = false;
  private reconnectAttempts = 0;
  private seqCounter = 0;
  private snapshot?: TripPlan;
  private _snapshotVersion = 0;
  private _version = 0;
  private subscribed = false;
  private subscribePending?: {
    resolve: (snapshot: TripPlan) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    remoteVersion: number;
  };
  private readonly pendingOps = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private connectPromise?: Promise<void>;
  private subscribePromise?: Promise<TripPlan>;
  private reconnectTimer?: NodeJS.Timeout;

  private get timeoutMs(): number {
    return this.config.wsTimeoutMs ?? WS_TIMEOUT_MS;
  }

  constructor(
    private readonly config: Config,
    private readonly tripKey: string,
  ) {
    super();
  }

  get version(): number {
    return this._version;
  }

  get currentSnapshot(): TripPlan | undefined {
    return this.snapshot;
  }

  /** The version of the subscription snapshot, before any subsequent ops. */
  get snapshotVersion(): number {
    return this._snapshotVersion;
  }

  get isSubscribed(): boolean {
    return this.subscribed;
  }

  private url(): string {
    return `${this.config.wsBaseUrl}/api/tripPlans/wsOverall/${encodeURIComponent(
      this.tripKey,
    )}?clientSchemaVersion=2`;
  }

  async connect(): Promise<void> {
    if (this.handshakeComplete) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.doConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private doConnect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url(), {
        agent: this.config.wsAgent,
        headers: {
          Cookie: this.config.cookieHeader,
          Origin: this.config.baseUrl,
          "User-Agent": this.config.userAgent,
        },
      });
      this.retireSocket();
      this.ws = ws;
      this.handshakeComplete = false;
      this.subscribed = false;
      // Every listener below is bound to this particular socket. Once a newer
      // socket replaces it, its late events must not touch shared client state.
      const isStale = () => this.ws !== ws;
      let settled = false;
      let connected = false;

      const fail = (err: Error) => {
        clearTimeout(handshakeTimeout);
        if (settled) return;
        settled = true;
        reject(err);
        ws.terminate();
      };
      const succeed = () => {
        settled = true;
        connected = true;
        resolve();
      };

      const handshakeTimeout = setTimeout(() => {
        fail(new WanderlogError("ShareDB handshake timeout", "ws_timeout"));
      }, this.timeoutMs);

      ws.on("message", (raw) => {
        if (isStale()) return;
        const text = raw.toString();
        let msg: unknown;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if ((msg as { a?: string }).a === "init" && !this.handshakeComplete) {
          // Wanderlog silently drops an `hs` that arrives before the server's
          // `init`, so the handshake is only sent in response to it (as the
          // official ShareDB client does). Sent on this socket directly, not via
          // this.send(), because a throw inside a ws listener is uncaught and
          // kills the process.
          try {
            ws.send(JSON.stringify({ a: "hs", id: null, protocol: 1, protocolMinor: 2 }));
          } catch (err) {
            fail(err as Error);
            return;
          }
        }
        this.handleFrame(msg as Frame & { error?: unknown }, handshakeTimeout, succeed, fail);
      });

      ws.on("close", (code: number) => {
        clearTimeout(handshakeTimeout);
        if (isStale()) return;
        fail(
          new WanderlogError("WebSocket closed before ShareDB handshake completed", "ws_closed"),
        );
        const wasSubscribed = this.subscribed;
        this.handshakeComplete = false;
        this.subscribed = false;
        this.failAllPending(new WanderlogError("WebSocket closed", "ws_closed"));
        this.emit("closed", code);
        // A socket that never finished its handshake has already rejected its
        // connect() caller (or the reconnect loop, which reschedules itself).
        // Reconnecting here too would hammer a server that just refused us.
        if (connected && !this.closedByUser && code !== 1000) {
          this.scheduleReconnect(wasSubscribed);
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        clearTimeout(handshakeTimeout);
        if (isStale()) return;
        if (res.statusCode === 401 || res.statusCode === 403) {
          fail(new WanderlogAuthError());
        } else {
          fail(
            new WanderlogError(`WebSocket upgrade failed: ${res.statusCode}`, "ws_upgrade_failed"),
          );
        }
      });

      ws.on("error", () => {
        clearTimeout(handshakeTimeout);
        if (isStale()) return;
        fail(new WanderlogError("WebSocket connection failed.", "ws_error"));
      });
    });
  }

  private retireSocket(): void {
    const old = this.ws;
    if (!old) return;
    this.ws = undefined;
    old.removeAllListeners();
    // ws emits "error" when terminating a socket that is still connecting;
    // without a listener that becomes an uncaught exception.
    old.on("error", () => {});
    old.terminate();
    this.failAllPending(new WanderlogError("WebSocket replaced", "ws_closed"));
  }

  private handleFrame(
    frame: Frame & { error?: unknown; seq?: number; code?: number; message?: string },
    handshakeTimeout: NodeJS.Timeout,
    connectResolve: () => void,
    connectReject: (err: Error) => void,
  ): void {
    // Server rejections arrive as bare {code, message} frames with no `a` and
    // no `seq` (observed: {code: 4001, message: "Too many requests"}). Without
    // this branch they fall through silently and the submit dies as an opaque
    // timeout. No seq means we can't attribute it — fail everything.
    const bare = frame as { a?: string; code?: number; message?: string };
    if (bare.a === undefined && typeof bare.code === "number") {
      const code = bare.code === 4001 ? "rate_limited" : "ws_rejected";
      const err = new WanderlogError(
        code === "rate_limited"
          ? "Wanderlog rejected the request (4001): Too many requests"
          : `Wanderlog returned a WebSocket error (${bare.code}).`,
        code,
      );
      if (this.handshakeComplete) this.failAllPending(err);
      else connectReject(err);
      return;
    }

    if (frame.error) {
      // A server message can echo private data. Only report the known protocol state.
      const errMsg = "Wanderlog returned a WebSocket error.";

      if (!this.handshakeComplete) {
        connectReject(new WanderlogError(errMsg, "ws_error"));
        return;
      }

      // If the error frame carries a seq, it belongs to a specific submit.
      // Fail only that one pending op, so concurrent/queued submits are not
      // collateral damage.
      if (typeof frame.seq === "number" && this.pendingOps.has(frame.seq)) {
        const pending = this.pendingOps.get(frame.seq)!;
        this.pendingOps.delete(frame.seq);
        clearTimeout(pending.timer);
        pending.reject(new WanderlogError("Wanderlog rejected the operation.", "ws_op_rejected"));
        return;
      }

      // No seq, or unknown seq — fall back to failing everything, since we
      // can't safely attribute the error.
      this.failAllPending(new WanderlogError(errMsg, "ws_error"));
      return;
    }

    if (frame.a === "init") {
      this.sessionId = (frame as InitFrame).id;
      return;
    }

    if (frame.a === "hs" && !this.handshakeComplete) {
      this.handshakeComplete = true;
      clearTimeout(handshakeTimeout);
      this.reconnectAttempts = 0;
      const hs = frame as HandshakeAckFrame;
      if (!this.sessionId && hs.id) this.sessionId = hs.id;
      connectResolve();
      return;
    }

    if (frame.a === "s") {
      const pending = this.subscribePending;
      if (pending) {
        this.subscribePending = undefined;
        clearTimeout(pending.timer);
        if (!frame.data) {
          pending.reject(new WanderlogError("Subscribe ack missing snapshot", "subscribe_failed"));
          return;
        }
        // Remote ops can arrive before the snapshot. Keep its version
        // separate from the version reached by those ops.
        this.snapshot = frame.data.data;
        this._snapshotVersion = frame.data.v;
        this._version = Math.max(this._snapshotVersion, pending.remoteVersion);
        this.subscribed = true;
        pending.resolve(this.snapshot);
      }
      return;
    }

    if (frame.a === "op") {
      this.handleOpFrame(frame as OpFrame);
    }
  }

  private handleOpFrame(frame: OpFrame): void {
    if (this.subscribed && frame.v < this._snapshotVersion) return;

    const isOurAck =
      frame.src === this.sessionId && frame.seq !== undefined && this.pendingOps.has(frame.seq);

    if (isOurAck) {
      const pending = this.pendingOps.get(frame.seq!)!;
      this.pendingOps.delete(frame.seq!);
      clearTimeout(pending.timer);
      this._version = Math.max(this._version, frame.v + 1);
      pending.resolve();
      return;
    }

    if (frame.op) {
      const version = frame.v + 1;
      if (this.subscribePending) {
        this.subscribePending.remoteVersion = Math.max(
          this.subscribePending.remoteVersion,
          version,
        );
      } else if (this.subscribed) {
        this._version = Math.max(this._version, version);
      } else {
        return;
      }
      this.emit("remoteOp", frame.op, version);
    }
  }

  private failAllPending(err: Error): void {
    const subscribe = this.subscribePending;
    if (subscribe) {
      this.subscribePending = undefined;
      clearTimeout(subscribe.timer);
      subscribe.reject(err);
    }
    for (const [seq, pending] of this.pendingOps) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingOps.delete(seq);
    }
  }

  private scheduleReconnect(resubscribe: boolean): void {
    if (this.reconnectTimer) return;

    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30_000);
    this.reconnectAttempts += 1;

    if (this.reconnectAttempts > 5) {
      console.warn(
        `[wanderdog] Reconnection has failed ${this.reconnectAttempts} times consecutively. Delaying next attempt by ${delay / 1000}s.`,
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closedByUser) return;
      // Go through connect() so a tool call that is already reconnecting and
      // this timer share one socket instead of racing two of them.
      this.connect()
        .then(async () => {
          this.reconnectAttempts = 0;
          if (resubscribe) await this.subscribe();
          this.emit("reconnected");
        })
        .catch((err) => {
          if (this.handshakeComplete && !(err instanceof WanderlogAuthError)) {
            // Connected, but resubscribe failed. The next tripCache read
            // resubscribes on demand; don't tear down a healthy socket.
            return;
          }
          if (err instanceof WanderlogAuthError) {
            console.error(
              `[wanderdog] Permanent reconnection failure: Auth expired. Stopping reconnection.`,
            );
            this.failAllPending(err);
            return;
          }
          this.scheduleReconnect(resubscribe);
        });
    }, delay);
  }

  private send(obj: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new WanderlogError("WebSocket is not open — cannot send frame", "ws_not_open");
    }
    this.ws.send(JSON.stringify(obj));
  }

  async subscribe(): Promise<TripPlan> {
    // Concurrent callers (tripCache and the reconnect timer) must share one
    // request: subscribePending holds a single resolver, so a second "s" frame
    // would orphan the first caller until its timeout.
    if (this.subscribePromise) return this.subscribePromise;
    this.subscribePromise = this.doSubscribe();
    try {
      return await this.subscribePromise;
    } finally {
      this.subscribePromise = undefined;
    }
  }

  private async doSubscribe(): Promise<TripPlan> {
    await this.connect();

    if (this.subscribed && this.snapshot) return this.snapshot;

    return new Promise<TripPlan>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.subscribePending === pending) {
          this.subscribePending = undefined;
          reject(new WanderlogError("Subscribe timeout", "subscribe_timeout"));
        }
      }, this.timeoutMs);
      const pending = { resolve, reject, timer, remoteVersion: 0 };
      this.subscribePending = pending;
      try {
        this.send({ a: "s", c: "TripPlans", d: this.tripKey });
      } catch (err) {
        this.subscribePending = undefined;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Submit a JSON0 op array to the server. Resolves when the server acks.
   * Throws if not subscribed, if the WebSocket is closed, or on ack timeout.
   *
   * On successful ack, the local version advances to at least `frame.v + 1`.
   */
  async submit(ops: Json0Op[]): Promise<void> {
    if (!this.subscribed || this.closedByUser) {
      throw new WanderlogError("Cannot submit op before subscribing to the trip", "not_subscribed");
    }
    if (ops.length === 0) {
      throw new WanderlogError("Cannot submit an empty op array", "empty_op");
    }

    this.seqCounter += 1;
    const seq = this.seqCounter;
    const frame = {
      a: "op",
      c: "TripPlans",
      d: this.tripKey,
      v: this._version,
      seq,
      x: {},
      op: ops,
    };

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingOps.has(seq)) {
          this.pendingOps.delete(seq);
          reject(new WanderlogError("Submit op timeout", "submit_timeout"));
        }
      }, this.timeoutMs);
      this.pendingOps.set(seq, { resolve, reject, timer });
      try {
        this.send(frame);
      } catch (err) {
        // Send failed (e.g. WS closed between the isSubscribed check and now).
        // Clean up the pending entry and propagate immediately rather than
        // waiting for the timeout to fire.
        this.pendingOps.delete(seq);
        clearTimeout(timer);
        reject(err);
      }
    })
      .catch((err: unknown) => {
        if (
          err instanceof WanderlogError &&
          (err.code === "submit_timeout" ||
            err.code === "ws_closed" ||
            err.code === "ws_error" ||
            err.code === "ws_rejected")
        ) {
          throw new WanderlogError(
            err.message,
            err.code,
            "The write may have been saved. Re-read the trip with wanderlog_get_trip before retrying.",
          );
        }
        throw err;
      })
      .finally(() => {
        if (this.closedByUser && this.subscribed && this.pendingOps.size === 0) this.close();
      });
  }

  close(options?: { waitForPendingSubmits?: boolean }): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (options?.waitForPendingSubmits && this.pendingOps.size > 0) return;
    this.subscribed = false;
    this.failAllPending(new WanderlogError("Client closed", "ws_closed"));
    this.ws?.close();
  }
}

/**
 * Pool of ShareDBClient instances keyed by trip key. A single MCP server
 * session may subscribe to multiple trips concurrently; each gets its own
 * WebSocket (required, since the URL embeds the trip key).
 */
export class ShareDBPool {
  private readonly clients = new Map<string, ShareDBClient>();

  constructor(private readonly config: Config) {}

  get(tripKey: string): ShareDBClient {
    let client = this.clients.get(tripKey);
    if (!client) {
      client = new ShareDBClient(this.config, tripKey);
      this.clients.set(tripKey, client);
    }
    return client;
  }

  has(tripKey: string): boolean {
    return this.clients.has(tripKey);
  }

  evict(
    tripKey: string,
    expectedClient?: ShareDBClient,
    options?: { waitForPendingSubmits?: boolean },
  ): boolean {
    const client = this.clients.get(tripKey);
    if (!client || (expectedClient && client !== expectedClient)) return false;

    this.clients.delete(tripKey);
    client.close(options);
    return true;
  }

  closeAll(): void {
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
