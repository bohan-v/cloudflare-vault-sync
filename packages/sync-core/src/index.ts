import { isSupportedProtocolVersion, PROTOCOL_VERSION, type ProtocolVersion } from "@ocs/protocol";

export interface SyncRuntimeMetadata {
  readonly protocolVersion: ProtocolVersion;
}

export function getSyncRuntimeMetadata(): SyncRuntimeMetadata {
  return {
    protocolVersion: PROTOCOL_VERSION,
  };
}

export function isCompatibleServerProtocol(
  serverVersion: unknown,
): serverVersion is ProtocolVersion {
  return isSupportedProtocolVersion(serverVersion);
}
