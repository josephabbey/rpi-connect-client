import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConnectClient } from "../src/connect.ts";
import { ReauthRequiredError, SessionExpiredError } from "../src/errors.ts";

const DEVICE_REAUTH_REDIRECT = "11111111-1111-4111-8111-111111111111";
const DEVICE_REAUTH_INBAND = "22222222-2222-4222-8222-222222222222";
const DEVICE_SIGNIN = "33333333-3333-4333-8333-333333333333";
const DEVICE_READY = "44444444-4444-4444-8444-444444444444";
const DEVICE_REAUTH_LOOP = "55555555-5555-4555-8555-555555555555";
const CSRF = "test-csrf-token";

const reauthHtml = (deviceId: string) => `<!doctype html>
<html>
<head>
  <title>Reauthenticating with Raspberry Pi ID – Raspberry Pi Connect</title>
  <meta name="csrf-token" content="${CSRF}" />
</head>
<body>
  <form name="reauth" data-turbo="false" class="button_to" method="post" action="/auth/raspberry_pi">
    <button class="button button--primary block mx-auto" type="submit">Continue</button>
    <input type="hidden" name="authenticity_token" value="${CSRF}" />
    <input type="hidden" name="origin" value="/devices/${deviceId}/remote-shell-session" />
  </form>
</body>
</html>`;

const signInHtml = `<!doctype html>
<html>
<head><title>Sign in with your Raspberry Pi ID – Raspberry Pi Connect</title></head>
<body>
  <form method="post" action="/auth/raspberry_pi">
    <button class="button--primary" type="submit">Sign in</button>
  </form>
</body>
</html>`;

const shellHtml = `<!doctype html>
<html>
<head><meta name="csrf-token" content="${CSRF}" /></head>
<body>
  <div data-controller="shell"
       data-shell-ice-configuration-value='{"iceServers":[{"urls":"stun:stun.example.com"}]}'>
  </div>
</body>
</html>`;

let server: ReturnType<typeof Bun.serve> | null = null;
let inbandRefreshed = false;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === `/devices/${DEVICE_REAUTH_REDIRECT}/remote-shell-session`) {
        return new Response(reauthHtml(DEVICE_REAUTH_REDIRECT), {
          headers: { "content-type": "text/html" },
        });
      }

      if (path === `/devices/${DEVICE_REAUTH_INBAND}/remote-shell-session`) {
        return new Response(
          inbandRefreshed ? shellHtml : reauthHtml(DEVICE_REAUTH_INBAND),
          { headers: { "content-type": "text/html" } },
        );
      }

      if (path === `/devices/${DEVICE_REAUTH_LOOP}/remote-shell-session`) {
        return new Response(reauthHtml(DEVICE_REAUTH_LOOP), {
          headers: { "content-type": "text/html" },
        });
      }

      if (path === `/devices/${DEVICE_SIGNIN}/remote-shell-session`) {
        return new Response(signInHtml, {
          headers: { "content-type": "text/html" },
        });
      }

      if (path === `/devices/${DEVICE_READY}/remote-shell-session`) {
        return new Response(shellHtml, {
          headers: { "content-type": "text/html" },
        });
      }

      if (path === "/auth/raspberry_pi" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        const origin = body.get("origin") ?? "";
        if (origin.includes(DEVICE_REAUTH_INBAND)) {
          inbandRefreshed = true;
          return new Response(null, {
            status: 302,
            headers: { location: origin },
          });
        }
        if (origin.includes(DEVICE_REAUTH_LOOP)) {
          return new Response(reauthHtml(DEVICE_REAUTH_LOOP), {
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://id.raspberrypi.com/oauth2/authorize?client_id=test",
          },
        });
      }

      if (path.endsWith("/ice-configuration")) {
        return Response.json({
          iceServers: [{ urls: "stun:stun.example.com" }],
        });
      }

      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  server = null;
});

function makeClient(): ConnectClient {
  const baseUrl = `http://${server!.hostname ?? "localhost"}:${server!.port}`;
  return new ConnectClient({
    baseUrl,
    cookies: [
      {
        name: "_connect_session",
        value: "test",
        domain: server!.hostname ?? "localhost",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
      },
    ],
  });
}

describe("ConnectClient remote shell re-authentication handling", () => {
  test("checkShellReauthRequired detects reauth pages without posting", async () => {
    const client = makeClient();
    expect(await client.checkShellReauthRequired(DEVICE_REAUTH_REDIRECT)).toBe(true);
    expect(await client.checkShellReauthRequired(DEVICE_READY)).toBe(false);
    await expect(client.checkShellReauthRequired(DEVICE_SIGNIN)).rejects.toThrow(
      SessionExpiredError,
    );
  });

  test("throws ReauthRequiredError when reauth redirects to id.raspberrypi.com", async () => {
    const client = makeClient();
    let caught: unknown;
    try {
      await client.getShellSession(DEVICE_REAUTH_REDIRECT);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReauthRequiredError);
    expect(caught).toBeInstanceOf(SessionExpiredError);
    expect((caught as Error).message).toContain("re-authentication");
  });

  test("throws ReauthRequiredError when reauth response stays on the reauth page", async () => {
    const client = makeClient();
    let caught: unknown;
    try {
      await client.getShellSession(DEVICE_REAUTH_LOOP);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReauthRequiredError);
  });

  test("succeeds when in-band reauth refreshes the shell session", async () => {
    inbandRefreshed = false;
    const client = makeClient();
    const info = await client.getShellSession(DEVICE_REAUTH_INBAND);
    expect(info.csrf).toBe(CSRF);
    expect(info.ice.iceServers.length).toBeGreaterThan(0);
  });

  test("throws SessionExpiredError (not ReauthRequiredError) for the sign-in page", async () => {
    const client = makeClient();
    let caught: unknown;
    try {
      await client.getShellSession(DEVICE_SIGNIN);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionExpiredError);
    expect(caught).not.toBeInstanceOf(ReauthRequiredError);
  });
});
