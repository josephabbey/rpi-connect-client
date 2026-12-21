import type { ReadStream, WriteStream } from "node:tty";
import type { RtcSession } from "./rtc.ts";

export interface TerminalOptions {
  stdin?: NodeJS.ReadStream & Partial<ReadStream>;
  stdout?: NodeJS.WriteStream & Partial<WriteStream>;
  stderr?: NodeJS.WriteStream & Partial<WriteStream>;
}

function terminalSize(stdout: { columns?: number; rows?: number }): {
  cols: number;
  rows: number;
} {
  const cols =
    typeof stdout.columns === "number" && stdout.columns > 0
      ? Math.floor(stdout.columns)
      : 80;
  const rows =
    typeof stdout.rows === "number" && stdout.rows > 0
      ? Math.floor(stdout.rows)
      : 24;
  return { cols, rows };
}

/**
 * Bridges the local terminal (raw stdin/stdout and window size changes) to an
 * open remote shell session. Resolves with the session's close reason.
 */
export async function runTerminal(
  session: RtcSession,
  options: TerminalOptions = {},
): Promise<string> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const interactive = Boolean(stdin.isTTY);

  let rawEnabled = false;
  const setRaw = (enabled: boolean): void => {
    if (!interactive || typeof stdin.setRawMode !== "function") return;
    try {
      stdin.setRawMode(enabled);
      rawEnabled = enabled;
    } catch {
      rawEnabled = false;
    }
  };

  const sendCurrentSize = (): void => {
    const size = terminalSize(stdout);
    session.setSize(size.cols, size.rows);
  };

  const onStdoutResize = (): void => sendCurrentSize();
  const onSigwinch = (): void => sendCurrentSize();

  const onData = (chunk: Buffer | string): void => {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (data.length > 0) session.send(data);
  };

  const offData = session.onData((data) => {
    stdout.write(data);
  });

  let stdinEndTimer: ReturnType<typeof setTimeout> | null = null;
  const onStdinEnd = (): void => {
    if (interactive) return;
    // Piped input has no half-close on a data channel; give the remote shell a
    // brief moment to emit its final output before hanging up.
    stdinEndTimer = setTimeout(() => {
      void session.close();
    }, 500);
  };

  const onSignal = (): void => {
    void session.close();
  };

  try {
    setRaw(true);
    stdout.on("resize", onStdoutResize);
    process.on("SIGWINCH", onSigwinch);
    process.once("SIGTERM", onSignal);
    process.once("SIGHUP", onSignal);
    process.once("SIGINT", onSignal);

    sendCurrentSize();
    stdin.on("data", onData);
    stdin.on("end", onStdinEnd);
    stdin.resume();
  } catch (error) {
    setRaw(false);
    offData();
    throw error;
  }

  try {
    return await session.closed;
  } finally {
    if (stdinEndTimer) clearTimeout(stdinEndTimer);
    stdout.off("resize", onStdoutResize);
    process.off("SIGWINCH", onSigwinch);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    process.off("SIGINT", onSignal);
    stdin.off("data", onData);
    stdin.off("end", onStdinEnd);
    offData();
    if (rawEnabled) {
      try {
        stdin.setRawMode(false);
      } catch {
        // Best effort restoration.
      }
      rawEnabled = false;
    }
    try {
      stdin.pause();
    } catch {
      // Ignore.
    }
    await session.close().catch(() => {});
  }
}
