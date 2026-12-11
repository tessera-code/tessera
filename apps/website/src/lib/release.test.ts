import { describe, expect, it } from "vitest";
import { detectPlatform, formatSize, pickAssets, versionOf, type ReleaseAsset } from "./release";

const asset = (name: string): ReleaseAsset => ({ name, browser_download_url: `https://example.test/${name}`, size: 1 });

describe("pickAssets", () => {
  it("finds each platform's installer and skips update files", () => {
    const assets = [
      "latest.yml",
      "latest-mac.yml",
      "latest-linux.yml",
      "Tessera-Setup-0.3.0.exe.blockmap",
      "Tessera-Setup-0.3.0.exe",
      "Tessera-0.3.0-universal.dmg.blockmap",
      "Tessera-0.3.0-universal.dmg",
      "Tessera-0.3.0-universal-mac.zip",
      "Tessera-0.3.0-x86_64.AppImage",
      "Tessera-0.3.0-amd64.deb",
    ].map(asset);
    const picked = pickAssets(assets);
    expect(picked.windows?.name).toBe("Tessera-Setup-0.3.0.exe");
    expect(picked.mac?.name).toBe("Tessera-0.3.0-universal.dmg");
    expect(picked.appimage?.name).toBe("Tessera-0.3.0-x86_64.AppImage");
    expect(picked.deb?.name).toBe("Tessera-0.3.0-amd64.deb");
  });

  it("leaves out platforms the release has no installer for", () => {
    expect(pickAssets([asset("Tessera-Setup-0.3.0.exe")])).toEqual({ windows: asset("Tessera-Setup-0.3.0.exe") });
    expect(pickAssets([])).toEqual({});
  });
});

describe("detectPlatform", () => {
  it("recognises desktop browsers", () => {
    expect(detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe("windows");
    expect(detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe("mac");
    expect(detectPlatform("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("linux");
  });

  it("ignores phones and tablets", () => {
    expect(detectPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBeUndefined();
    expect(detectPlatform("Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBeUndefined();
  });
});

describe("formatSize and versionOf", () => {
  it("formats sizes", () => {
    expect(formatSize(88_300_000)).toBe("84.2 MB");
    expect(formatSize(2048)).toBe("2 KB");
  });

  it("reads the version from release-please tags", () => {
    expect(versionOf("tessera-v0.3.0")).toBe("v0.3.0");
    expect(versionOf("v1.2.3")).toBe("v1.2.3");
    expect(versionOf("nightly")).toBe("nightly");
  });
});
