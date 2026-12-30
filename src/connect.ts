import type { StoredCookie } from "./config.ts";
import { connectBaseUrl } from "./config.ts";
import { CookieJar } from "./cookies.ts";
import {
  errorMessage,
  isAbortLike,
  PishError,
  ReauthRequiredError,
  SessionExpiredError,
} from "./errors.ts";
import type { Device, IceConfig } from "./html.ts";
import {
  extractCsrf,
  extractIceConfig,
  isCloudflareChallenge,
  isIceConfig,
  isReauthPage,
  isSignInPage,
  parseDevicesPage,
} from "./html.ts";

export type { Device, IceConfig, IceServer } from "./html.ts";

export interface ShellSessionInfo {
  ice: IceConfig;
  csrf: string;
  referer: string;
}

export interface ShellAnswer {
  type: string;
  sdp: string;
}

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HTML_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_FAILURE_LIMIT = 5;
const CLOUDFLARE_MESSAGE =
  'Raspberry Pi Connect presented a browser security check (Cloudflare).\nRun "pish signin" again, or try again in a moment.';

class NetworkRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkRequestError";
  }
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" || isRedirectStatus(response.status)
  );
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      for (const key of ["error", "message", "detail", "errors"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) {
          return value.trim().slice(0, 200);
        }
      }
    }
  } catch {
    // Fall through to HTML/text cleanup below.
  }
  const stripped = trimmed
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.slice(0, 200);
}

export class ConnectClient {
  readonly baseUrl: string;
  private readonly jar: CookieJar;

  constructor(options: { cookies?: StoredCookie[]; baseUrl?: string } = {}) {
    this.baseUrl = (options.baseUrl || connectBaseUrl()).replace(/\/+$/, "");
    this.jar = new CookieJar(options.cookies ?? []);
  }

  get cookiesDirty(): boolean {
    return this.jar.dirty;
  }

  getCookies(): StoredCookie[] {
    return this.jar.snapshot();
  }

  setCookies(cookies: StoredCookie[]): void {
    this.jar.setCookies(cookies);
  }

  markCookiesClean(): void {
    this.jar.dirty = false;
  }

  private async request(
    url: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set("User-Agent", USER_AGENT);
    if (!headers.has("Accept-Language")) {
      headers.set("Accept-Language", "en-US,en;q=0.9");
    }
    const cookie = this.jar.headerFor(url);
    if (cookie) headers.set("Cookie", cookie);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);

