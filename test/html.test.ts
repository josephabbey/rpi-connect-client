import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isReauthPage, isSignInPage, parseDevicesPage } from "../src/html.ts";

const fixtureHtml = readFileSync(
  new URL("./devices_page.html", import.meta.url),
  "utf8",
);

describe("HTML Parser", () => {
  test("parses devices page fixture", () => {
    const devices = parseDevicesPage(fixtureHtml);
    expect(devices).toEqual([
      {
        id: "11111111-aaaa-4bbb-8ccc-000000000001",
        name: "Tom's Pi & <lab>",
        online: false,
        shell: false,
        version: "2.14.0",
      },
      {
        id: "22222222-aaaa-4bbb-8ccc-000000000002",
        name: "kitchen-pi",
        online: true,
        shell: true,
        version: "2.13.1",
      },
      {
        id: "33333333-aaaa-4bbb-8ccc-000000000003",
        name: "u automatů (hall)",
        online: true,
        shell: false,
        version: "2.14.0",
      },
    ]);
  });

  test("parses devices with empty account", () => {
    const html =
      "<html><body><main><p>You have no devices yet.</p></main></body></html>";
    const devices = parseDevicesPage(html);
    expect(devices).toEqual([]);
  });

  test("distinguishes re-authentication page from sign-in page", () => {
    const reauthHtml = `<!doctype html>
<html>
<head><title>Reauthenticating with Raspberry Pi ID – Raspberry Pi Connect</title></head>
<body>
  <form name="reauth" data-turbo="false" class="button_to" method="post" action="/auth/raspberry_pi">
    <button class="button button--primary block mx-auto" type="submit">Continue</button>
    <input type="hidden" name="authenticity_token" value="tok" />
    <input type="hidden" name="origin" value="/devices/abc/remote-shell-session" />
  </form>
</body>
</html>`;
    const signInHtml = `<!doctype html>
<html>
<head><title>Sign in with your Raspberry Pi ID – Raspberry Pi Connect</title></head>
<body>
  <form method="post" action="/auth/raspberry_pi">
    <button class="button button--primary" type="submit">Sign in</button>
  </form>
</body>
</html>`;

    expect(isReauthPage(reauthHtml)).toBe(true);
    expect(isSignInPage(reauthHtml)).toBe(false);

    expect(isReauthPage(signInHtml)).toBe(false);
    expect(isSignInPage(signInHtml)).toBe(true);

    expect(isReauthPage(fixtureHtml)).toBe(false);
    expect(isSignInPage(fixtureHtml)).toBe(false);
  });
});
