import type { StoredCookie } from "./config.ts";

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/")) return "/";
  const last = pathname.lastIndexOf("/");
  if (last <= 0) return "/";
  return pathname.slice(0, last);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

function domainMatches(hostname: string, domain: string): boolean {
  const d = domain.replace(/^\./, "").toLowerCase();
  const h = hostname.toLowerCase();
  return h === d || h.endsWith("." + d);
}

function splitCombinedSetCookie(raw: string): string[] {
  // Used only when Headers.getSetCookie() is unavailable. Split on commas that
  // begin a new "name=" pair, leaving the comma in Expires dates alone.
  return raw.split(/,(?=\s*[A-Za-z0-9!#$%&'*+\-.^_`|~]+=)/);
}

export class CookieJar {
  private cookies: StoredCookie[];
  dirty = false;

  constructor(cookies: StoredCookie[] = []) {
    this.cookies = cookies.map((cookie) => ({ ...cookie }));
  }

  setCookies(cookies: StoredCookie[]): void {
    this.cookies = cookies.map((cookie) => ({ ...cookie }));
    this.dirty = true;
  }

  snapshot(): StoredCookie[] {
    return this.cookies.map((cookie) => ({ ...cookie }));
  }

  headerFor(url: string | URL): string {
    const u = typeof url === "string" ? new URL(url) : url;
    const now = Date.now() / 1000;

    const candidates = this.cookies.filter((cookie) => {
      if (!cookie.name || !cookie.value) return false;
      if (/[\r\n;]/.test(cookie.name) || /[\r\n;]/.test(cookie.value)) {
        return false;
      }
      if (!domainMatches(u.hostname, cookie.domain)) return false;
      if (cookie.secure && u.protocol !== "https:") return false;
      if (cookie.expires > 0 && cookie.expires <= now) return false;
      return pathMatches(u.pathname, cookie.path || "/");
    });

    // Prefer the most specific cookies if the same name appears twice.
    candidates.sort((a, b) => {
      const pathDiff = b.path.length - a.path.length;
      if (pathDiff !== 0) return pathDiff;
      return (
        b.domain.replace(/^\./, "").length - a.domain.replace(/^\./, "").length
      );
    });

    const seen = new Set<string>();
    const parts: string[] = [];
    for (const cookie of candidates) {
      if (seen.has(cookie.name)) continue;
      seen.add(cookie.name);
      parts.push(`${cookie.name}=${cookie.value}`);
    }
    return parts.join("; ");
  }

  ingest(response: Response, fallbackUrl?: string): void {
    const headers = response.headers as Headers & {
      getSetCookie?: () => string[];
    };
    let setCookies: string[] = [];
    if (typeof headers.getSetCookie === "function") {
      try {
        setCookies = headers.getSetCookie();
      } catch {
        setCookies = [];
      }
    }
    if (setCookies.length === 0) {
      const combined = response.headers.get("set-cookie");
      if (combined) setCookies = splitCombinedSetCookie(combined);
    }
    if (setCookies.length === 0) return;

    const urlString = response.url || fallbackUrl || "";
    let host = "";
    let requestPath = "/";
    try {
      const u = new URL(urlString);
      host = u.hostname;
      requestPath = defaultCookiePath(u.pathname);
    } catch {
      // No usable URL; cookies without an explicit Domain cannot be stored.
    }

    const now = Date.now() / 1000;
    for (const line of setCookies) {
      this.ingestOne(line, host, requestPath, now);
    }
  }

  private ingestOne(
    line: string,
    host: string,
    requestPath: string,
    now: number,
  ): void {
    const parts = line.split(";");
    const first = parts.shift() ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) return;

    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || /[\r\n;]/.test(name) || /[\r\n;]/.test(value)) return;

    let domain = host.toLowerCase();
    let domainSet = false;
    let path = requestPath || "/";
    let expires = -1;
    let maxAge: number | null = null;
    let secure = false;
    let httpOnly = false;
    let sameSite: string | undefined;

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf("=");
      const key = (idx === -1 ? trimmed : trimmed.slice(0, idx))
        .trim()
        .toLowerCase();
      const val = idx === -1 ? "" : trimmed.slice(idx + 1).trim();
      switch (key) {
        case "domain":
          if (val) {
            domain = val.toLowerCase();
            domainSet = true;
          }
          break;
        case "path":
          if (val.startsWith("/")) path = val;
          break;
        case "max-age": {
          const n = Number(val);
          if (Number.isFinite(n)) maxAge = n;
          break;
        }
        case "expires": {
          const t = Date.parse(val);
          if (!Number.isNaN(t)) expires = t / 1000;
          break;
        }
        case "secure":
          secure = true;
          break;
        case "httponly":
          httpOnly = true;
          break;
        case "samesite":
          sameSite = val;
          break;
      }
    }

    if (!domainSet && !host) return;

    const existingIndex = this.cookies.findIndex(
      (cookie) =>
        cookie.name === name &&
        cookie.domain.toLowerCase() === domain &&
        (cookie.path || "/") === path,
    );

    let remove = false;
    if (maxAge !== null) {
      if (maxAge <= 0) remove = true;
      else expires = now + maxAge;
    }

    if (remove || (expires > 0 && expires <= now)) {
      if (existingIndex >= 0) {
        this.cookies.splice(existingIndex, 1);
        this.dirty = true;
      }
      return;
    }

    const cookie: StoredCookie = {
      name,
      value,
      domain,
      path,
      expires,
      httpOnly,
      secure,
      ...(sameSite ? { sameSite } : {}),
    };

    if (existingIndex >= 0) {
      const old = this.cookies[existingIndex]!;
      if (
        old.value !== cookie.value ||
        old.expires !== cookie.expires ||
        old.domain !== cookie.domain ||
        old.path !== cookie.path
      ) {
        this.cookies[existingIndex] = cookie;
        this.dirty = true;
      }
    } else {
      this.cookies.push(cookie);
      this.dirty = true;
    }
  }
}