    const external = options.signal;
    const onAbort = () => controller.abort();
    if (external) {
      if (external.aborted) {
        clearTimeout(timer);
        throw abortError();
      }
      external.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await fetch(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body as BodyInit | null,
        redirect: "manual",
        signal: controller.signal,
      });
      this.jar.ingest(response, url);
      return response;
    } catch (error) {
      if (external?.aborted) throw abortError();
      if (timedOut) {
        throw new NetworkRequestError("the request timed out");
      }
      throw new NetworkRequestError(errorMessage(error));
    } finally {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onAbort);
    }
  }

  private async authFailure(response: Response): Promise<never> {
    if (response.status === 403) {
      const text = await response.text().catch(() => "");
      if (isCloudflareChallenge(text)) {
        throw new PishError(CLOUDFLARE_MESSAGE);
      }
    }
    throw new SessionExpiredError(`HTTP ${response.status}`);
  }

  /** Checks whether the current cookies represent a signed-in session. */
  async checkAuthenticated(signal?: AbortSignal): Promise<boolean> {
    const url = `${this.baseUrl}/devices`;
    let response: Response;
    try {
      response = await this.request(url, {
        headers: { Accept: HTML_ACCEPT },
        signal,
      });
    } catch (error) {
      if (isAbortLike(error)) throw error;
      throw new PishError(
        `Could not reach Raspberry Pi Connect: ${errorMessage(error)}`,
      );
    }

    if (response.status === 200) {
      const body = await response.text();
      if (isCloudflareChallenge(body)) throw new PishError(CLOUDFLARE_MESSAGE);
      if (isSignInPage(body)) return false;
      return true;
    }
    if (isRedirectResponse(response) || response.status === 401) {
      void response.body?.cancel().catch(() => {});
      return false;
    }
    if (response.status === 403) {
      const body = await response.text().catch(() => "");
      if (isCloudflareChallenge(body)) throw new PishError(CLOUDFLARE_MESSAGE);
      return false;
    }
    throw new PishError(
      `Raspberry Pi Connect returned HTTP ${response.status} while checking the session.`,
    );
  }

  async devices(signal?: AbortSignal): Promise<Device[]> {
    const url = `${this.baseUrl}/devices`;
    let response: Response;
    try {
      response = await this.request(url, {
        headers: { Accept: HTML_ACCEPT },
        signal,
      });
    } catch (error) {
      if (isAbortLike(error)) throw error;
      throw new PishError(
        `Could not reach Raspberry Pi Connect: ${errorMessage(error)}`,
      );
    }

    if (isRedirectResponse(response) || response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw new SessionExpiredError(`HTTP ${response.status}`);
    }
    if (response.status === 403) await this.authFailure(response);
    if (response.status !== 200) {
      throw new PishError(
        `Could not load devices from Raspberry Pi Connect (HTTP ${response.status}).`,
      );
    }

    const body = await response.text();
    if (isCloudflareChallenge(body)) throw new PishError(CLOUDFLARE_MESSAGE);
    if (isSignInPage(body)) throw new SessionExpiredError();
    return parseDevicesPage(body);
  }

  private async fetchHtmlPage(
    url: string,
    referer: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    let response: Response;
    try {
      response = await this.request(url, {
        headers: {
          Accept: HTML_ACCEPT,
          ...(referer ? { Referer: referer } : {}),
        },
        signal,
      });
    } catch (error) {
      if (isAbortLike(error)) throw error;
      throw new PishError(
        `Could not reach Raspberry Pi Connect: ${errorMessage(error)}`,
      );
    }

    if (isRedirectResponse(response) || response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw new SessionExpiredError(`HTTP ${response.status}`);
    }
    if (response.status === 403) await this.authFailure(response);
    if (response.status !== 200) {
      throw new PishError(
        `Raspberry Pi Connect returned HTTP ${response.status} for ${new URL(url).pathname}.`,
      );
    }
    const body = await response.text();
    if (isCloudflareChallenge(body)) throw new PishError(CLOUDFLARE_MESSAGE);
    if (isSignInPage(body)) throw new SessionExpiredError();
    return body;
  }

  private async followGetRedirects(
    response: Response,
    requestUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    maxRedirects = 5,
  ): Promise<Response> {
    let current = response;
    let currentUrl = requestUrl;
    for (let i = 0; i < maxRedirects && isRedirectStatus(current.status); i++) {
      const location = current.headers.get("location");
      if (!location) return current;
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        return current;
      }
      if (next.hostname === "id.raspberrypi.com") {
        throw new ReauthRequiredError(`redirected to ${next.hostname}`);
      }
      if (
        next.hostname.endsWith("raspberrypi.com") &&
        next.pathname === "/sign-in"
      ) {
        throw new SessionExpiredError(`redirected to ${next.pathname}`);
      }
      current = await this.request(next.toString(), { headers, signal });
      currentUrl = next.toString();
    }
    return current;
  }

  /**
   * Read-only probe for whether opening a device's remote shell page currently
   * requires Raspberry Pi ID re-authentication.
   */
  async checkShellReauthRequired(
    deviceId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const id = encodeURIComponent(deviceId);
    const shellUrl = `${this.baseUrl}/devices/${id}/remote-shell-session`;
    const devicesUrl = `${this.baseUrl}/devices`;
    const html = await this.fetchHtmlPage(shellUrl, devicesUrl, signal);
    return isReauthPage(html);
  }

  async getShellSession(
    deviceId: string,
    signal?: AbortSignal,
  ): Promise<ShellSessionInfo> {
    const id = encodeURIComponent(deviceId);
    const shellUrl = `${this.baseUrl}/devices/${id}/remote-shell-session`;
    const devicesUrl = `${this.baseUrl}/devices`;

    let html = await this.fetchHtmlPage(shellUrl, devicesUrl, signal);
    let csrf = extractCsrf(html);
    let ice = extractIceConfig(html);

    // Connect sometimes asks for a recent re-authentication before granting a
    // remote shell session. The page carries a form posting to /auth/raspberry_pi.
    if (!ice && isReauthPage(html)) {
      const token = csrf || extractCsrf(html);
      if (!token) {
        throw new ReauthRequiredError();
      }
      const form = new URLSearchParams({
        authenticity_token: token,
        origin: `/devices/${id}/remote-shell-session`,
      });
      const postUrl = `${this.baseUrl}/auth/raspberry_pi`;
      let response = await this.request(postUrl, {
        method: "POST",
        headers: {
          Accept: HTML_ACCEPT,
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: this.baseUrl,
          Referer: shellUrl,
        },
        body: form.toString(),
        signal,
      });
      response = await this.followGetRedirects(
        response,
        postUrl,
        { Accept: HTML_ACCEPT, Referer: shellUrl },
        signal,
      );
      if (response.status === 401 || isRedirectStatus(response.status)) {
        throw new SessionExpiredError(`HTTP ${response.status}`);
      }
      if (response.status === 403) await this.authFailure(response);
      if (response.status === 200) {
        html = await response.text();
        if (isSignInPage(html)) throw new SessionExpiredError();
        csrf = extractCsrf(html) || csrf;
        ice = extractIceConfig(html);
      }
      if (!ice) {
        // Re-check the shell page in case the POST only refreshed the session.
        html = await this.fetchHtmlPage(shellUrl, devicesUrl, signal);
        csrf = extractCsrf(html) || csrf;
        ice = extractIceConfig(html);
      }
      if (!ice && isReauthPage(html)) {
        throw new ReauthRequiredError();
      }
    }

    if (!csrf) {
      const devicesHtml = await this.fetchHtmlPage(
        devicesUrl,
        undefined,
        signal,
      );
      csrf = extractCsrf(devicesHtml);
    }

    // Embedded ICE credentials are time-limited; prefer the fresh endpoint when
    // it answers, falling back to the credentials embedded in the page.
    let freshIce: IceConfig | null = null;
    if (csrf) {
      try {
        const response = await this.request(
          `${this.baseUrl}/devices/${id}/ice-configuration`,
          {
            headers: {
              Accept: "application/json",
              Referer: shellUrl,
              "X-CSRF-Token": csrf,
            },
            signal,
          },
        );
        if (isRedirectStatus(response.status) || response.status === 401) {
          void response.body?.cancel().catch(() => {});
          throw new SessionExpiredError(`HTTP ${response.status}`);
        }
        if (response.status === 403) await this.authFailure(response);
        if (response.status === 200) {
          const text = await response.text();
          try {
            const parsed: unknown = JSON.parse(text);
            if (isIceConfig(parsed) && parsed.iceServers.length > 0) {
              freshIce = parsed;
            }
          } catch {
            // Keep the embedded configuration.
          }
        }
      } catch (error) {
        if (error instanceof PishError) throw error;
        if (error instanceof Error && error.name === "AbortError") throw error;
        // Network hiccup: keep the embedded configuration.
      }
    }

    const finalIce = freshIce ?? ice;
    if (!finalIce) {
      throw new PishError(
        "Could not read the remote shell configuration from Raspberry Pi Connect. The site may have changed, or the device may not support remote shell.",
      );
    }
    if (!csrf) {
      throw new PishError(
        'Could not obtain a security token from Raspberry Pi Connect.\nRun "pish signin" and try again.',
      );
    }

    return { ice: finalIce, csrf, referer: shellUrl };
  }

  async postOffer(
    deviceId: string,
    sdp: string,
    csrf: string,
    referer: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const id = encodeURIComponent(deviceId);
    // Signalling is namespaced per channel on the Connect server; the remote
    // shell page posts its WebRTC offer to the "shell" channel.
    const url = `${this.baseUrl}/devices/${id}/shell/connections`;
    let response: Response;
    try {
      response = await this.request(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
          Referer: referer,
          Origin: this.baseUrl,
        },
        body: JSON.stringify({ type: "offer", sdp }),
        signal,
      });
    } catch (error) {
      if (isAbortLike(error)) throw error;
      throw new PishError(
        `Could not reach Raspberry Pi Connect: ${errorMessage(error)}`,
      );
    }

    const location = response.headers.get("location");
    if (isRedirectResponse(response) || response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw new SessionExpiredError(`HTTP ${response.status}`);
    }
    if (response.status === 403) await this.authFailure(response);

    const text = await response.text().catch(() => "");
    if (response.status < 200 || response.status >= 300) {
      const detail = extractErrorDetail(text);
      if (response.status === 404) {
        throw new PishError(
          "Remote shell is not available for this device (HTTP 404).",
        );
      }
      throw new PishError(
        `Raspberry Pi Connect rejected the connection offer (HTTP ${response.status}${
          detail ? `: ${detail}` : ""
        }).`,
      );
    }

    let connId = "";
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (typeof record.id === "string") connId = record.id;
        else if (record.connection && typeof record.connection === "object") {
          const nested = (record.connection as Record<string, unknown>).id;
          if (typeof nested === "string") connId = nested;
        }
      }
    } catch {
      // Location header below may carry the ID.
    }

    if (!connId && location) {
      const match = /\/([^/?#]+)\/?(?:[?#].*)?$/.exec(location);
      if (match?.[1]) {
        try {
          connId = decodeURIComponent(match[1]);
        } catch {
          connId = match[1];
        }
      }
    }

    if (!connId) {
      throw new PishError(
        "Raspberry Pi Connect accepted the connection offer but did not return a connection ID.",
      );
    }
    return connId;
  }

  async pollAnswer(
    deviceId: string,
    connId: string,
    csrf: string,
    referer: string,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      pollIntervalMs?: number;
    } = {},
  ): Promise<ShellAnswer> {
    const id = encodeURIComponent(deviceId);
    const connectionId = encodeURIComponent(connId);
    const url = `${this.baseUrl}/devices/${id}/connections/${connectionId}`;
    const timeoutMs = options.timeoutMs ?? 45_000;
    const intervalMs = options.pollIntervalMs ?? 350;
    const deadline = Date.now() + timeoutMs;
    let failures = 0;
    let first = true;

    while (true) {
      const wait = first ? Math.min(200, intervalMs) : intervalMs;
      first = false;
      await abortableSleep(wait, options.signal);
      if (Date.now() >= deadline) {
        throw new PishError(
          `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the device to answer. Make sure it is online with Remote shell enabled.`,
        );
      }

      let response: Response;
      try {
        response = await this.request(url, {
          headers: {
            Accept: "application/json",
            Referer: referer,
            "X-CSRF-Token": csrf,
          },
          signal: options.signal,
          timeoutMs: 10_000,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        failures++;
        if (failures >= POLL_FAILURE_LIMIT) {
          throw new PishError(
            `Lost contact with Raspberry Pi Connect while waiting for the device: ${errorMessage(error)}`,
          );
        }
        continue;
      }

      if (isRedirectResponse(response) || response.status === 401) {
        void response.body?.cancel().catch(() => {});
        throw new SessionExpiredError(`HTTP ${response.status}`);
      }
      if (response.status === 403) await this.authFailure(response);
      if (response.status === 404 || response.status === 410) {
        void response.body?.cancel().catch(() => {});
        throw new PishError(
          `The connection request expired before the device answered (HTTP ${response.status}). Try again.`,
        );
      }
      if (response.status === 204) {
        failures = 0;
        continue;
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        failures++;
        if (failures >= POLL_FAILURE_LIMIT) {
          throw new PishError(
            `Raspberry Pi Connect returned HTTP ${response.status} while waiting for the device.`,
          );
        }
        continue;
      }

      failures = 0;
      const text = await response.text().catch(() => "");
      if (!text.trim()) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const record = parsed as Record<string, unknown>;
      const answer = record.answer;
      if (answer && typeof answer === "object") {
        const answerRecord = answer as Record<string, unknown>;
        if (
          typeof answerRecord.sdp === "string" &&
          answerRecord.sdp.length > 0
        ) {
          return {
            type:
              typeof answerRecord.type === "string"
                ? answerRecord.type
                : "answer",
            sdp: answerRecord.sdp,
          };
        }
      }
      if (typeof record.error === "string" && record.error.trim()) {
        throw new PishError(
          `Raspberry Pi Connect reported an error while connecting: ${record.error.trim()}`,
        );
      }
    }
  }

  async checkDeviceAlive(deviceId: string): Promise<boolean> {
    const id = encodeURIComponent(deviceId);
    // The Connect shell page keeps the session alive by polling the device's
    // JSON endpoint and expects HTTP 204 while the device is still connected.
    try {
      const response = await this.request(`${this.baseUrl}/devices/${id}.json`, {
        headers: { Accept: "application/json" },
        timeoutMs: 10_000,
      });
      void response.body?.cancel().catch(() => {});
      return response.status === 204;
    } catch {
      return true;
    }
  }

  async deleteConnection(
    deviceId: string,
    connId: string,
    csrf: string,
    referer: string,
  ): Promise<void> {
    const id = encodeURIComponent(deviceId);
    const connectionId = encodeURIComponent(connId);
    try {
      await this.request(
        `${this.baseUrl}/devices/${id}/connections/${connectionId}`,
        {
          method: "DELETE",
          headers: {
            Accept: "application/json",
            "X-CSRF-Token": csrf,
            Referer: referer,
          },
          timeoutMs: 2500,
        },
      );
    } catch {
      // Best effort cleanup only.
    }
  }
}
