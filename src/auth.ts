import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Cookie } from "playwright-core";
import { chromium } from "playwright-core";
import type { Session, StoredCookie } from "./config.ts";
import { connectBaseUrl, ensureProfileDir, saveSession } from "./config.ts";
import { ConnectClient } from "./connect.ts";
import { CancelledError, errorMessage, PishError } from "./errors.ts";

export interface SignInOptions {
  browserPath?: string;
  /** How long to wait for the user to finish signing in. */
  timeoutMs?: number;
  onStatus?: (message: string) => void;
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
    const programFilesX86 =
      process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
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

export async function signIn(options: SignInOptions = {}): Promise<Session> {
  const baseUrl = connectBaseUrl();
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
        throw new PishError(
          "The browser window was closed before sign-in completed.",
        );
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
