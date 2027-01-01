#!/usr/bin/env bun
import { autoRefreshSession, signIn } from "./auth.ts";
import type { Session } from "./config.ts";
import {
  clearSession,
  loadSession,
  saveCookies,
  saveSession,
  sessionPath,
} from "./config.ts";
import type { Device } from "./connect.ts";
import { ConnectClient } from "./connect.ts";
import {
  CancelledError,
  PishError,
  SessionExpiredError,
  errorMessage,
} from "./errors.ts";
import type { RtcSession } from "./rtc.ts";
import { openShell } from "./rtc.ts";
import { runTerminal } from "./terminal.ts";

export const VERSION = "1.0.2";

export const USAGE = `pish ${VERSION} — Raspberry Pi Connect remote shell

Usage:
  pish signin [--browser <path>]   Sign in with a Raspberry Pi ID (opens a browser)
  pish <device> [--relay]          Open a remote shell on a device (name or ID)
  pish devices                     List devices on this account
  pish completions <shell>         Print shell completions (bash, zsh, fish)
  pish signout                     Remove the saved session and browser profile
  pish --help                      Show this help
  pish --version                   Show the version

Examples:
  pish signin
  pish raspberrypi

Environment:
  PISH_BROWSER       Chromium-based browser to use for sign-in
  PISH_CONFIG_DIR    Directory for the session and browser profile
                     (default: ~/.config/pish)
`;

const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
type CompletionShell = (typeof COMPLETION_SHELLS)[number];

function completionScript(shell: CompletionShell): string {
  if (shell === "bash") {
    return `# Bash completion for pish
_pish_completions() {
  local cur prev command
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  command="\${COMP_WORDS[1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "signin sign-in login devices ls signout sign-out logout completions help --help --version $(pish devices 2>/dev/null | awk 'NR > 1 {print $1}')" -- "$cur") )
  elif [[ "$command" == "completions" && \${COMP_CWORD} -eq 2 ]]; then
    COMPREPLY=( $(compgen -W "bash zsh fish" -- "$cur") )
  elif [[ "$command" == "signin" || "$command" == "sign-in" || "$command" == "login" ]]; then
    if [[ "$prev" == "--browser" ]]; then return; fi
    COMPREPLY=( $(compgen -W "--force --browser --help" -- "$cur") )
  elif [[ "$command" != "devices" && "$command" != "ls" && "$command" != "signout" && "$command" != "sign-out" && "$command" != "logout" ]]; then
    COMPREPLY=( $(compgen -W "--relay --help" -- "$cur") )
  fi
}
complete -F _pish_completions pish
`;
  }
  if (shell === "zsh") {
    return `#compdef pish
_pish() {
  local -a commands
  commands=(
    'signin:Sign in' 'sign-in:Sign in' 'login:Sign in'
    'devices:List devices' 'ls:List devices'
    'signout:Sign out' 'sign-out:Sign out' 'logout:Sign out'
    'completions:Print shell completions' 'help:Show help'
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
  elif [[ \${words[2]} == completions ]] && (( CURRENT == 3 )); then
    _values 'shell' bash zsh fish
  elif [[ \${words[2]} == (signin|sign-in|login) ]]; then
    _arguments '--force[Force a fresh sign-in]' '--browser[Browser executable]:path:' '-h[Show help]' '--help[Show help]'
  elif (( CURRENT == 2 )); then
    local -a devices
    devices=(\${(f)"$(pish devices 2>/dev/null | awk 'NR > 1 {print $1}')"})
    _describe 'device' devices
    _arguments '--relay[Force traffic through a TURN relay]' '-h[Show help]' '--help[Show help]'
  else
    _arguments '--relay[Force traffic through a TURN relay]' '-h[Show help]' '--help[Show help]'
  fi
}
_pish "$@"
`;
  }
  return `# Fish completion for pish
complete -c pish -f
complete -c pish -n '__fish_use_subcommand' -a 'signin sign-in login' -d 'Sign in'
complete -c pish -n '__fish_use_subcommand' -a 'devices ls' -d 'List devices'
complete -c pish -n '__fish_use_subcommand' -a 'signout sign-out logout' -d 'Sign out'
complete -c pish -n '__fish_use_subcommand' -a completions -d 'Print shell completions'
complete -c pish -n '__fish_seen_subcommand_from completions' -a 'bash zsh fish'
complete -c pish -n '__fish_use_subcommand' -a '(pish devices 2>/dev/null | awk "NR > 1 {print \$1}")' -d 'Device'
complete -c pish -n '__fish_seen_subcommand_from signin sign-in login' -l force -d 'Force a fresh sign-in'
complete -c pish -n '__fish_seen_subcommand_from signin sign-in login' -l browser -r -d 'Browser executable'
complete -c pish -n '__fish_seen_subcommand_from signin sign-in login' -s h -l help -d 'Show help'
complete -c pish -n 'not __fish_seen_subcommand_from signin sign-in login devices ls signout sign-out logout completions' -l relay -d 'Force traffic through a TURN relay'
complete -c pish -s h -l help -d 'Show help'
complete -c pish -s v -l version -d 'Show version'
`;
}

