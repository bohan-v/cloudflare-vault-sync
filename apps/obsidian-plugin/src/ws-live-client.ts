import {
  safeParseWsServerFrame,
  WS_CLOSE_DEVICE_REVOKED,
  WS_CLOSE_UPGRADE_REQUIRED,
} from "@ocs/protocol";
import {
  type HttpTransport,
  issueWsTicket,
  resolveServerWsUrl,
  type SchedulerTimerHandle,
  type SchedulerTimerHost,
  SyncApiError,
} from "@ocs/sync-core";

export interface WebSocketCloseEventLike {
  readonly code: number;
  readonly reason: string;
}

export interface WebSocketMessageEventLike {
  readonly data: unknown;
}

export interface WebSocketLike {
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (ev: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

const defaultWsTimers: SchedulerTimerHost = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms) as unknown as SchedulerTimerHandle,
  clearTimeout: (h) => globalThis.clearTimeout(h as unknown as ReturnType<typeof setTimeout>),
  setInterval: (cb, ms) => globalThis.setInterval(cb, ms) as unknown as SchedulerTimerHandle,
  clearInterval: (h) => globalThis.clearInterval(h as unknown as ReturnType<typeof setInterval>),
};

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

function parseWsUpgradeRequiredMinVersion(reason: string): number | null {
  const match = /^client_upgrade_required:([1-9]\d{0,6})$/.exec(reason.trim());
  return match?.[1] ? Number(match[1]) : null;
}

export interface WsLiveClientOptions {
  readonly serverUrl: string;
  readonly vaultId: string;
  readonly deviceToken: string;
  readonly clientFormatVersion?: number;
  readonly transport?: HttpTransport;
  readonly webSocketFactory?: WebSocketFactory;
  readonly timers?: SchedulerTimerHost;
  readonly onVaultChanged: (vaultSeq: number) => void;
  readonly onConnectionChange: (connected: boolean) => void;
  readonly onRevoked: (reason: string) => void;
  readonly onUpgradeRequired?: (minVersion: number | null, reason: string) => void;
}

export class WsLiveClient {
  private readonly options: WsLiveClientOptions;
  private readonly createWs: WebSocketFactory;
  private readonly timers: SchedulerTimerHost;
  private activeSocket: WebSocketLike | null = null;
  private reconnectTimer: SchedulerTimerHandle | null = null;
  private reconnectAttempt = 0;
  private connected = false;
  private closed = false;
  private connectInFlight = false;

  constructor(options: WsLiveClientOptions) {
    this.options = options;
    this.createWs =
      options.webSocketFactory ?? ((url) => new globalThis.WebSocket(url) as WebSocketLike);
    this.timers = options.timers ?? defaultWsTimers;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (!this.closed) void this.connectOnce();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.activeSocket;
    this.activeSocket = null;
    if (this.connected) {
      this.connected = false;
      this.options.onConnectionChange(false);
    }
    if (ws) {
      try {
        ws.close(1000, "client_shutdown");
      } catch {
        // Ignore close error during teardown.
      }
    }
  }

  private handleTicketFailure(err: unknown): void {
    if (this.closed) return;
    if (err instanceof SyncApiError && err.isRevoked) {
      this.closed = true;
      this.options.onRevoked(err.message);
      return;
    }
    if (err instanceof SyncApiError && err.isUpgradeRequired) {
      this.closed = true;
      this.options.onUpgradeRequired?.(err.minClientFormatVersion ?? null, err.message);
      return;
    }
    this.scheduleReconnect();
  }

  private async connectOnce(): Promise<void> {
    if (this.closed || this.connectInFlight || this.activeSocket !== null) return;
    this.connectInFlight = true;
    try {
      const ticketRes = await issueWsTicket({
        serverUrl: this.options.serverUrl,
        vaultId: this.options.vaultId,
        deviceToken: this.options.deviceToken,
        ...(this.options.clientFormatVersion !== undefined
          ? { clientFormatVersion: this.options.clientFormatVersion }
          : {}),
        ...(this.options.transport ? { transport: this.options.transport } : {}),
      });
      if (this.closed) return;
      const wsQuery: Record<string, string> = { ticket: ticketRes.ticket };
      if (this.options.clientFormatVersion !== undefined) {
        wsQuery.cfv = String(this.options.clientFormatVersion);
      }
      const wsUrl = resolveServerWsUrl(
        this.options.serverUrl,
        `/v1/vaults/${encodeURIComponent(this.options.vaultId)}/ws`,
        wsQuery,
      );
      this.attachSocket(this.createWs(wsUrl));
    } catch (err) {
      this.handleTicketFailure(err);
    } finally {
      this.connectInFlight = false;
    }
  }

  private attachSocket(ws: WebSocketLike): void {
    this.activeSocket = ws;
    ws.addEventListener("open", () => {
      if (this.closed || this.activeSocket !== ws) return;
      this.reconnectAttempt = 0;
      this.connected = true;
      this.options.onConnectionChange(true);
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {
        // Ignore send failure on closing socket.
      }
    });
    ws.addEventListener("message", (ev) => {
      if (!this.closed && this.activeSocket === ws) this.handleIncomingFrame(ev.data);
    });
    ws.addEventListener("close", (ev) => this.handleSocketClosed(ws, ev));
    ws.addEventListener("error", () => undefined);
  }

  private handleSocketClosed(ws: WebSocketLike, ev: WebSocketCloseEventLike): void {
    if (this.activeSocket === ws) this.activeSocket = null;
    if (this.connected) {
      this.connected = false;
      this.options.onConnectionChange(false);
    }
    if (this.closed) return;
    if (ev.code === WS_CLOSE_DEVICE_REVOKED) {
      this.closed = true;
      this.options.onRevoked(ev.reason || "Device access has been revoked");
      return;
    }
    if (ev.code === WS_CLOSE_UPGRADE_REQUIRED) {
      this.closed = true;
      const minVer = parseWsUpgradeRequiredMinVersion(ev.reason);
      this.options.onUpgradeRequired?.(minVer, ev.reason || "Plugin upgrade required");
      return;
    }
    this.scheduleReconnect();
  }

  private handleIncomingFrame(rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawData);
    } catch {
      return;
    }
    const frame = safeParseWsServerFrame(parsedJson);
    if (frame.success) this.options.onVaultChanged(frame.value.vaultSeq);
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    const backoff = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * 2 ** Math.min(this.reconnectAttempt, 6),
    );
    this.reconnectAttempt += 1;
    const handle = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, backoff);
    handle.unref?.();
    this.reconnectTimer = handle;
  }
}
