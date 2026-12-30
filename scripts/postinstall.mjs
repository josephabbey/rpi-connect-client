#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

if (process.env.PISH_SKIP_DOWNLOAD === "1") {
  process.exit(0);
}

// Skip downloading during local development / CI installs from the source repo.
if (existsSync(join(root, "src", "cli.ts")) && process.env.PISH_FORCE_DOWNLOAD !== "1") {
  process.exit(0);
}

const SUPPORTED_PLATFORMS = new Set(["linux", "darwin"]);
const SUPPORTED_ARCHES = new Set(["x64", "arm64"]);

const platform = process.platform;
const arch = process.arch;

if (!SUPPORTED_PLATFORMS.has(platform) || !SUPPORTED_ARCHES.has(arch)) {
  console.error(
    `pish: unsupported platform/architecture (${platform}/${arch}). Supported: linux/darwin on x64/arm64.`,
  );
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = process.env.PISH_VERSION?.replace(/^v/, "") || pkg.version;
const repo = process.env.PISH_REPO || "josephabbey/rpi-connect-client";
const assetName = `pish-${platform}-${arch}.tar.gz`;
const baseUrl = (
  process.env.PISH_DOWNLOAD_BASE_URL ||
  `https://github.com/${repo}/releases/download/v${version}`
).replace(/\/+$/, "");

async function fetchBuffer(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function expectedChecksum(sumsText, filename) {
  for (const line of sumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (match && match[2] === filename) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

const tempDir = join(tmpdir(), `pish-install-${process.pid}-${Date.now()}`);
const vendorDir = join(root, "vendor");
const destBinary = join(vendorDir, "pish");

try {
  mkdirSync(tempDir, { recursive: true });
  mkdirSync(vendorDir, { recursive: true });

  const [archiveBuf, sumsBuf] = await Promise.all([
    fetchBuffer(`${baseUrl}/${assetName}`),
    fetchBuffer(`${baseUrl}/SHA256SUMS`),
  ]);

  const expected = expectedChecksum(sumsBuf.toString("utf8"), assetName);
  if (!expected) {
    throw new Error(`Checksum for ${assetName} not found in SHA256SUMS`);
  }

  const actual = createHash("sha256").update(archiveBuf).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${assetName} (expected ${expected}, got ${actual})`,
    );
  }

  const archivePath = join(tempDir, assetName);
  writeFileSync(archivePath, archiveBuf);

  const extractDir = join(tempDir, "extract");
  mkdirSync(extractDir, { recursive: true });
  const untar = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], {
    stdio: "inherit",
  });
  if (untar.error) {
    throw new Error(`Failed to run tar: ${untar.error.message}`);
  }
  if (untar.status !== 0) {
    throw new Error(`tar exited with status ${untar.status}`);
  }

  const extractedBinary = join(extractDir, "pish");
  if (!existsSync(extractedBinary)) {
    throw new Error(`Archive ${assetName} did not contain "pish"`);
  }

  rmSync(destBinary, { force: true });
  try {
    renameSync(extractedBinary, destBinary);
  } catch {
    writeFileSync(destBinary, readFileSync(extractedBinary));
  }
  chmodSync(destBinary, 0o755);
} catch (error) {
  console.error(`pish: postinstall failed: ${error.message}`);
  process.exit(1);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