async function commandCompletions(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    writeOut("Usage: pish completions <bash|zsh|fish>\n\nPrint shell completion definitions to stdout.\n");
    return 0;
  }
  const shell = args[0];
  if (args.length !== 1 || !COMPLETION_SHELLS.includes(shell as CompletionShell)) {
    throw new PishError("Usage: pish completions <bash|zsh|fish>");
  }
  writeOut(completionScript(shell as CompletionShell));
  return 0;
}

function writeOut(text: string): void {
  process.stdout.write(text);
}

function writeErr(text: string): void {
  process.stderr.write(text);
}

/**
 * Try to renew an expired Connect session silently using the Raspberry Pi ID
 * session in the persistent browser profile. Returns the refreshed session
 * or null when a manual sign-in is needed.
 */
async function tryAutoRefresh(
  options: { targetPath?: string } = {},
): Promise<Session | null> {
  try {
    return await autoRefreshSession({
      targetPath: options.targetPath,
      onStatus: (message) => writeErr(`${message}\n`),
    });
  } catch {
    return null;
  }
}

/** Load the saved session, refreshing it automatically if it has expired. */
async function loadUsableSession(): Promise<Session | null> {
  let session: Session | null = null;
  try {
    session = loadSession();
  } catch {
    session = null;
  }
  if (session) return session;
  // No saved session: the browser profile may still hold a valid Raspberry Pi
  // ID session, in which case we can create a Connect session silently.
  return tryAutoRefresh();
}

function persistClientCookies(client: ConnectClient): void {
  if (!client.cookiesDirty) return;
  try {
    saveCookies(client.getCookies());
    client.markCookiesClean();
  } catch {
    // Cookie persistence is best effort.
  }
}

async function helpFor(
  command: "signin" | "devices" | "signout",
): Promise<number> {
  if (command === "signin") {
    writeOut(`Usage: pish signin [--force] [--browser <path>]

Opens a Chromium-based browser window on https://connect.raspberrypi.com.
Sign in with your Raspberry Pi ID (including any verification step) and the
window closes automatically once the session is ready. The browser profile is
kept in the pish config directory, so the Raspberry Pi ID session can renew
the Connect session later automatically (headlessly) when it expires.

Options:
  --force            Force a fresh manual sign-in in the browser
  --browser <path>   Use a specific Chromium/Chrome executable
`);
  } else if (command === "devices") {
    writeOut(
      "Usage: pish devices\n\nList the devices on the signed-in Connect account.\n",
    );
  } else {
    writeOut(
      "Usage: pish signout\n\nRemove the saved session cookies and the local sign-in browser profile.\n",
    );
  }
  return 0;
}

function parseSignInArgs(args: string[]): {
  browserPath?: string;
  help?: boolean;
  force?: boolean;
} {
  let browserPath: string | undefined;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") return { help: true };
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--browser") {
      const value = args[++i];
      if (!value) throw new PishError("Option --browser requires a path.");
      browserPath = value;
      continue;
    }
    if (arg.startsWith("--browser=")) {
      const value = arg.slice("--browser=".length);
      if (!value) throw new PishError("Option --browser requires a path.");
      browserPath = value;
      continue;
    }
    if (arg.startsWith("-"))
      throw new PishError(`Unknown option for signin: ${arg}`);
    throw new PishError(`Unexpected argument for signin: ${arg}`);
  }
  return { browserPath, force };
}

