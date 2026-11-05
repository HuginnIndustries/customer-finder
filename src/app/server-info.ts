// A06 D065 app/server-info — `<data dir>/server.json`, the running server's discovery file (spec-R158): written by
// `serve` at start (0600, atomically: a temp file renamed into place) and removed on exit. A06 adds the agent block
// `{token, rpc, version}`: the per-launch bearer token of the agent route, the route's protocol version and the app
// version. Only the same OS user can read it (0600 inside the 0700 data directory). The MCP process reads it (through
// this helper — the shells never import each other or an adapter) to decide whether a write is routed to `serve`.
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataPaths } from "./paths.js";

/** The agent block of `server.json` (A06 §3.1). */
export interface ServerAgentInfo {
  /** 256-bit base64url bearer token of `POST /api/v1/agent/call`, minted per launch. */
  token: string;
  /** The agent route's protocol version. */
  rpc: number;
  /** The app version `serve` runs. */
  version: string;
}

export interface ServerInfo {
  pid: number;
  port: number;
  launchUrl: string;
  startedAt: string;
  agent?: ServerAgentInfo;
}

const TOKEN = /^[A-Za-z0-9_-]{16,512}$/;

function agentOf(v: unknown): ServerAgentInfo | undefined {
  if (v === null || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.token !== "string" || !TOKEN.test(o.token)) return undefined;
  if (typeof o.rpc !== "number" || !Number.isInteger(o.rpc)) return undefined;
  if (typeof o.version !== "string" || o.version.length === 0 || o.version.length > 100) return undefined;
  return { token: o.token, rpc: o.rpc, version: o.version };
}

/** `server.json` of `dataDir`, or null when it is missing or unreadable (nothing is created). */
export function readServerInfo(dataDir: string): ServerInfo | null {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(dataPaths(path.resolve(dataDir)).serverJson, "utf8"));
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid <= 0) return null;
  if (typeof o.port !== "number" || !Number.isInteger(o.port) || o.port < 1 || o.port > 65_535) return null;
  const agent = agentOf(o.agent);
  return {
    pid: o.pid,
    port: o.port,
    launchUrl: typeof o.launchUrl === "string" ? o.launchUrl : "",
    startedAt: typeof o.startedAt === "string" ? o.startedAt : "",
    ...(agent ? { agent } : {}),
  };
}

/** Writes `server.json` atomically with mode 0600 (spec-R158). */
export function writeServerInfo(file: string, info: ServerInfo): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Removes `server.json` (shutdown, spec-R159). */
export function removeServerInfo(file: string): void {
  rmSync(file, { force: true });
}
