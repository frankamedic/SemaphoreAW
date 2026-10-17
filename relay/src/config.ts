import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/** Repo root (relay/src/../..). Relative paths in .env resolve against it, whatever the working directory. */
export const REPO_ROOT = resolve(import.meta.dir, "../..");
const fromRoot = (p: string) => (isAbsolute(p) ? p : resolve(REPO_ROOT, p));

export type ApnsConfig = {
  keyId: string;
  teamId: string;
  keyPath: string;
  topic: string;
};

export type Config = {
  host: string;
  port: number;
  adminPort: number;
  bearerToken: string;
  signalUrl: string;
  signalAccount: string | null;
  dataDir: string;
  apns: ApnsConfig | null;
  pushPreview: boolean;
  retentionDays: number;
  attachmentRetentionDays: number;
  healthcheckUrl: string | null;
  disconnectAlertMinutes: number;
  linkDeviceName: string;
  logLevel: "debug" | "info" | "warn" | "error";
  version: string;
};

function str(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return fallback;
  return v.trim();
}

function int(name: string, fallback: number): number {
  const v = str(name);
  if (v === undefined) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got "${v}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = str(name);
  if (v === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const bearerToken = overrides.bearerToken ?? str("RELAY_BEARER_TOKEN");
  if (!bearerToken || bearerToken.length < 32) {
    throw new Error("RELAY_BEARER_TOKEN is required and must be at least 32 characters (run scripts/install.sh to generate one)");
  }

  const dataDir = fromRoot(overrides.dataDir ?? str("DATA_DIR", "data")!);
  for (const sub of ["", "attachments", "outgoing", "thumbs", "logs"]) {
    const p = resolve(dataDir, sub);
    if (!existsSync(p)) mkdirSync(p, { recursive: true });
  }

  const keyId = str("APNS_KEY_ID");
  const teamId = str("APNS_TEAM_ID") ?? str("APPLE_TEAM_ID");
  const keyPath = str("APNS_KEY_PATH");
  const topic = str("APNS_TOPIC") ?? str("WATCH_BUNDLE_ID");
  let apns: ApnsConfig | null = null;
  if (keyId && teamId && keyPath && topic) {
    apns = { keyId, teamId, keyPath: fromRoot(keyPath), topic };
  }

  const cfg: Config = {
    host: str("RELAY_HOST", "127.0.0.1")!,
    port: int("RELAY_PORT", 8787),
    adminPort: int("ADMIN_PORT", 8788),
    bearerToken,
    signalUrl: (str("SIGNAL_CLI_URL", "http://127.0.0.1:8686")!).replace(/\/$/, ""),
    signalAccount: str("SIGNAL_ACCOUNT") ?? null,
    dataDir,
    apns,
    pushPreview: bool("PUSH_PREVIEW", true),
    retentionDays: int("RETENTION_DAYS", 90),
    attachmentRetentionDays: int("ATTACHMENT_RETENTION_DAYS", 30),
    healthcheckUrl: str("HEALTHCHECK_URL") ?? null,
    disconnectAlertMinutes: int("DISCONNECT_ALERT_MINUTES", 10),
    linkDeviceName: str("LINK_DEVICE_NAME", "Semaphore Watch")!,
    logLevel: (str("LOG_LEVEL", "info") as Config["logLevel"]),
    version: "1.0.0",
    ...overrides,
  };
  return cfg;
}
