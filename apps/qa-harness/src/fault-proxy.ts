import http from "node:http";
import type net from "node:net";
import {
  createHoldGateRule,
  extractIdempotencyHeader,
  forwardHttpToUpstream,
  forwardWsUpgrade,
  matchesRequestFilter,
  type PeerProxyRuntime,
  readIncomingBody,
  sendInjectedFailureResponse,
  trackSocket,
} from "./fault-proxy-forwarding.js";
import type {
  InternalDropCommitRule,
  InternalHoldRule,
  InternalHttpFailureRule,
  ProxiedRequestRecord,
  QaFaultProxy,
  StartFaultProxyOptions,
} from "./fault-proxy-types.js";
import type { PeerKind } from "./peer-types.js";

export type {
  DropAfterUpstreamCommitRuleOptions,
  FaultHttpStatus,
  HeldRequestGate,
  HoldRequestsMatchingOptions,
  InjectHttpFailureRuleOptions,
  ProxiedFaultAction,
  ProxiedRequestRecord,
  QaFaultProxy,
  StartFaultProxyOptions,
} from "./fault-proxy-types.js";

const MAX_RECORDED_REQUESTS = 250;

interface ProxyEngineState {
  readonly upstreamUrl: URL;
  readonly peers: Record<PeerKind, PeerProxyRuntime>;
  readonly holdRules: InternalHoldRule[];
  readonly failureRules: InternalHttpFailureRule[];
  readonly dropRules: InternalDropCommitRule[];
  readonly recorded: ProxiedRequestRecord[];
}

function pushRecorded(state: ProxyEngineState, item: ProxiedRequestRecord): void {
  state.recorded.push(item);
  if (state.recorded.length > MAX_RECORDED_REQUESTS) state.recorded.shift();
}

async function applyMatchingHoldIfAny(params: {
  readonly state: ProxyEngineState;
  readonly runtime: PeerProxyRuntime;
  readonly req: http.IncomingMessage;
  readonly info: { readonly peer: PeerKind; readonly method: string; readonly path: string };
  readonly idempotencyKey: string | null;
  readonly isClientClosed: () => boolean;
}): Promise<boolean> {
  const { state, runtime, req, info, idempotencyKey, isClientClosed } = params;
  const holdRule = state.holdRules.find((r) => !r.released && matchesRequestFilter(info, r));
  if (!holdRule) return false;
  holdRule.heldCount += 1;
  holdRule.notifyHeld();
  await holdRule.gatePromise;
  if (!isClientClosed() && !req.socket.destroyed && !runtime.offline) return false;
  req.socket.destroy();
  pushRecorded(state, {
    ...info,
    status: null,
    idempotencyKey,
    action: "aborted_while_held",
    upstreamReplayed: false,
  });
  return true;
}

async function dispatchProxiedHttpAction(params: {
  readonly state: ProxyEngineState;
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly body: Buffer<ArrayBuffer>;
  readonly info: { readonly peer: PeerKind; readonly method: string; readonly path: string };
  readonly idempotencyKey: string | null;
}): Promise<void> {
  const { state, req, res, body, info, idempotencyKey } = params;
  const failRule = state.failureRules.find((r) => r.remaining > 0 && matchesRequestFilter(info, r));
  if (failRule) {
    failRule.remaining -= 1;
    failRule.triggeredCount += 1;
    sendInjectedFailureResponse(req, res, failRule);
    pushRecorded(state, {
      ...info,
      status: failRule.status,
      idempotencyKey,
      action: "injected_http_failure",
      upstreamReplayed: false,
    });
    return;
  }

  const fwd = await forwardHttpToUpstream({
    upstreamBaseUrl: state.upstreamUrl,
    req,
    res,
    body,
    shouldDropCommittedResponse: () => {
      const dropRule = state.dropRules.find(
        (r) => r.remaining > 0 && matchesRequestFilter(info, r),
      );
      if (!dropRule) return false;
      dropRule.remaining -= 1;
      dropRule.triggeredCount += 1;
      return true;
    },
  });
  pushRecorded(state, {
    ...info,
    status: fwd.status,
    idempotencyKey,
    action: fwd.dropped ? "dropped_after_commit" : "forwarded",
    upstreamReplayed: fwd.upstreamReplayed,
  });
}

async function handlePeerHttpRequest(
  state: ProxyEngineState,
  peer: PeerKind,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const runtime = state.peers[peer];
  if (runtime.offline) {
    req.socket.destroy();
    return;
  }
  let clientClosed = false;
  const onSocketClose = () => {
    clientClosed = true;
  };
  req.socket.once("close", onSocketClose);
  try {
    const method = (req.method ?? "GET").toUpperCase();
    const reqPath = new URL(req.url ?? "/", "http://proxy.local").pathname;
    const idempotencyKey = extractIdempotencyHeader(req);
    const body = await readIncomingBody(req);
    const info = { peer, method, path: reqPath };

    const aborted = await applyMatchingHoldIfAny({
      state,
      runtime,
      req,
      info,
      idempotencyKey,
      isClientClosed: () => clientClosed,
    });
    if (aborted) return;
    await dispatchProxiedHttpAction({ state, req, res, body, info, idempotencyKey });
  } finally {
    req.socket.removeListener("close", onSocketClose);
  }
}

