import type { WireRevisionRecord } from "@ocs/protocol";
import type { PreservedConflictRecord } from "./conflict/conflict-namer.js";
import type { PendingJournalEntry } from "./journal/journal-types.js";

export interface SecretStore {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

export interface HttpTransportRequest {
  readonly method: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
}

export interface HttpTransportHeadersLike {
  get(name: string): string | null;
}

export interface HttpTransportResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: HttpTransportHeadersLike;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export type HttpTransport = (
  url: string,
  init?: HttpTransportRequest,
) => Promise<HttpTransportResponse>;

export interface VaultFileStat {
  readonly size: number;
  readonly mtime: number;
  readonly ctime: number;
}

export interface VaultWriteOptions {
  readonly mtime?: number;
  readonly ctime?: number;
}

export interface VaultStorage {
  listFiles(): Promise<readonly string[]>;
  stat(path: string): Promise<VaultFileStat | null>;
  readBinary(path: string): Promise<Uint8Array<ArrayBuffer>>;
  writeBinary(
    path: string,
    data: Uint8Array<ArrayBuffer>,
    options?: VaultWriteOptions,
  ): Promise<void>;
  remove(path: string): Promise<void>;
  rename?(oldPath: string, newPath: string): Promise<void>;
}

export interface TrackedFileState {
  readonly path: string;
  readonly fileId: string;
  readonly fileRev: number;
  readonly plainSha256: string;
  readonly plainSize: number;
  readonly blobId: string;
  readonly cipherSha256: string;
  readonly cipherSize: number;
  readonly blobFileId: string;
  readonly blobRev: number;
  readonly mtime: number;
  readonly ctime: number;
}

export interface SyncStateSnapshot {
  readonly stateSchemaVersion?: number;
  readonly vaultId?: string;
  readonly lastSyncedSeq: number;
  readonly filesByPath: Readonly<Record<string, TrackedFileState>>;
  readonly fileRevsById: Readonly<Record<string, number>>;
  readonly pendingRemoteRecords?: Readonly<Record<string, WireRevisionRecord>>;
  readonly deferredRemoteRecords?: Readonly<Record<string, WireRevisionRecord>>;
  readonly pendingJournalEntries?: readonly PendingJournalEntry[];
  readonly preservedConflictCount?: number;
  readonly recentConflicts?: readonly PreservedConflictRecord[];
  readonly pausedInboundDeleteIds?: readonly string[];
  readonly outboundBulkDeletePaused?: boolean;
}

export interface SyncStateStore {
  load(): Promise<SyncStateSnapshot>;
  save(snapshot: SyncStateSnapshot): Promise<void>;
}

export interface Clock {
  now(): number;
}