async function commandSignIn(args: string[]): Promise<number> {
  const parsed = parseSignInArgs(args);
  if (parsed.help) return helpFor("signin");

  const session = await signIn({
    browserPath: parsed.browserPath,
    force: parsed.force === true,
    onStatus: (message) => writeErr(`${message}\n`),
  });

  writeOut(
    `Signed in to Raspberry Pi Connect. Session saved to ${sessionPath()} (${session.cookies.length} cookies).\n` +
      'Run "pish devices" to see your devices, or "pish <device>" to connect.\n',
  );
  return 0;
}

async function commandSignOut(args: string[]): Promise<number> {
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") return helpFor("signout");
    throw new PishError(`Unexpected argument for signout: ${arg}`);
  }
  const session = loadSessionExists();
  clearSession({ profile: true });
  if (session)
    writeOut("Signed out. Local session and browser profile removed.\n");
  else writeOut("Signed out. Local browser profile removed.\n");
  return 0;
}

function loadSessionExists(): boolean {
  try {
    return loadSession() !== null;
  } catch {
    return true;
  }
}

function formatDevices(devices: Device[]): string {
  if (devices.length === 0) return "No devices found on this account.\n";
  const headers = ["NAME", "STATUS", "SHELL", "VERSION", "ID"];
  const rows = devices.map((device) => [
    device.name || device.id,
    device.online ? "online" : "offline",
    device.shell ? "yes" : "no",
    device.version || "-",
    device.id,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index]!.length)),
  );
  const renderRow = (row: string[]): string =>
    row
      .map((cell, index) =>
        index === row.length - 1 ? cell : cell.padEnd(widths[index]!),
      )
      .join("  ")
      .trimEnd();
  return [renderRow(headers), ...rows.map(renderRow)].join("\n") + "\n";
}

async function commandDevices(args: string[]): Promise<number> {
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") return helpFor("devices");
    throw new PishError(`Unexpected argument for devices: ${arg}`);
  }
  const session = await loadUsableSession();
  if (!session) {
    throw new PishError('Not signed in.\nRun "pish signin" to sign in.');
  }
  let client = new ConnectClient({ cookies: session.cookies });
  try {
    let devices: Device[];
    try {
      devices = await client.devices();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      // The Connect session expired; renew it silently from the ID session.
      const refreshed = await tryAutoRefresh();
      if (!refreshed) throw error;
      client = new ConnectClient({ cookies: refreshed.cookies });
      devices = await client.devices();
    }
    writeOut(formatDevices(devices));
    persistClientCookies(client);
    return 0;
  } catch (error) {
    persistClientCookies(client);
    throw error;
  }
}

function findDevice(devices: Device[], query: string): Device | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const bare = lower.endsWith(".local") ? lower.slice(0, -6) : lower;

  const byId =
    devices.find((device) => device.id === trimmed) ??
    devices.find((device) => device.id.toLowerCase() === lower);
  if (byId) return byId;

  const byName = devices.find((device) => device.name.toLowerCase() === lower);
  if (byName) return byName;

  return (
    devices.find((device) => {
      const name = device.name.toLowerCase();
      const stripped = name.endsWith(".local") ? name.slice(0, -6) : name;
      return stripped === bare;
    }) ?? null
  );
}

