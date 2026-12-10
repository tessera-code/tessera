// Picks the installer for each platform out of a GitHub Release, so the download page always
// links to the newest release. The file names come from apps/desktop/electron-builder.yml.

export const REPO = "tessera-code/tessera";
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

export type Platform = "windows" | "mac" | "linux";
export type Download = "windows" | "mac" | "appimage" | "deb";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

export interface Release {
  tag_name: string;
  html_url: string;
  published_at: string | null;
  assets: ReleaseAsset[];
}

const PATTERNS: Record<Download, RegExp> = {
  // One NSIS installer for x64 and arm64: Tessera-Setup-<version>.exe
  windows: /^Tessera-Setup-.+\.exe$/,
  // A universal disk image: Tessera-<version>-universal.dmg
  mac: /^Tessera-.+\.dmg$/,
  appimage: /^Tessera-.+\.AppImage$/,
  deb: /^Tessera-.+\.deb$/,
};

/** The installer for each download, where the release has one (block maps and update files are skipped). */
export function pickAssets(assets: readonly ReleaseAsset[]): Partial<Record<Download, ReleaseAsset>> {
  const picked: Partial<Record<Download, ReleaseAsset>> = {};
  for (const [download, pattern] of Object.entries(PATTERNS) as [Download, RegExp][]) {
    const asset = assets.find((a) => pattern.test(a.name));
    if (asset) picked[download] = asset;
  }
  return picked;
}

/** The visitor's platform from the browser's user agent, if it is one Tessera has installers for. */
export function detectPlatform(userAgent: string): Platform | undefined {
  // iPhones and iPads say "like Mac OS X", and Android says "Linux": neither can run the app.
  if (/iPhone|iPad|iPod|Android/i.test(userAgent)) return undefined;
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "mac";
  if (/Linux|X11|CrOS/i.test(userAgent)) return "linux";
  return undefined;
}

/** "84.2 MB" */
export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "v0.3.0" from a release-please tag such as "tessera-v0.3.0" or "v0.3.0". */
export function versionOf(tag: string): string {
  const match = /v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)$/.exec(tag);
  return match ? `v${match[1]}` : tag;
}
