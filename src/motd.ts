/**
 * Helpers for reading the device's login MOTD over the remote shell.
 *
 * SSH on Debian/Raspberry Pi OS shows the pam_motd output: the dynamically
 * generated /run/motd.dynamic followed by the static /etc/motd. The Connect
 * daemon starts the shell directly, bypassing PAM, so pish fetches those files
 * over the shell and prints them before handing the terminal to the user.
 */

export function createMotdMarker(): string {
  const id = crypto.randomUUID().replace(/-/g, "");
  return `__PISH_MOTD_${id}__`;
}

function markerPrintf(marker: string): string {
  // Split the marker across two printf arguments so the echoed command line
  // never contains the full marker when echo is still enabled.
  const middle = Math.ceil(marker.length / 2);
  const first = marker.slice(0, middle);
  const second = marker.slice(middle);
  return `printf '\\n%s%s' '${first}' '${second}'`;
}

export function echoOffCommand(marker: string): string {
  return `stty -echo 2>/dev/null; ${markerPrintf(marker)}\n`;
}

export function collectMotdCommand(marker: string): string {
  return (
    "/bin/sh -c 'cat /run/motd.dynamic 2>/dev/null; " +
    `cat /etc/motd 2>/dev/null'; ` +
    `stty echo 2>/dev/null; ${markerPrintf(marker)}\n`
  );
}

export function restoreEchoCommand(): string {
  return "stty echo 2>/dev/null\n";
}
