import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Cookie } from "playwright-core";
import { chromium } from "playwright-core";
import type { Session, StoredCookie } from "./config.ts";
import {
  loadSession,
  sessionPath,
  connectBaseUrl,
  ensureProfileDir,
  saveSession,
} from "./config.ts";
import { ConnectClient } from "./connect.ts";
import { CancelledError, errorMessage, PishError } from "./errors.ts";

export interface SignInOptions {
  browserPath?: string;
  /** How long to wait for the user to finish signing in. */
  timeoutMs?: number;
  onStatus?: (message: string) => void;
  /** Force re-signin even if valid session exists */
  force?: boolean;
}

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findPlaywrightChromium(): string | null {
  const cacheRoots: string[] = [];
  if (process.platform === "darwin") {
    cacheRoots.push(join(homedir(), "Library", "Caches", "ms-playwright"));
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) cacheRoots.push(join(localAppData, "ms-playwright"));
  } else {
    cacheRoots.push(
      process.env.XDG_CACHE_HOME
        ? join(process.env.XDG_CACHE_HOME, "ms-playwright")
        : join(homedir(), ".cache", "ms-playwright"),
    );
  }

  const relativeCandidates = [
    ["chrome-linux", "chrome"],
    ["chrome-linux64", "chrome"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-win", "chrome.exe"],
    ["chrome-win64", "chrome.exe"],
  ];

  for (const root of cacheRoots) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    entries.sort().reverse();
    for (const entry of entries) {
      if (!entry.startsWith("chromium-")) continue;
      for (const rel of relativeCandidates) {
        const candidate = join(root, entry, ...rel);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function findBrowser(explicitPath?: string): string {
  const override =
    explicitPath?.trim() ||
    process.env.PISH_BROWSER?.trim() ||
    process.env.CHROME_BIN?.trim();
  if (override) {
    if (override.includes("/") || override.includes("\\")) {
      if (isFile(override)) return override;
      throw new PishError(
        `Browser executable not found: ${override}\nSet PISH_BROWSER to a Chromium-based browser.`,
      );
    }
    const found = Bun.which(override);
    if (found) return found;
    throw new PishError(
      `Browser executable "${override}" was not found on PATH.\nSet PISH_BROWSER to a Chromium-based browser.`,
    );
  }

  const names = [
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "brave-browser",
    "microsoft-edge",
    "chrome",
  ];
  for (const name of names) {
    const found = Bun.which(name);
    if (found && isFile(found)) return found;
  }

  const absoluteCandidates: string[] = [];
  if (process.platform === "darwin") {
    absoluteCandidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );
  } else if (process.platform === "win32") {
    const programFiles = process.env.PROGRAMFILES ?? "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    absoluteCandidates.push(
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else {
    absoluteCandidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
      "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    );
  }

  for (const candidate of absoluteCandidates) {
    if (isFile(candidate)) return candidate;
  }

  const cached = findPlaywrightChromium();
  if (cached) return cached;

  throw new PishError(
    "No Chromium-based browser found.\nInstall Chromium or Google Chrome, or set PISH_BROWSER=/path/to/browser.",
  );
}

function cookieCoversConnect(domain: string, connectHost: string): boolean {
  const d = domain.replace(/^\./, "").toLowerCase();
  const host = connectHost.toLowerCase();
  return host === d || host.endsWith("." + d);
}

function toStoredCookie(cookie: Cookie): StoredCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    expires: typeof cookie.expires === "number" ? cookie.expires : -1,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface AutoRefreshOptions {
  browserPath?: string;
  onStatus?: (message: string) => void;
  timeoutMs?: number;
}

/**
 * Silently renew the Raspberry Pi Connect session using the Raspberry Pi ID
 * session kept in the persistent browser profile. This runs the same OAuth
 * round-trip as clicking "Sign in with Raspberry Pi ID" in a browser window,
 * but headlessly: if the ID session is still valid, Connect issues a fresh
 * _connect_session cookie without any user interaction.
 *
 * Returns the new session, or null when the ID session itself has expired
 * (or no browser/profile is available) so the caller can fall back to the
 * manual sign-in flow.
 */
export async function autoRefreshSession(
  options: AutoRefreshOptions = {},
): Promise<Session | null> {
  const baseUrl = connectBaseUrl();
  const connectHost = new URL(baseUrl).hostname;
  const profile = ensureProfileDir();

  // No browser profile yet means no Raspberry Pi ID session to reuse.
  if (!existsSync(join(profile, "Default", "Cookies"))) return null;

  let browserPath: string;
  try {
    browserPath = findBrowser(options.browserPath);
  } catch {
    return null;
  }

  const status = options.onStatus ?? (() => {});
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: true,
      executablePath: browserPath,
      viewport: null,
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
      ],
    });
  } catch {
    return null;
  }

  let closed = false;
  context.on("close", () => {
    closed = true;
  });

  const timeoutMs = options.timeoutMs ?? 30_000;
  const started = Date.now();
  const deadline = started + timeoutMs;

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    try {
      await page.goto(`${baseUrl}/sign-in`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch {
      return null;
    }

    status("Refreshing session using your Raspberry Pi ID session...");

    const client = new ConnectClient({ baseUrl, cookies: [] });
    let clicked = false;

    while (Date.now() < deadline && !closed) {
      let browserCookies: Cookie[];
      try {
        browserCookies = await context.cookies();
      } catch {
        return null;
      }

      // If the browser already carries a valid Connect session (for example
      // because /sign-in redirected to /devices), reuse it.
      const connectCookies = browserCookies
        .filter((cookie) => cookieCoversConnect(cookie.domain, connectHost))
        .map(toStoredCookie);

      if (connectCookies.length > 0) {
        client.setCookies(connectCookies);
        try {
          if (await client.checkAuthenticated()) {
            const session: Session = {
              version: 1,
              savedAt: new Date().toISOString(),
              cookies: client.getCookies(),
            };
            saveSession(session);
            return session;
          }
        } catch {
          // Keep waiting for the redirect / cookie to settle.
        }
      }

      // A redirect to the ID sign-in page means the ID session has expired
      // too, so a manual sign-in is required. Stop early instead of waiting
      // for the timeout.
      try {
        const current = new URL(page.url());
        if (
          current.hostname === "id.raspberrypi.com" &&
          current.pathname.startsWith("/sign-in")
        ) {
          return null;
        }
      } catch {
        // Ignore transient/invalid URLs.
      }

      if (!clicked) {
        // The Connect sign-in page submits /auth/raspberry_pi via its primary
        // button. Trigger it so the browser performs the OAuth redirects.
        try {
          const button = page
            .locator('form[action="/auth/raspberry_pi"] button.button--primary')
            .first();
          if ((await button.count()) > 0) {
            clicked = true;
            // click() can reject if the page navigates under it; ignore that.
            await button.click({ timeout: 5_000 }).catch(() => {});
          }
        } catch {
          // Keep polling; the page may still be loading.
        }
      }

      await delay(500);
    }

    return null;
  } finally {
    if (!closed) {
      try {
        await context.close();
      } catch {
        // Ignore browser shutdown errors.
      }
    }
  }
}

