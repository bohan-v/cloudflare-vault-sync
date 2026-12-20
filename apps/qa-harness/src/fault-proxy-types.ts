import type { PeerKind } from "./peer-types.js";

export type FaultHttpStatus = 429 | 500 | 507;

export type ProxiedFaultAction =
  "forwarded" | "injected_http_failure" | "dropped_after_commit" | "aborted_while_held";

export interface InjectHttpFailureRuleOptions {
  readonly peer?: PeerKind;
  readonly method?: string;
  readonly pathPattern: string | RegExp;
  readonly status: FaultHttpStatus;
  readonly errorCode?: string;
  readonly message?: string;
  readonly remainingCount?: number;
}

export interface DropAfterUpstreamCommitRuleOptions {
  readonly peer?: PeerKind;
  readonly method?: string;
  readonly pathPattern: string | RegExp;
  readonly remainingCount?: number;
}

export interface HoldRequestsMatchingOptions {
  readonly peer?: PeerKind;
  readonly method?: string;
  readonly pathPattern: string | RegExp;
}

export interface HeldRequestGate {
  waitUntilHeld(timeoutMs?: number): Promise<void>;
  release(): void;
  getHeldCount(): number;
}

export interface ProxiedRequestRecord {
  readonly peer: PeerKind;
  readonly method: string;
  readonly path: string;
  readonly status: number | null;
  readonly idempotencyKey: string | null;
  readonly action: ProxiedFaultAction;
  readonly upstreamReplayed: boolean;
}

export interface StartFaultProxyOptions {
  readonly upstreamUrl: string;
  readonly bindHost?: string;
}

export interface QaFaultProxy {
  readonly upstreamUrl: string;
  readonly macosPort: number;
  readonly linuxPort: number;
  readonly macosServerUrl: string;
  readonly linuxDockerServerUrl: string;
  readonly linuxLoopbackUrl: string;
  setPeerOffline(peer: PeerKind, offline: boolean): void;
  isPeerOffline(peer: PeerKind): boolean;
  injectHttpFailure(options: InjectHttpFailureRuleOptions): { getTriggeredCount(): number };
  dropResponseAfterUpstreamCommit(options: DropAfterUpstreamCommitRuleOptions): {
    getTriggeredCount(): number;
  };
  holdRequestsMatching(options: HoldRequestsMatchingOptions): HeldRequestGate;
  getRecordedRequests(): readonly ProxiedRequestRecord[];
  clearRecordedRequests(): void;
  clearRules(): void;
  close(): Promise<void>;
}

export interface InternalHoldRule extends HoldRequestsMatchingOptions {
  released: boolean;
  heldCount: number;
  readonly gatePromise: Promise<void>;
  readonly notifyHeld: () => void;
  readonly openGate: () => void;
}

export interface InternalHttpFailureRule extends InjectHttpFailureRuleOptions {
  remaining: number;
  triggeredCount: number;
}

export interface InternalDropCommitRule extends DropAfterUpstreamCommitRuleOptions {
  remaining: number;
  triggeredCount: number;
}
