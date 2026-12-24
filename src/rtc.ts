import type { RTCDataChannel } from "werift";
import { RTCPeerConnection } from "werift";
import type { ConnectClient } from "./connect.ts";
import { errorMessage, PishError } from "./errors.ts";
import type { Device, IceConfig } from "./html.ts";
import {
  collectMotdCommand,
  createMotdMarker,
  echoOffCommand,
  restoreEchoCommand,
} from "./motd.ts";

export interface OpenShellOptions {
  client: ConnectClient;
  device: Device;
  relayOnly?: boolean;
  /** How long to wait for the device's SDP answer. */
  timeoutMs?: number;
  /** How long to wait for the shell data channel after the answer arrives. */
  openTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface RtcSession {
  readonly device: Device;
  /** Resolves with a human-readable reason when the session ends. */
  readonly closed: Promise<string>;
  send(data: Buffer | string): boolean;
  setSize(cols: number, rows: number): void;
  onData(callback: (data: Buffer) => void): () => void;
  close(): Promise<void>;
}

interface NormalizedIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function normalizeIceServers(
  ice: IceConfig,
  relayOnly: boolean,
): NormalizedIceServer[] {
  const servers: NormalizedIceServer[] = [];
  for (const server of ice.iceServers) {
    let urls = Array.isArray(server.urls) ? [...server.urls] : [server.urls];
    if (relayOnly) {
      urls = urls.filter((url) => /^turns?:/i.test(url));
    }
    if (urls.length === 0) continue;
    const entry: NormalizedIceServer = {
      urls: urls.length === 1 ? urls[0]! : urls,
    };
    if (typeof server.username === "string" && server.username) {
      entry.username = server.username;
    }
    if (typeof server.credential === "string" && server.credential) {
      entry.credential = server.credential;
    }
    servers.push(entry);
  }
  return servers;
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PishError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function toBuffer(data: unknown): Buffer | Promise<Buffer> | null {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data
      .arrayBuffer()
      .then((buffer) => Buffer.from(new Uint8Array(buffer)));
  }
  return null;
}

export async function openShell(
  options: OpenShellOptions,
): Promise<RtcSession> {
  const { client, device } = options;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 45_000;
  const openTimeoutMs = options.openTimeoutMs ?? 25_000;
  const signal = options.signal;

  const info = await client.getShellSession(device.id, signal);

  const iceServers = normalizeIceServers(info.ice, options.relayOnly === true);
  if (options.relayOnly === true && iceServers.length === 0) {
    throw new PishError(
      "This account did not provide a TURN relay server; cannot use --relay right now.",
    );
  }

  let pc: RTCPeerConnection;
  try {
    pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: options.relayOnly === true ? "relay" : "all",
      iceUseDefaultStunServer: false,
    });
  } catch (error) {
    throw new PishError(
      `Could not create the WebRTC connection: ${errorMessage(error)}`,
    );
  }

  let connId: string | null = null;
  let deletePromise: Promise<void> | null = null;
  const deleteConnection = (): Promise<void> => {
    if (!connId) return Promise.resolve();
    if (!deletePromise) {
      deletePromise = client.deleteConnection(
        device.id,
        connId,
        info.csrf,
        info.referer,
      );
    }
    return deletePromise;
  };

  let finished = false;
  let closedReason = "";
  let resolveClosed!: (reason: string) => void;
  const closed = new Promise<string>((resolve) => {
    resolveClosed = resolve;
  });

  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  const finish = (reason: string): void => {
    if (finished) return;
    finished = true;
    closedReason = reason;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    resolveClosed(reason);
    try {
      void pc.close().catch(() => {});
    } catch {
      // Closing an already closed peer connection is harmless.
    }
    void deleteConnection().catch(() => {});
  };

  try {
    const shell = pc.createDataChannel("shell");

    const dataListeners = new Set<(data: Buffer) => void>();
    let bufferedData: Buffer[] = [];
    const emitData = (data: Buffer): void => {
      if (dataListeners.size === 0) {
        bufferedData.push(data);
        return;
      }
      for (const listener of dataListeners) {
        try {
          listener(data);
        } catch {
          // A failing output writer must not tear down the transport.
        }
      }
    };

    let shellOpen = false;
    let resolveShellOpen!: () => void;
    const shellOpenPromise = new Promise<void>((resolve) => {
      resolveShellOpen = resolve;
    });

    shell.onopen = () => {
      shellOpen = true;
      resolveShellOpen();
    };

    // While the MOTD prelude is running, shell output is intercepted instead
    // of being forwarded (or buffered for the terminal).
    let preludeSink: ((data: Buffer) => void) | null = null;
    const dispatchData = (data: Buffer): void => {
      if (preludeSink) preludeSink(data);
      else emitData(data);
    };

    shell.onmessage = (event: { data: unknown }) => {
      const converted = toBuffer(event.data);
      if (converted === null) return;
      if (converted instanceof Promise) {
        void converted.then(dispatchData).catch(() => {});
      } else {
        dispatchData(converted);
      }
    };
    shell.onclose = () => {
      finish("Remote shell closed.");
    };
    shell.onerror = () => {
      // onclose / peer connection state changes carry the fatal condition.
    };

    let resizeChannel: RTCDataChannel | undefined;
    let currentSize: { cols: number; rows: number } | null = null;

    const sendSize = (channel: RTCDataChannel): void => {
      if (!currentSize || channel.readyState !== "open") return;
      try {
        channel.send(
          JSON.stringify({ cols: currentSize.cols, rows: currentSize.rows }),
        );
      } catch {
        // The daemon will receive the next resize event, if any.
      }
    };

    const attachResizeChannel = (channel: RTCDataChannel): void => {
      resizeChannel = channel;
      channel.onopen = () => {
        if (resizeChannel === channel) sendSize(channel);
      };
      channel.onclose = () => {
        if (resizeChannel === channel) resizeChannel = undefined;
      };
      channel.onerror = () => {
        // Ignore; a new resize channel may be opened later.
      };
      channel.onmessage = () => {
        // The daemon's resize channel may emit status/sync messages; ignore.
      };
      if (channel.readyState === "open") sendSize(channel);
    };

    pc.ondatachannel = (event: { channel: RTCDataChannel }) => {
      const channel = event.channel;
      if (channel.label === "resize") attachResizeChannel(channel);
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "failed") {
        finish("WebRTC connection failed.");
      } else if (state === "closed") {
        finish("Connection closed.");
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === "failed") {
        finish("WebRTC connection failed.");
      }
    };

    let offerSdp: string;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const local = pc.localDescription;
      if (!local?.sdp) {
        throw new Error("local description is empty");
      }
      offerSdp = local.sdp;
    } catch (error) {
      throw new PishError(
        `Could not create the WebRTC offer: ${errorMessage(error)}`,
      );
    }

    connId = await client.postOffer(
      device.id,
      offerSdp,
      info.csrf,
      info.referer,
      signal,
    );

    log("Waiting for the device to answer...");
    const answer = await client.pollAnswer(
      device.id,
      connId,
      info.csrf,
      info.referer,
      { timeoutMs, signal },
    );

    if (answer.type !== "answer") {
      throw new PishError(
        `The device returned an unexpected WebRTC response ("${answer.type}").`,
      );
    }

    try {
      await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (error) {
      throw new PishError(
        `Could not apply the WebRTC answer from the device: ${errorMessage(error)}`,
      );
    }

    await raceWithTimeout(
      Promise.race([
        shellOpenPromise,
        closed.then((reason) => {
          throw new PishError(
            `Connection closed before the remote shell opened${reason ? ` (${reason})` : ""}.`,
          );
        }),
      ]),
      openTimeoutMs,
      "Connected to the signalling service, but the remote shell data channel did not open. The device may be unreachable through the available ICE servers.",
    );

    if (finished) {
      throw new PishError(`Connection closed: ${closedReason}`);
    }

    // The Connect daemon launches the login shell without PAM, so the MOTD
    // that ssh would print is missing. Fetch it over the shell before showing
    // anything to the user, temporarily disabling terminal echo so the
    // commands used to read it stay hidden.
    if (shell.readyState === "open") {
      bufferedData = [];
      const marker = createMotdMarker();
      const markerBytes = Buffer.from(marker, "utf8");
      await new Promise<void>((resolve) => {
        let phase: "ready" | "collect" = "ready";
        let accumulated = Buffer.alloc(0);
        let settled = false;
        const finishPrelude = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          preludeSink = null;
          resolve();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          // Restore echo and let the shell paint a fresh prompt.
          if (shell.readyState === "open") {
            try {
              shell.send(restoreEchoCommand());
            } catch {
              // The shell is closing; onclose/connection state handles it.
            }
          }
          finishPrelude();
        }, 5_000);
        void closed.then(() => finishPrelude());
        if (signal?.aborted) {
          finishPrelude();
          return;
        }
        preludeSink = (data: Buffer): void => {
          if (settled) return;
          accumulated = Buffer.concat([accumulated, data]);
          const markerIndex = accumulated.indexOf(markerBytes);
          if (markerIndex === -1) return;
          if (phase === "ready") {
            phase = "collect";
            accumulated = Buffer.alloc(0);
            try {
              shell.send(collectMotdCommand(marker));
            } catch {
              finishPrelude();
            }
            return;
          }
          // The collect command prints a newline, then the marker, then
          // immediately lets the shell print its final prompt.
          let banner = accumulated.subarray(0, markerIndex);
          if (banner.length > 0 && banner[banner.length - 1] === 0x0a) {
            banner = banner.subarray(0, banner.length - 1);
          }
          const remainder = accumulated.subarray(
            markerIndex + markerBytes.length,
          );
          preludeSink = null;
          settled = true;
          clearTimeout(timer);
          if (banner.length > 0) emitData(Buffer.from(banner));
          if (remainder.length > 0) emitData(Buffer.from(remainder));
          resolve();
        };
        try {
          shell.send(echoOffCommand(marker));
        } catch {
          finishPrelude();
        }
      });
    }
    if (finished) {
      throw new PishError(`Connection closed: ${closedReason}`);
    }

    // Keep the NAT / relay path alive on quiet sessions using the same
    // keepalive endpoint as the Raspberry Pi Connect web shell. (Sending data
    // on the shell channel itself would inject bytes into the remote terminal.)
    keepaliveTimer = setInterval(() => {
      if (finished) return;
      void client
        .checkDeviceAlive(device.id)
        .then((alive) => {
          if (!alive) finish("Connection closed.");
        })
        .catch(() => {});
    }, 60_000);
    if (typeof keepaliveTimer === "object" && "unref" in keepaliveTimer) {
      keepaliveTimer.unref();
    }

    const session: RtcSession = {
      device,
      closed,
      send(data: Buffer | string): boolean {
        if (finished || shell.readyState !== "open") return false;
        const buffer =
          typeof data === "string" ? Buffer.from(data, "utf8") : data;
        try {
          // Keep individual SCTP messages small enough for the remote peer's
          // advertised maximum message size.
          for (let offset = 0; offset < buffer.length; offset += 16_000) {
            shell.send(buffer.subarray(offset, offset + 16_000));
          }
          return true;
        } catch {
          return false;
        }
      },
      setSize(cols: number, rows: number): void {
        const c = Math.floor(cols);
        const r = Math.floor(rows);
        if (!Number.isFinite(c) || !Number.isFinite(r) || c < 1 || r < 1)
          return;
        if (currentSize && currentSize.cols === c && currentSize.rows === r)
          return;
        currentSize = { cols: c, rows: r };
        if (resizeChannel) sendSize(resizeChannel);
      },
      onData(callback: (data: Buffer) => void): () => void {
        dataListeners.add(callback);
        if (bufferedData.length > 0) {
          const pending = bufferedData;
          bufferedData = [];
          for (const chunk of pending) {
            try {
              callback(chunk);
            } catch {
              // Ignore writer failures.
            }
          }
        }
        return () => {
          dataListeners.delete(callback);
        };
      },
      async close(): Promise<void> {
        finish("Disconnected.");
        await deleteConnection().catch(() => {});
      },
    };

    return session;
  } catch (error) {
    finish("Connection failed.");
    await deleteConnection().catch(() => {});
    throw error;
  }
}
