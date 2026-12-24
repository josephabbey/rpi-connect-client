import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RTCPeerConnection } from "werift";
import { ConnectClient } from "../src/connect.ts";
import type { Device } from "../src/html.ts";
import { openShell } from "../src/rtc.ts";

const DEVICE_ID = "22222222-aaaa-4bbb-8ccc-000000000002";
const CSRF = "test-csrf-token";
const MOCK_MOTD = "Linux netley 6.18\r\nRuined Abbeys\r\n";
const MOCK_PROMPT = "pi@netley:~$ ";

function preludeMarker(command: string): string | null {
  const match = /printf '\\n%s%s' '([^']*)' '([^']*)'/.exec(command);
  return match ? `${match[1]}${match[2]}` : null;
}

interface PendingConnection {
  offer: { type: string; sdp: string };
  answer: { type: string; sdp: string } | null;
}

let pendingEntry: PendingConnection | null = null;

const devicesHtml = `<!doctype html>
<html>
<head><meta name="csrf-token" content="${CSRF}" /><title>Devices – Raspberry Pi Connect</title></head>
<body>
<table>
  <tbody>
    <tr>
      <td><a href="/devices/${DEVICE_ID}">netley</a></td>
      <td><div>Online</div></td>
    </tr>
  </tbody>
</table>
</body>
</html>`;

function shellSessionHtml(iceJson: string): string {
  return `<!doctype html>
<html>
<head><meta name="csrf-token" content="${CSRF}" /></head>
<body>
<div data-controller="shell"
     data-shell-ice-configuration-value='${iceJson}'>
</div>
</body>
</html>`;
}

let server: ReturnType<typeof Bun.serve> | null = null;
let device: RTCPeerConnection | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/devices" && request.method === "GET") {
        return new Response(devicesHtml, {
          headers: { "content-type": "text/html" },
        });
      }

      const shellMatch = /^\/devices\/[^/]+\/remote-shell-session$/.exec(path);
      if (shellMatch && request.method === "GET") {
        const ice = JSON.stringify({ iceServers: [] });
        return new Response(shellSessionHtml(ice), {
          headers: { "content-type": "text/html" },
        });
      }

      const iceMatch = /^\/devices\/[^/]+\/ice-configuration$/.exec(path);
      if (iceMatch && request.method === "GET") {
        return Response.json({ iceServers: [] });
      }

      const connsMatch = /^\/devices\/([^/]+)\/shell\/connections$/.exec(path);
      if (connsMatch && request.method === "POST") {
        const body = (await request.json()) as { type: string; sdp: string };
        if (body?.type !== "offer" || typeof body.sdp !== "string") {
          return Response.json({ error: "invalid offer" }, { status: 400 });
        }
        const id = `conn-abc`;
        const entry: PendingConnection = { offer: body, answer: null };
        pendingEntry = entry;
        return new Response(JSON.stringify({ id }), {
          status: 201,
          headers: {
            "content-type": "application/json",
            location: `/devices/${connsMatch[1]}/connections/${id}`,
          },
        });
      }

      const connMatch = /^\/devices\/[^/]+\/connections\/([^/?#]+)$/.exec(path);
      if (connMatch) {
        // The poller looks up by connId, but we stored nothing. Instead find
        // the single pending entry.
        if (request.method === "GET") {
          if (!pendingEntry || !pendingEntry.answer)
            return new Response(null, { status: 204 });
          return Response.json({ id: "conn-abc", answer: pendingEntry.answer });
        }
        if (request.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
      }

      return new Response("not found", { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  server = null;
  void device?.close().catch(() => {});
  device = null;
  pendingEntry = null;
});

function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (cond()) return resolve();
      if (Date.now() - started > timeoutMs)
        return reject(new Error("waitFor timed out"));
      setTimeout(check, 50);
    };
    check();
  });
}

