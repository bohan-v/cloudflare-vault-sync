import { type HandshakeResponse, PROTOCOL_VERSION } from "@ocs/protocol";
import { type HttpTransport, negotiateHandshake } from "@ocs/sync-core";
import type { ConnectionState } from "./diagnostics.js";

function formatIncompatibleReason(res: HandshakeResponse): string {
  if (res.compatible) {
    return "";
  }
  return res.reason === "client_upgrade_required"
    ? `Plugin upgrade required (minimum client format v${res.minClientFormatVersion}).`
    : `Server protocol range v${res.supportedProtocolRange.min}..v${res.supportedProtocolRange.max} is incompatible with client protocol v${PROTOCOL_VERSION}.`;
}

export interface ConnectionProbeOptions {
  readonly clientPluginVersion: string;
  readonly clientFormatVersion?: number;
  readonly getClientFormatVersion?: () => number | undefined;
  readonly transport?: HttpTransport;
  readonly onStateUpdated: (
    state: ConnectionState,
    probeError: string | null,
    handshake: HandshakeResponse | null,
  ) => void;
}

export class ConnectionProbeCoordinator {
  private readonly opts: ConnectionProbeOptions;
  private connectionState: ConnectionState = "unconfigured";
  private lastHandshake: HandshakeResponse | null = null;
  private probeError: string | null = null;
  private probeSeq = 0;
  private activeController: AbortController | null = null;
  private stopped = false;

  constructor(options: ConnectionProbeOptions) {
    this.opts = options;
  }

  getState(): {
    readonly connectionState: ConnectionState;
    readonly lastHandshake: HandshakeResponse | null;
    readonly probeError: string | null;
  } {
    return {
      connectionState: this.connectionState,
      lastHandshake: this.lastHandshake,
      probeError: this.probeError,
    };
  }

  resetOnLoad(): void {
    this.stopped = false;
  }

  stop(): void {
    this.stopped = true;
    this.probeSeq += 1;
    this.activeController?.abort();
    this.activeController = null;
  }

  async probe(serverUrlRaw: string, vaultIdRaw: string): Promise<void> {
    const seq = ++this.probeSeq;
    this.activeController?.abort();
    this.activeController = null;

    const serverUrl = serverUrlRaw.trim();
    const vaultId = vaultIdRaw.trim();
    if (serverUrl.length === 0) {
      this.applyOutcome("unconfigured", null, null);
      return;
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.applyOutcome("probing", this.lastHandshake, null);

    const effectiveFormatVersion =
      this.opts.getClientFormatVersion?.() ?? this.opts.clientFormatVersion;
    const result = await negotiateHandshake({
      serverUrl,
      clientPluginVersion: this.opts.clientPluginVersion,
      ...(effectiveFormatVersion !== undefined
        ? { clientFormatVersion: effectiveFormatVersion }
        : {}),
      ...(vaultId.length > 0 ? { vaultId } : {}),
      ...(this.opts.transport ? { transport: this.opts.transport } : {}),
      signal: controller.signal,
    });
    if (this.stopped || seq !== this.probeSeq) {
      return;
    }
    this.activeController = null;

    if (result.status === "compatible") {
      this.applyOutcome("ready", result.response, null);
    } else if (result.status === "incompatible") {
      this.applyOutcome("incompatible", result.response, formatIncompatibleReason(result.response));
    } else {
      this.applyOutcome("error", null, result.message);
    }
  }

  private applyOutcome(
    state: ConnectionState,
    handshake: HandshakeResponse | null,
    probeError: string | null,
  ): void {
    this.connectionState = state;
    this.lastHandshake = handshake;
    this.probeError = probeError;
    this.opts.onStateUpdated(state, probeError, handshake);
  }
}