async function commandConnect(args: string[]): Promise<number> {
  let relayOnly = false;
  let deviceQuery: string | undefined;

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      writeOut(USAGE);
      return 0;
    }
    if (arg === "--relay") {
      relayOnly = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new PishError(`Unknown option: ${arg}`);
    }
    if (deviceQuery !== undefined) {
      throw new PishError("Only one device can be specified.");
    }
    deviceQuery = arg;
  }

  if (!deviceQuery) {
    throw new PishError(
      'Specify a device name or ID. Run "pish --help" for usage.',
    );
  }

  const session = await loadUsableSession();
  if (!session) {
    throw new PishError('Not signed in.\nRun "pish signin" to sign in.');
  }

  let client = new ConnectClient({ cookies: session.cookies });
  let persistCookies = (): void => persistClientCookies(client);

  let target: Device | null;
  try {
    let devices: Device[];
    try {
      devices = await client.devices();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) throw error;
      // The Connect session expired; renew it silently from the ID session.
      const refreshed = await tryAutoRefresh();
      if (!refreshed) throw error;
      client = new ConnectClient({ cookies: refreshed.cookies });
      persistCookies = (): void => persistClientCookies(client);
      devices = await client.devices();
    }
    persistCookies();
    target = findDevice(devices, deviceQuery);
    if (!target) {
      const available = devices
        .map((device) => device.name || device.id)
        .sort((a, b) => a.localeCompare(b));
      throw new PishError(
        available.length === 0
          ? `No device named "${deviceQuery}" was found, and this account has no devices.`
          : `No device named "${deviceQuery}" was found. Available devices: ${available.join(", ")}.`,
      );
    }
    if (!target.online) {
      throw new PishError(
        `Device "${target.name || target.id}" is offline. Make sure it is powered on and rpi-connect is running.`,
      );
    }
  } catch (error) {
    persistCookies();
    throw error;
  }

  const controller = new AbortController();
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    controller.abort();
  };
  process.once("SIGINT", onSigint);

  let rtcSession: RtcSession | null = null;
  writeErr(`Connecting to ${target.name || target.id}...\n`);
  try {
    try {
      rtcSession = await openShell({
        client,
        device: target,
        relayOnly,
        signal: controller.signal,
        log: (message) => writeErr(`${message}\n`),
      });
    } catch (error) {
      if (
        !(error instanceof SessionExpiredError) ||
        interrupted ||
        controller.signal.aborted
      ) {
        throw error;
      }
      // Opening the shell can require a fresh Raspberry Pi ID re-authentication
      // even when /devices still accepts the session cookie.
      const refreshed = await tryAutoRefresh({
        targetPath: `/devices/${encodeURIComponent(target.id)}/remote-shell-session`,
      });
      if (!refreshed) throw error;
      client = new ConnectClient({ cookies: refreshed.cookies });
      persistCookies = (): void => persistClientCookies(client);
      rtcSession = await openShell({
        client,
        device: target,
        relayOnly,
        signal: controller.signal,
        log: (message) => writeErr(`${message}\n`),
      });
    }
    process.off("SIGINT", onSigint);
    persistCookies();

    const reason = await runTerminal(rtcSession);
    persistCookies();
    if (reason && reason !== "Disconnected.") {
      writeErr(`${reason}\n`);
    }
    return 0;
  } catch (error) {
    process.off("SIGINT", onSigint);
    persistCookies();
    if (
      interrupted ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw new CancelledError();
    }
    throw error;
  } finally {
    if (rtcSession) {
      await rtcSession.close().catch(() => {});
    }
    persistCookies();
  }
}

async function dispatch(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    writeErr(USAGE);
    return 1;
  }

  const first = argv[0]!;
  if (first === "-h" || first === "--help" || first === "help") {
    writeOut(USAGE);
    return 0;
  }
  if (first === "-v" || first === "--version" || first === "version") {
    writeOut(`pish ${VERSION}\n`);
    return 0;
  }
  if (first === "signin" || first === "sign-in" || first === "login") {
    return commandSignIn(argv.slice(1));
  }
  if (first === "signout" || first === "sign-out" || first === "logout") {
    return commandSignOut(argv.slice(1));
  }
  if (first === "devices" || first === "ls") {
    return commandDevices(argv.slice(1));
  }
  if (first === "completions") {
    return commandCompletions(argv.slice(1));
  }
  return commandConnect(argv);
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    return await dispatch(argv);
  } catch (error) {
    if (error instanceof CancelledError) {
      if (error.message && error.message !== "Cancelled.") {
        writeErr(`pish: ${error.message}\n`);
      }
      return 130;
    }
    if (error instanceof PishError) {
      writeErr(
        error.message
          .split("\n")
          .map((line) => `pish: ${line}`)
          .join("\n") + "\n",
      );
      return 1;
    }
    if (error instanceof Error && error.name === "AbortError") {
      return 130;
    }
    if (process.env.PISH_DEBUG) {
      writeErr(
        `pish: ${error instanceof Error && error.stack ? error.stack : String(error)}\n`,
      );
    } else {
      writeErr(`pish: ${errorMessage(error)}\n`);
    }
    return 1;
  }
}

function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, 100);
    try {
      if (stream.writable) {
        stream.write("", () => {
          clearTimeout(timer);
          done();
        });
      } else {
        clearTimeout(timer);
        done();
      }
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  process.exit(code);
}
