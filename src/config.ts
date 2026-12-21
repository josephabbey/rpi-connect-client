import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { PishError } from "./errors.ts";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; -1 means a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
}

export interface Session {
  version: 1;
  savedAt: string;
  cookies: StoredCookie[];
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function configDir(): string {
  const override = process.env.PISH_CONFIG_DIR?.trim();
  if (override) return expandHome(override);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(homedir(), ".config"), "pish");
}

export function sessionPath(): string {
  return join(configDir(), "session.json");
}

export function profileDir(): string {
  return join(configDir(), "browser-profile");
}

export function connectBaseUrl(): string {
  const override = process.env.PISH_CONNECT_URL?.trim();
  return (override || "https://connect.raspberrypi.com").replace(/\/+$/, "");
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems that do not support chmod.
  }
}

export function ensureProfileDir(): string {
  const dir = profileDir();
  ensurePrivateDir(dir);
  return dir;
}

function sanitizeCookie(value: unknown): StoredCookie | null {
  if (!value || typeof value !== "object") return null;
  const c = value as Record<string, unknown>;
  if (typeof c.name !== "string" || typeof c.value !== "string") return null;
  if (typeof c.domain !== "string") return null;
  const expires =
    typeof c.expires === "number" && Number.isFinite(c.expires)
      ? c.expires
      : -1;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
    expires,
    httpOnly: c.httpOnly === true,
    secure: c.secure === true,
    ...(typeof c.sameSite === "string" ? { sameSite: c.sameSite } : {}),
  };
}

export function loadSession(): Session | null {
  const path = sessionPath();
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new PishError(
      `Could not read the saved session at ${path}.\nRun "pish signin" to sign in again.`,
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { cookies?: unknown }).cookies)
  ) {
    throw new PishError(
      `The saved session at ${path} is invalid.\nRun "pish signin" to sign in again.`,
    );
  }

  const raw = parsed as { cookies: unknown[]; savedAt?: unknown };
  const cookies: StoredCookie[] = [];
  for (const item of raw.cookies) {
    const cookie = sanitizeCookie(item);
    if (cookie) cookies.push(cookie);
  }
  if (cookies.length === 0) {
    throw new PishError(
      `The saved session at ${path} does not contain any cookies.\nRun "pish signin" to sign in again.`,
    );
  }

  return {
    version: 1,
    savedAt:
      typeof raw.savedAt === "string" ? raw.savedAt : new Date(0).toISOString(),
    cookies,
  };
}

export function saveSession(session: Session): void {
  const path = sessionPath();
  ensurePrivateDir(dirname(path));

  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const data = JSON.stringify(
    {
      version: 1,
      savedAt: session.savedAt,
      cookies: session.cookies,
    },
    null,
    2,
  );

  try {
    writeFileSync(tmp, data + "\n", { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Best effort.
    }
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best effort.
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure.
    }
    throw new PishError(
      `Could not save the session to ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function saveCookies(cookies: StoredCookie[]): void {
  saveSession({
    version: 1,
    savedAt: new Date().toISOString(),
    cookies,
  });
}

export function clearSession(options: { profile?: boolean } = {}): void {
  const path = sessionPath();
  if (existsSync(path)) rmSync(path, { force: true });
  if (options.profile) {
    rmSync(profileDir(), { recursive: true, force: true });
  }
}
