import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PROTOCOL_VERSION } from "@ocs/protocol";
import type { App, PluginManifest } from "obsidian";
import { describe, expect, it } from "vitest";
import manifest from "../manifest.json" with { type: "json" };
import { buildPlugin } from "../scripts/build.mjs";
import ObsidianCloudSyncPlugin, { PLUGIN_ID } from "../src/main.js";

describe("obsidian-cloud-sync plugin", () => {
  it("declares cross-platform mobile-safe manifest metadata", () => {
    expect(manifest.id).toBe(PLUGIN_ID);
    expect(manifest.isDesktopOnly).toBe(false);
  });

  it("initializes and clears runtime metadata across plugin lifecycle", () => {
    const fakeApp = {} as App;
    const pluginManifest: PluginManifest = manifest;
    const plugin = new ObsidianCloudSyncPlugin(fakeApp, pluginManifest);

    expect(plugin.getRuntimeMetadata()).toBeNull();

    plugin.onload();
    expect(plugin.getRuntimeMetadata()).toEqual({
      protocolVersion: PROTOCOL_VERSION,
    });

    plugin.onunload();
    expect(plugin.getRuntimeMetadata()).toBeNull();
  });

  it("bundles dist/main.js as CommonJS with obsidian externalized", async () => {
    const tempDist = await mkdtemp(path.join(tmpdir(), "ocs-plugin-build-"));
    try {
      const { outfile } = await buildPlugin({ distDir: tempDist });
      const bundleText = await readFile(outfile, "utf8");
      expect(bundleText).toContain('require("obsidian")');
      expect(bundleText).toContain("module.exports");
    } finally {
      await rm(tempDist, { recursive: true, force: true });
    }
  });
});
