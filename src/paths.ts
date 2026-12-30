import { mkdirSync, existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";

export interface NestPaths {
  home: string;
  dbPath: string;
  harnessesPath: string;
  hostsPath: string;
  environmentsPath: string;
  adminTokenPath: string;
  mcpTokenPath: string;
  tokensDir: string;
  casDir: string;
  workspacesDir: string;
  pidPath: string;
  logPath: string;
  mcpPidPath: string;
  mcpLogPath: string;
}

export function resolveNestHome(): string {
  return process.env.NEST_HOME || join(homedir(), ".local", "share", "nest");
}

export function computeNestPaths(customHome?: string): NestPaths {
  const home = customHome || resolveNestHome();
  const tokensDir = join(home, "tokens");
  const casDir = join(home, "cas");
  return {
    home,
    dbPath: process.env.NEST_DB || join(home, "nest.sqlite"),
    harnessesPath: process.env.NEST_HARNESSES || join(home, "harnesses.json"),
    hostsPath: process.env.NEST_HOSTS || join(home, "hosts.json"),
    environmentsPath: process.env.NEST_ENVIRONMENTS || join(home, "environments.json"),
    adminTokenPath: join(home, "admin.token"),
    mcpTokenPath: join(home, "mcp.token"),
    tokensDir,
    casDir,
    workspacesDir: join(home, "workspaces"),
    pidPath: join(home, "nestd.pid"),
    logPath: join(home, "nestd.log"),
    mcpPidPath: join(home, "nest-mcp.pid"),
    mcpLogPath: join(home, "nest-mcp.log"),
  };
}

export function getNestPaths(customHome?: string): NestPaths {
  const paths = computeNestPaths(customHome);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  mkdirSync(paths.tokensDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.casDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.workspacesDir, { recursive: true, mode: 0o700 });
  return paths;
}

export function ensureAdminToken(paths: NestPaths): string {
  if (process.env.NEST_ADMIN_TOKEN) return process.env.NEST_ADMIN_TOKEN.trim();
  if (existsSync(paths.adminTokenPath)) {
    const existing = readFileSync(paths.adminTokenPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const token = randomBytes(24).toString("hex");
  writeFileSync(paths.adminTokenPath, token + "\n", { mode: 0o600 });
  try {
    chmodSync(paths.adminTokenPath, 0o600);
  } catch {}
  return token;
}

export function ensureMcpToken(paths: NestPaths): string {
  if (process.env.NEST_MCP_TOKEN) return process.env.NEST_MCP_TOKEN.trim();
  if (existsSync(paths.mcpTokenPath)) {
    const existing = readFileSync(paths.mcpTokenPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const token = randomBytes(24).toString("hex");
  writeFileSync(paths.mcpTokenPath, token + "\n", { mode: 0o600 });
  try {
    chmodSync(paths.mcpTokenPath, 0o600);
  } catch {}
  return token;
}

export function saveSessionToken(paths: NestPaths, sessionId: string, token: string): string {
  const filePath = join(paths.tokensDir, `${sessionId}.token`);
  writeFileSync(filePath, token + "\n", { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {}
  return filePath;
}

export function loadLocalToken(sessionId?: string): string | null {
  if (process.env.NEST_TOKEN) return process.env.NEST_TOKEN.trim();
  if (process.env.NEST_SESSION_TOKEN) return process.env.NEST_SESSION_TOKEN.trim();
  if (process.env.NEST_TOKEN_FILE) {
    if (!existsSync(process.env.NEST_TOKEN_FILE)) return null;
    return readFileSync(process.env.NEST_TOKEN_FILE, "utf8").trim();
  }
  const paths = computeNestPaths();
  if (sessionId) {
    if (basename(sessionId) !== sessionId) throw new Error("Invalid session ID");
    const fp = join(paths.tokensDir, `${sessionId}.token`);
    if (existsSync(fp)) return readFileSync(fp, "utf8").trim();
    const tmpTok = `/tmp/.nest-session-${sessionId}.token`;
    if (existsSync(tmpTok)) return readFileSync(tmpTok, "utf8").trim();
    return null;
  }
  if (process.env.NEST_ADMIN_TOKEN) return process.env.NEST_ADMIN_TOKEN.trim();
  if (existsSync(paths.adminTokenPath)) {
    return readFileSync(paths.adminTokenPath, "utf8").trim();
  }
  return null;
}

export function getDefaultNestUrl(): string {
  if (process.env.NEST_URL) return process.env.NEST_URL.replace(/\/+$/, "");
  const host = process.env.NEST_CONNECT_HOST || "127.0.0.1";
  const port = process.env.NEST_PORT || "7431";
  return `http://${host}:${port}`;
}
