import { describe, expect, it } from "vitest";
import {
  detectCaseCollisions,
  findCaseCollisionWithExisting,
  isExcludedVaultPath,
  normalizeVaultPath,
  VaultPathPolicyError,
  validateVaultPath,
} from "../src/index.js";

describe("@ocs/sync-core path-policy", () => {
  it("normalizes NFD APFS paths and NFC Linux ext4 paths to identical NFC POSIX strings", () => {
    const apfsNfd = "Cafe\u0301/U\u0308berblick.md";
    const linuxNfc = "Caf\u00e9/\u00dcberblick.md";
    expect(apfsNfd).not.toBe(linuxNfc);

    expect(normalizeVaultPath(apfsNfd)).toBe(linuxNfc);
    expect(normalizeVaultPath(linuxNfc)).toBe(linuxNfc);
    expect(validateVaultPath(apfsNfd)).toEqual({
      valid: true,
      normalizedPath: linuxNfc,
      canonicalKey: "caf\u00e9/\u00fcberblick.md",
      excluded: false,
    });
  });

  it("excludes .obsidian/**, .trash/**, .DS_Store, and custom configDir while rejecting traversal inside them", () => {
    expect(isExcludedVaultPath(".obsidian/plugins/cloudflare-vault-sync/data.json")).toBe(true);
    expect(isExcludedVaultPath(".OBSIDIAN/app.json")).toBe(true);
    expect(isExcludedVaultPath(".trash/Old Note.md")).toBe(true);
    expect(isExcludedVaultPath(".DS_Store")).toBe(true);
    expect(isExcludedVaultPath("Attachments/.DS_Store")).toBe(true);
    expect(
      isExcludedVaultPath(".custom-cfg/workspace.json", { customConfigDir: ".custom-cfg" }),
    ).toBe(true);

    expect(() => normalizeVaultPath(".obsidian/app.json")).toThrow(VaultPathPolicyError);
    expect(validateVaultPath(".obsidian/../Secret.md")).toMatchObject({
      valid: false,
      reason: "path_traversal",
    });
  });

  it("rejects traversal, slashes, control chars, Windows-illegal chars, trailing dot/space, and reserved device names", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["", "empty_path"],
      ["/Notes/A.md", "leading_slash"],
      ["Notes/", "trailing_slash"],
      ["Notes//A.md", "empty_segment"],
      ["../Outside.md", "path_traversal"],
      ["Notes/./A.md", "path_traversal"],
      ["Notes/Bad\u0000Name.md", "control_character"],
      ["Notes/Bad\u007fName.md", "control_character"],
      ["Notes/What?.md", "illegal_character"],
      ["Notes/A:B.md", "illegal_character"],
      ["Notes\\Backslash.md", "illegal_character"],
      ["Notes/Pipe|Name.md", "illegal_character"],
      ["Notes/TrailingDot./A.md", "trailing_dot_or_space"],
      ["Notes/TrailingSpace ", "trailing_dot_or_space"],
      ["CON", "reserved_device_name"],
      ["Notes/con.md", "reserved_device_name"],
      ["Notes/NUL.txt.bak", "reserved_device_name"],
      ["COM1/file.md", "reserved_device_name"],
      ["Notes/lpt9.png", "reserved_device_name"],
      [`Notes/${"a".repeat(260)}.md`, "segment_too_long"],
    ];

    for (const [badPath, expectedReason] of cases) {
      const res = validateVaultPath(badPath);
      expect(res, `Expected "${badPath}" to fail with ${expectedReason}`).toMatchObject({
        valid: false,
        reason: expectedReason,
      });
    }

    // Legitimate names starting with CON/COM that are not exact reserved stems are allowed
    expect(normalizeVaultPath("Notes/CONFERENCE.md")).toBe("Notes/CONFERENCE.md");
    expect(normalizeVaultPath("Notes/COM10.md")).toBe("Notes/COM10.md");
  });

  it("detects case-insensitive and NFC/NFD raw collisions deterministically", () => {
    const collisions = detectCaseCollisions([
      "Notes/Valid.md",
      "notes/readme.md",
      "Notes/Readme.md",
      "Cafe\u0301.md",
      "Caf\u00e9.md",
      ".obsidian/workspace.json",
    ]);

    expect(collisions).toEqual([
      {
        canonicalKey: "caf\u00e9.md",
        paths: ["Cafe\u0301.md", "Caf\u00e9.md"],
      },
      {
        canonicalKey: "notes/readme.md",
        paths: ["Notes/Readme.md", "notes/readme.md"],
      },
    ]);

    expect(findCaseCollisionWithExisting("notes/readme.md", ["Notes/Readme.md", "Other.md"])).toBe(
      "Notes/Readme.md",
    );
    expect(findCaseCollisionWithExisting("Notes/Readme.md", ["Notes/Readme.md"])).toBeNull();
  });
});
