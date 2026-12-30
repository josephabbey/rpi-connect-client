import { PishError } from "./errors.ts";

export interface Device {
  id: string;
  name: string;
  online: boolean;
  shell: boolean;
  version: string;
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceConfig {
  iceServers: IceServer[];
}

const RE_ROW = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
const RE_LINK =
  /<a\b[^>]*href=["']\/devices\/([A-Za-z0-9-]+)["'][^>]*>([\s\S]*?)<\/a\s*>/i;
const RE_DEVICE_LINK =
  /href=["']\/devices\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}["']/;
const RE_VERSION = /\b\d+\.\d+\.\d+\b/;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtml(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g,
    (
      match,
      hex: string | undefined,
      dec: string | undefined,
      name: string | undefined,
    ) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (dec) {
        const code = Number.parseInt(dec, 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (name) {
        const lower = name.toLowerCase();
        if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower]!;
      }
      return match;
    },
  );
}

export function htmlText(fragment: string): string {
  const withoutSvg = fragment.replace(/<svg\b[\s\S]*?<\/svg>/gi, " ");
  const withoutTags = withoutSvg.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " ");
  return decodeHtml(withoutTags).replace(/\s+/g, " ").trim();
}

export function parseDevicesPage(htmlBody: string): Device[] {
  const devices: Device[] = [];
  RE_ROW.lastIndex = 0;

  let row: RegExpExecArray | null;
  while ((row = RE_ROW.exec(htmlBody)) !== null) {
    const rowContent = row[1] ?? "";
    const linkMatch = RE_LINK.exec(rowContent);
    if (!linkMatch) continue;

    const id = linkMatch[1]!;
    const name = htmlText(linkMatch[2] ?? "");
    const details = htmlText(rowContent.replace(linkMatch[0], " "));
    devices.push({
      id,
      name,
      online: /\bOnline\b/.test(details),
      shell: /remote shell/i.test(details),
      version: RE_VERSION.exec(details)?.[0] ?? "",
    });
  }

  if (devices.length === 0 && RE_DEVICE_LINK.test(htmlBody)) {
    throw new PishError(
      "The Raspberry Pi Connect devices page markup was not recognised. The site may have changed.",
    );
  }
  return devices;
}

export function extractCsrf(htmlBody: string): string {
  const patterns = [
    /<meta\b[^>]*\bname\s*=\s*["']csrf-token["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i,
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']csrf-token["'][^>]*>/i,
    /<input\b[^>]*\bname\s*=\s*["'](?:authenticity_token|csrf_token|_csrf_token)["'][^>]*\bvalue\s*=\s*["']([^"']+)["'][^>]*>/i,
    /<input\b[^>]*\bvalue\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["'](?:authenticity_token|csrf_token|_csrf_token)["'][^>]*>/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(htmlBody);
    if (match?.[1]) return decodeHtml(match[1]).trim();
  }
  return "";
}

export function isIceConfig(value: unknown): value is IceConfig {
  if (!value || typeof value !== "object") return false;
  const servers = (value as { iceServers?: unknown }).iceServers;
  if (!Array.isArray(servers)) return false;
  return servers.every((server) => {
    if (!server || typeof server !== "object") return false;
    const urls = (server as { urls?: unknown }).urls;
    if (typeof urls === "string") return urls.length > 0;
    if (Array.isArray(urls)) {
      return urls.every((url) => typeof url === "string" && url.length > 0);
    }
    return false;
  });
}

export function extractIceConfig(htmlBody: string): IceConfig | null {
  const match =
    /\bdata-shell-ice-configuration-value\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
      htmlBody,
    );
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? "";
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(decodeHtml(raw));
    return isIceConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isReauthPage(htmlBody: string): boolean {
  return (
    /<title>\s*Reauthenticating with Raspberry Pi ID/i.test(htmlBody) ||
    /<form\b[^>]*\bname\s*=\s*["']reauth["']/i.test(htmlBody)
  );
}

export function isSignInPage(htmlBody: string): boolean {
  if (isReauthPage(htmlBody)) return false;
  return (
    /<title>\s*Sign in with your Raspberry Pi ID/i.test(htmlBody) ||
    /data-controller\s*=\s*["']id["']/i.test(htmlBody) ||
    /<form\b[^>]*\baction\s*=\s*["']\/auth\/raspberry_pi["']/i.test(htmlBody) ||
    /\baction\s*=\s*["']https:\/\/id\.raspberrypi\.com\//i.test(htmlBody)
  );
}

export function isCloudflareChallenge(htmlBody: string): boolean {
  return (
    /<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(htmlBody) ||
    /<title>\s*Attention Required!\s*\|\s*Cloudflare/i.test(htmlBody) ||
    /challenge-platform|cf-chl-|__cf_chl/i.test(htmlBody) ||
    /Verifying you are human/i.test(htmlBody)
  );
}

export function decodeLocationHeader(value: string): string {
  return decodeHtml(value);
}
