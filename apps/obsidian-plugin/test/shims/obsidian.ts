import type { App, PluginManifest } from "obsidian";

export abstract class Plugin {
  readonly app: App;
  readonly manifest: PluginManifest;

  constructor(app: App, manifest: PluginManifest) {
    this.app = app;
    this.manifest = manifest;
  }

  onload(): Promise<void> | void {}

  onunload(): void {}
}