export async function signIn(options: SignInOptions = {}): Promise<Session> {
  const baseUrl = connectBaseUrl();

  // Reuse an already-valid session instead of opening a browser every time.
  // This avoids re-running the manual Turnstile / 2FA flow on every command.
  if (!options.force) {
    let saved: Session | null = null;
    try {
      saved = loadSession();
    } catch {
      saved = null;
    }
    if (saved) {
      const probe = new ConnectClient({ baseUrl, cookies: saved.cookies });
      try {
        if (await probe.checkAuthenticated()) {
          return saved;
        }
      } catch {
        // Session is expired or invalid; fall through to the browser flow.
      }
    }
  }

  // If the Connect session itself has expired, try to renew it silently
  // using the Raspberry Pi ID session already stored in the browser profile.
  if (!options.force) {
    const refreshed = await autoRefreshSession({
      browserPath: options.browserPath,
      onStatus: options.onStatus,
    });
    if (refreshed) return refreshed;
  }

  const connectHost = new URL(baseUrl).hostname;
  const browserPath = findBrowser(options.browserPath);
  const status = options.onStatus ?? (() => {});
  const profile = ensureProfileDir();

  status("Opening browser for Raspberry Pi Connect sign-in...");

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: false,
      executablePath: browserPath,
      viewport: null,
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
      ],
    });
  } catch (error) {
    throw new PishError(
      `Could not launch ${browserPath}: ${errorMessage(error)}\nA graphical session and a Chromium-based browser are required for sign-in.`,
    );
  }

  let cancelled = false;
  const onSigint = () => {
    cancelled = true;
    void context.close().catch(() => {});
  };
  process.once("SIGINT", onSigint);
  context.on("close", () => {
    // Handled in the polling loop below.
  });

  let closed = false;
  context.on("close", () => {
    closed = true;
  });

  const timeoutMs = options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const client = new ConnectClient({ baseUrl, cookies: [] });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    try {
      await page.goto(`${baseUrl}/sign-in`, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
    } catch (error) {
      if (closed || cancelled) throw new CancelledError();
      throw new PishError(
        `Could not open ${baseUrl}/sign-in: ${errorMessage(error)}`,
      );
    }

    status(
      "Sign in with your Raspberry Pi ID in the browser window. " +
        "This command finishes automatically once you are signed in.",
    );

    let lastCookieSignature = "";
    let lastProblem = "";
    let signInComplete = false;

    while (!signInComplete) {
      if (cancelled) throw new CancelledError();
      if (closed) {
        throw new PishError(
          "The browser window was closed before sign-in completed.",
        );
      }
      if (Date.now() > deadline) {
        throw new PishError(
          `Timed out waiting for sign-in${lastProblem ? ` (${lastProblem})` : ""}.\nRun "pish signin" again.`,
        );
      }

      await delay(500);
      if (cancelled) throw new CancelledError();
      if (closed) {
        throw new PishError("The browser window was closed before sign-in completed.");
      }

      let browserCookies: Cookie[];
      try {
        browserCookies = await context.cookies();
      } catch {
        if (cancelled) throw new CancelledError();
        if (closed) {
          throw new PishError(
            "The browser window was closed before sign-in completed.",
          );
        }
        continue;
      }

      const connectCookies = browserCookies
        .filter((cookie) => cookieCoversConnect(cookie.domain, connectHost))
        .map(toStoredCookie);
      const signature = connectCookies
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join(";");

      let onConnectPage = false;
      for (const p of context.pages()) {
        try {
          const url = new URL(p.url());
          if (
            url.hostname === connectHost &&
            !url.pathname.startsWith("/sign-in") &&
            !url.pathname.startsWith("/auth/")
          ) {
            onConnectPage = true;
            break;
          }
        } catch {
          // Ignore pages without a normal URL (about:blank, errors).
        }
      }

      const cookiesChanged = signature !== lastCookieSignature;
      if (!onConnectPage && !cookiesChanged) continue;
      lastCookieSignature = signature;

      client.setCookies(connectCookies);
      try {
        const authenticated = await client.checkAuthenticated();
        if (!authenticated) continue;
        signInComplete = true;
      } catch (error) {
        if (cancelled) throw new CancelledError();
        if (error instanceof PishError) {
          lastProblem = error.message;
          // Transient network errors are retried; Cloudflare challenges are also
          // retried in case the browser is mid-verification.
          continue;
        }
        lastProblem = errorMessage(error);
      }
    }

    const cookies = client.getCookies();
    const session: Session = {
      version: 1,
      savedAt: new Date().toISOString(),
      cookies,
    };
    saveSession(session);
    return session;
  } finally {
    process.off("SIGINT", onSigint);
    if (!closed) {
      try {
        await context.close();
      } catch {
        // Ignore browser shutdown errors.
      }
    }
  }
}

/** Manually construct a session from a Cookie header string (useful for testing). */
export function sessionFromCookieHeader(
  header: string,
  domain = "connect.raspberrypi.com",
): Session {
  const cookies: StoredCookie[] = [];
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    cookies.push({
      name: trimmed.slice(0, eq).trim(),
      value: trimmed.slice(eq + 1).trim(),
      domain,
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
    });
  }
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    cookies,
  };
}

export { existsSync };
