import { getSyncRuntimeMetadata, type SyncRuntimeMetadata } from "@ocs/sync-core";
import { Plugin } from "obsidian";

export const PLUGIN_ID = "obsidian-cloud-sync";

export default class ObsidianCloudSyncPlugin extends Plugin {
  private runtimeMetadata: SyncRuntimeMetadata | null = null;

  override onload(): void {
    this.runtimeMetadata = getSyncRuntimeMetadata();
  }

  override onunload(): void {
    this.runtimeMetadata = null;
  }

  getRuntimeMetadata(): SyncRuntimeMetadata | null {
    return this.runtimeMetadata;
  }
}
