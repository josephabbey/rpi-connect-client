import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseDevicesPage } from "../src/html.ts";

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
});
