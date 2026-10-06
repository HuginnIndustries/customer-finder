// Data directory resolution (spec §Data directory, spec-R006).
// The pure resolver takes its inputs explicitly so it is testable on every OS; `defaultDataDir()` binds it to the
// running process.
import { homedir } from "node:os";
import path from "node:path";

export interface DataDirInputs {
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  home: string;
}

const APP_DIR = "customer-finder";

/**
 * `$CUSTOMER_FINDER_HOME`, else Linux `${XDG_DATA_HOME:-~/.local/share}/customer-finder`, macOS
 * `~/Library/Application Support/customer-finder`, Windows `%LOCALAPPDATA%\customer-finder` (never the roaming
 * profile, PH15).
 */
export function resolveDataDir({ env, platform, home }: DataDirInputs): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const override = env.CUSTOMER_FINDER_HOME?.trim();
  if (override) return p.resolve(override);
  switch (platform) {
    case "darwin":
      return p.join(home, "Library", "Application Support", APP_DIR);
    case "win32": {
      const local = env.LOCALAPPDATA?.trim() || p.join(home, "AppData", "Local");
      return p.join(local, APP_DIR);
    }
    default: {
      const xdg = env.XDG_DATA_HOME?.trim();
      // XDG requires an absolute path; a relative value is ignored per the XDG Base Directory spec.
      const base = xdg && p.isAbsolute(xdg) ? xdg : p.join(home, ".local", "share");
      return p.join(base, APP_DIR);
    }
  }
}

/** Files and sub-directories of the data directory (spec §Data directory). */
export interface DataPaths {
  root: string;
  database: string;
  logs: string;
  backups: string;
  instanceLock: string;
  serverJson: string;
  secretsJson: string;
  cache: string;
  imports: string;
  state: string;
  reclassifyPending: string;
}

export function dataPaths(root: string, platform: NodeJS.Platform = process.platform): DataPaths {
  const p = platform === "win32" ? path.win32 : path.posix;
  return {
    root,
    database: p.join(root, "customer-finder.db"),
    logs: p.join(root, "logs"),
    backups: p.join(root, "backups"),
    instanceLock: p.join(root, "instance.lock"),
    serverJson: p.join(root, "server.json"),
    secretsJson: p.join(root, "secrets.json"),
    cache: p.join(root, "cache"),
    imports: p.join(root, "imports"),
    state: p.join(root, "state"),
    reclassifyPending: p.join(root, "state", "reclassify-pending.json"),
  };
}

export function defaultDataDir(): string {
  return resolveDataDir({ env: process.env, platform: process.platform, home: homedir() });
}

/** The platform data directory ignoring `$CUSTOMER_FINDER_HOME` (the only one whose legacy keychain entries migrate, D047 F2). */
export function platformDefaultDataDir(): string {
  return resolveDataDir({
    env: { ...process.env, CUSTOMER_FINDER_HOME: undefined },
    platform: process.platform,
    home: homedir(),
  });
}