describe("openShell end-to-end against a mock signaling server", () => {
  test("opens a shell, receives the resize channel and echoes data", async () => {
    expect(server).not.toBeNull();
    const baseUrl = `http://${server!.hostname ?? "localhost"}:${server!.port}`;

    // The "device" side: a werift peer that will receive the client's offer.
    // When the client's "shell" channel arrives it opens "resize" (like the
    // daemon) and echoes every shell message back.
    const dev = new RTCPeerConnection({ iceServers: [] });
    device = dev;
    const resizeRequests: string[] = [];
    let shellBytes: Buffer = Buffer.alloc(0);
    let shellChannel: any = null;
    let resizeChannel: any = null;

    dev.ondatachannel = (event: { channel: any }) => {
      const channel = event.channel;
      if (channel.label === "shell") {
        shellChannel = channel;
        channel.onopen = () => {
          // Simulate the shell prompt that appears before the MOTD prelude.
          channel.send(MOCK_PROMPT);
          // The daemon creates the "resize" channel once the shell is up.
          resizeChannel = dev.createDataChannel("resize");
          resizeChannel.onmessage = (message: any) => {
            resizeRequests.push(String(message.data));
          };
          resizeChannel.onopen = () => {};
        };
        channel.onmessage = (message: any) => {
          const text =
            typeof message.data === "string"
              ? message.data
              : Buffer.from(message.data).toString("utf8");
          const marker = preludeMarker(text);
          if (marker) {
            if (text.includes("cat /run/motd.dynamic")) {
              // The shell prints the MOTD, then the marker, then its prompt.
              channel.send(`${MOCK_MOTD}\n${marker}${MOCK_PROMPT}`);
            } else {
              channel.send(`\n${marker}`);
            }
            return;
          }
          shellBytes = Buffer.concat([shellBytes, Buffer.from(message.data)]);
          channel.send(message.data);
        };
      }
    };

    const client = new ConnectClient({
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

    const deviceInfo: Device = {
      id: DEVICE_ID,
      name: "netley",
      online: true,
      shell: true,
      version: "2.14.0",
    };

    // Start openShell; it will POST an offer and then poll for an answer.
    const openPromise = openShell({
      client,
      device: deviceInfo,
      openTimeoutMs: 15_000,
      timeoutMs: 15_000,
    });

    // Wait for the mock to store the connection entry, then feed the offer
    // to the device and create an answer that the poller can see.
    await waitFor(() => pendingEntry !== null);
    const entry = pendingEntry!;
    expect(entry.offer.type).toBe("offer");
    expect(entry.offer.sdp).toContain("webrtc-datachannel");

    await dev.setRemoteDescription({
      type: "offer",
      sdp: entry.offer.sdp,
    } as any);
    // The device's ondatachannel for "shell" should fire now.
    const answer = await dev.createAnswer();
    await dev.setLocalDescription(answer);
    const local = (dev as any).localDescription;
    entry.answer = { type: "answer", sdp: local.sdp };

    const session = await openPromise;

    try {
      // The shell data channel should open on both sides.
      await waitFor(() => shellChannel?.readyState === "open");
      await Bun.sleep(200);

      // The client should have received the daemon-style resize channel and
      // send the terminal size as JSON.
      await waitFor(() => resizeChannel?.readyState === "open");
      session.setSize(132, 43);
      await Bun.sleep(300);
      expect(resizeRequests.some((r) => r.includes('"cols":132'))).toBe(true);
      expect(resizeRequests.some((r) => r.includes('"rows":43'))).toBe(true);

      // Data sent through the session must be echoed back by the device.
      const received: Buffer[] = [];
      const off = session.onData((data) => received.push(data));
      // The login MOTD is buffered until the terminal attaches, and the
      // prelude commands themselves are hidden.
      const initial = Buffer.concat(received).toString("utf8");
      expect(initial).toContain("Ruined Abbeys");
      expect(initial).not.toContain("stty -echo");
      const payload = Buffer.from("hello pish\n");
      expect(session.send(payload)).toBe(true);
      await Bun.sleep(500);
      off();

      const echoed = Buffer.concat(received);
      expect(echoed.toString("utf8")).toContain("hello pish");
      expect(shellBytes.toString("utf8")).toContain("hello pish");
      expect(shellBytes.toString("utf8")).not.toContain("stty -echo");
    } finally {
      await session.close().catch(() => {});
    }
  });
});
