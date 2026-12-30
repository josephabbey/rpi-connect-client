#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const binaryPath = join(root, "vendor", "pish");
const devEntry = join(root, "src", "cli.ts");
const args = process.argv.slice(2);

let result;
if (existsSync(binaryPath)) {
  result = spawnSync(binaryPath, args, { stdio: "inherit" });
} else if (existsSync(devEntry)) {
  result = spawnSync("bun", ["run", devEntry, ...args], { stdio: "inherit" });
} else {
  process.stderr.write(
    `pish: standalone binary not found at ${binaryPath}.\n` +
      'Run "npm rebuild pish" to download it, or install with:\n' +
      "  curl -fsSL https://raw.githubusercontent.com/josephabbey/rpi-connect-client/main/scripts/install.sh | sh\n",
  );
  process.exit(1);
}

if (result.error) {
  process.stderr.write(`pish: failed to start: ${result.error.message}\n`);
  process.exit(1);
}

if (result.signal) {
  process.kill(process.pid, result.signal);
}

process.exit(result.status ?? 1);
