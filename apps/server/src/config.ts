/**
 * Process configuration for the API server.
 * Optional `.env` files are loaded from the current working directory,
 * `apps/server/.env`, and the repository root. Existing environment
 * variables always win.
 */
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import "dotenv/config";

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(sourceDir, "..");
const repoRoot = path.resolve(serverDir, "../..");

dotenv.config({ path: path.join(serverDir, ".env"), quiet: true });
dotenv.config({ path: path.join(repoRoot, ".env"), quiet: true });

const DEV_ENCRYPTION_PASSPHRASE = "personal-assistant-dev-encryption-key";

let warnedSessionSecret = false;
let warnedEncryptionKey = false;
let ephemeralSessionSecret: string | undefined;

export interface ServerConfig {
  port: number;
  serverBaseUrl: string;
  appWebUrl: string;
  appScheme: string;
  /** Absolute path to the server data directory. */
  dataDir: string;
  /** Absolute path to the SQLite file, or `:memory:`. */
  dbPath: string;
  sessionSecret: string;
  /** 32-byte key for AES-256-GCM secret storage. */
  encryptionKey: Buffer;
  piProvider: string;
  piModel: string;
  /** Ollama server root, used when `piProvider` is `ollama`. */
  ollamaBaseUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  googleRedirectUri: string;
  playwrightHeadless: boolean;
  expoAccessToken?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = readPort(env.PORT);
  const serverBaseUrl = stripTrailingSlash(
    readString(env.SERVER_BASE_URL, `http://localhost:${port}`),
  );
  const appWebUrl = stripTrailingSlash(readString(env.APP_WEB_URL, "http://localhost:8081"));
  const dataDir = path.resolve(readString(env.DATA_DIR, "./data"));
  const expoAccessToken = readOptional(env.EXPO_ACCESS_TOKEN);

  const config: ServerConfig = {
    port,
    serverBaseUrl,
    appWebUrl,
    appScheme: readString(env.APP_SCHEME, "errand"),
    dataDir,
    dbPath: resolveDbPath(dataDir, env.DB_PATH),
    sessionSecret: readSessionSecret(env.SESSION_SECRET),
    encryptionKey: readEncryptionKey(env.ENCRYPTION_KEY),
    piProvider: normalizeProvider(readString(env.PI_PROVIDER, "anthropic")),
    piModel: readString(env.PI_MODEL, "claude-sonnet-4-6"),
    ollamaBaseUrl: readHttpUrl(env.OLLAMA_BASE_URL, "http://127.0.0.1:11434", "OLLAMA_BASE_URL"),
    googleClientId: readString(env.GOOGLE_CLIENT_ID, ""),
    googleClientSecret: readString(env.GOOGLE_CLIENT_SECRET, ""),
    googleRedirectUri: readString(
      env.GOOGLE_REDIRECT_URI,
      `${serverBaseUrl}/api/google/callback`,
    ),
    playwrightHeadless: readBoolean(env.PLAYWRIGHT_HEADLESS, true),
  };

  if (expoAccessToken !== undefined) {
    config.expoAccessToken = expoAccessToken;
  }

  return config;
}

function readString(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  return trimmed === "" ? fallback : trimmed;
}

function normalizeProvider(value: string): string {
  return value.toLowerCase() === "ollama" ? "ollama" : value;
}

function readHttpUrl(value: string | undefined, fallback: string, name: string): string {
  const raw = stripTrailingSlash(readString(value, fallback));
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must be an absolute http(s) URL.`);
  }
  return raw;
}

function readOptional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readPort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 3001;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${value}". Expected an integer from 1 to 65535.`);
  }
  return port;
}

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  throw new Error(`Invalid boolean value "${value}".`);
}

function resolveDbPath(dataDir: string, raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === ":memory:") return ":memory:";
  if (trimmed === "") return path.join(dataDir, "assistant.db");
  return path.resolve(trimmed);
}

function readSessionSecret(value: string | undefined): string {
  const configured = readOptional(value);
  if (configured !== undefined) return configured;
  if (!ephemeralSessionSecret) {
    ephemeralSessionSecret = randomBytes(32).toString("base64url");
  }
  if (!warnedSessionSecret) {
    warnedSessionSecret = true;
    console.warn(
      "[config] SESSION_SECRET is not set. Using an ephemeral development secret; sessions will not survive a restart.",
    );
  }
  return ephemeralSessionSecret;
}

function readEncryptionKey(value: string | undefined): Buffer {
  const configured = readOptional(value);
  if (configured === undefined) {
    if (!warnedEncryptionKey) {
      warnedEncryptionKey = true;
      console.warn(
        "[config] ENCRYPTION_KEY is not set. Using a sha256-derived development key. Set a 64-character hex ENCRYPTION_KEY before storing real secrets.",
      );
    }
    return createHash("sha256").update(DEV_ENCRYPTION_PASSPHRASE).digest();
  }

  const hex = configured.startsWith("0x") || configured.startsWith("0X") ? configured.slice(2) : configured;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("ENCRYPTION_KEY must be a 64-character hex string (32 bytes).");
  }
  return Buffer.from(hex, "hex");
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}