function listenPeerServer(
  state: ProxyEngineState,
  peer: PeerKind,
  bindHost: string,
): Promise<{ readonly server: http.Server; readonly port: number }> {
  return new Promise((resolve, reject) => {
    const runtime = state.peers[peer];
    const server = http.createServer((req, res) => {
      void handlePeerHttpRequest(state, peer, req, res).catch(() => req.socket.destroy());
    });
    server.on("connection", (socket) => trackSocket(runtime, socket));
    server.on("upgrade", (req, socket, head) => {
      forwardWsUpgrade({
        runtime,
        upstreamUrl: state.upstreamUrl,
        req,
        clientSocket: socket as net.Socket,
        head,
      });
    });
    server.once("error", reject);
    server.listen(0, bindHost, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to resolve FaultProxy TCP port")));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function setProxyPeerOffline(state: ProxyEngineState, peer: PeerKind, offline: boolean): void {
  const runtime = state.peers[peer];
  runtime.offline = offline;
  if (offline) {
    for (const sock of [...runtime.sockets]) sock.destroy();
    runtime.sockets.clear();
  }
}

function clearProxyRules(state: ProxyEngineState): void {
  for (const r of state.holdRules) r.openGate();
  state.holdRules.length = 0;
  state.failureRules.length = 0;
  state.dropRules.length = 0;
}

function buildFaultProxyHandle(params: {
  readonly upstreamUrl: string;
  readonly state: ProxyEngineState;
  readonly macSrv: { readonly server: http.Server; readonly port: number };
  readonly linuxSrv: { readonly server: http.Server; readonly port: number };
}): QaFaultProxy {
  const { upstreamUrl, state, macSrv, linuxSrv } = params;
  let closed = false;
  return {
    upstreamUrl,
    macosPort: macSrv.port,
    linuxPort: linuxSrv.port,
    macosServerUrl: `http://127.0.0.1:${macSrv.port}`,
    linuxDockerServerUrl: `http://host.docker.internal:${linuxSrv.port}`,
    linuxLoopbackUrl: `http://127.0.0.1:${linuxSrv.port}`,
    setPeerOffline: (peer, offline) => setProxyPeerOffline(state, peer, offline),
    isPeerOffline: (peer) => state.peers[peer].offline,
    injectHttpFailure: (opts) => {
      const entry = { ...opts, remaining: opts.remainingCount ?? 1, triggeredCount: 0 };
      state.failureRules.push(entry);
      return { getTriggeredCount: () => entry.triggeredCount };
    },
    dropResponseAfterUpstreamCommit: (opts) => {
      const entry = { ...opts, remaining: opts.remainingCount ?? 1, triggeredCount: 0 };
      state.dropRules.push(entry);
      return { getTriggeredCount: () => entry.triggeredCount };
    },
    holdRequestsMatching: (opts) => {
      const { rule, gate } = createHoldGateRule(opts);
      state.holdRules.push(rule);
      return gate;
    },
    getRecordedRequests: () => [...state.recorded],
    clearRecordedRequests: () => {
      state.recorded.length = 0;
    },
    clearRules: () => clearProxyRules(state),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearProxyRules(state);
      setProxyPeerOffline(state, "macos", true);
      setProxyPeerOffline(state, "linux-docker", true);
      await Promise.all([
        new Promise<void>((r) => macSrv.server.close(() => r())),
        new Promise<void>((r) => linuxSrv.server.close(() => r())),
      ]);
    },
  };
}

export async function startFaultProxy(options: StartFaultProxyOptions): Promise<QaFaultProxy> {
  const bindHost = options.bindHost ?? "127.0.0.1";
  const state: ProxyEngineState = {
    upstreamUrl: new URL(options.upstreamUrl),
    peers: {
      macos: { offline: false, sockets: new Set() },
      "linux-docker": { offline: false, sockets: new Set() },
    },
    holdRules: [],
    failureRules: [],
    dropRules: [],
    recorded: [],
  };
  const [macRes, linuxRes] = await Promise.allSettled([
    listenPeerServer(state, "macos", bindHost),
    listenPeerServer(state, "linux-docker", bindHost),
  ]);
  if (macRes.status === "fulfilled" && linuxRes.status === "fulfilled") {
    return buildFaultProxyHandle({
      upstreamUrl: options.upstreamUrl,
      state,
      macSrv: macRes.value,
      linuxSrv: linuxRes.value,
    });
  }
  if (macRes.status === "fulfilled") {
    setProxyPeerOffline(state, "macos", true);
    await new Promise<void>((r) => macRes.value.server.close(() => r()));
  }
  if (linuxRes.status === "fulfilled") {
    setProxyPeerOffline(state, "linux-docker", true);
    await new Promise<void>((r) => linuxRes.value.server.close(() => r()));
  }
  throw macRes.status === "rejected" ? macRes.reason : (linuxRes as PromiseRejectedResult).reason;
}
