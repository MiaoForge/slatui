#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc([1-9]\d*))?$/;

const DEFAULT_LICENSE_CANDIDATES = [
  "node_modules/@opentui/core-linux-x64/LICENSE-FFMPEG",
  "node_modules/@opentui/core-linux-x64/FFMPEG-SOURCE.md",
] as const;

export interface ParsedReleaseTag {
  tag: string;
  semver: string;
  baseVersion: string;
  isPrerelease: boolean;
}

export interface ValidateReleaseOptions {
  tag: string;
  repoRoot: string;
  packageVersion: string;
}

export interface ValidatedRelease extends ParsedReleaseTag {
  releaseNotePath: string;
}

export interface StageReleaseAssetsOptions {
  tag: string;
  binaryPath: string;
  outDir: string;
  licenseFiles?: readonly string[];
}

export interface StagedReleaseAssets {
  archiveName: string;
  archivePath: string;
  checksumsPath: string;
  sha256: string;
  includedFiles: string[];
}

export function parseReleaseTag(tag: string): ParsedReleaseTag {
  const match = RELEASE_TAG_RE.exec(tag);
  if (!match) {
    throw new Error(
      `Invalid release tag "${tag}". Expected vX.Y.Z or vX.Y.Z-rcN without leading zeros (and rc >= 1).`,
    );
  }

  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  const rcNumber = match[4];
  const baseVersion = `${major}.${minor}.${patch}`;
  const semver = rcNumber ? `${baseVersion}-rc${rcNumber}` : baseVersion;

  return {
    tag,
    semver,
    baseVersion,
    isPrerelease: rcNumber !== undefined,
  };
}

export function releaseNotePathFor(tag: string): string {
  parseReleaseTag(tag);
  return `docs/release/releasenote-${tag}.md`;
}

export async function validateRelease(options: ValidateReleaseOptions): Promise<ValidatedRelease> {
  const parsed = parseReleaseTag(options.tag);
  const relNotePath = releaseNotePathFor(parsed.tag);
  const absNotePath = join(options.repoRoot, relNotePath);

  if (!existsSync(absNotePath)) {
    throw new Error(`Missing release note file: ${relNotePath}`);
  }

  const noteContent = await readFile(absNotePath, "utf8");
  if (noteContent.trim().length === 0) {
    throw new Error(`Release note file is empty: ${relNotePath}`);
  }

  const allowedVersions = parsed.isPrerelease
    ? [parsed.baseVersion, parsed.semver, parsed.semver.replace(/-rc(\d+)$/, "-rc.$1")]
    : [parsed.baseVersion];

  if (!allowedVersions.includes(options.packageVersion)) {
    throw new Error(
      `package.json version "${options.packageVersion}" does not match tag "${parsed.tag}". Expected one of: ${allowedVersions.join(", ")}.`,
    );
  }

  return {
    ...parsed,
    releaseNotePath: relNotePath,
  };
}

export async function stageReleaseAssets(
  options: StageReleaseAssetsOptions,
): Promise<StagedReleaseAssets> {
  const parsed = parseReleaseTag(options.tag);

  if (!existsSync(options.binaryPath)) {
    throw new Error(`Binary not found: ${options.binaryPath}`);
  }

  const outDir = resolve(options.outDir);
  await mkdir(outDir, { recursive: true });

  const archiveName = `slt-${parsed.tag}-linux-x64.tar.gz`;
  const archivePath = join(outDir, archiveName);
  const checksumsPath = join(outDir, "SHA256SUMS.txt");

  const stageDir = await mkdtemp(join(tmpdir(), "slatui-release-stage-"));
  const includedFiles: string[] = ["slt"];

  try {
    const stagedBin = join(stageDir, "slt");
    await copyFile(options.binaryPath, stagedBin);
    await chmod(stagedBin, 0o755);

    for (const licensePath of options.licenseFiles ?? []) {
      if (existsSync(licensePath)) {
        const name = basename(licensePath);
        await copyFile(licensePath, join(stageDir, name));
        includedFiles.push(name);
      }
    }

    const tarResult = Bun.spawnSync(
      ["tar", "-czf", archivePath, "-C", stageDir, ...includedFiles],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    if (tarResult.exitCode !== 0) {
      const stderr = tarResult.stderr.toString("utf8").trim();
      throw new Error(`tar failed with exit code ${tarResult.exitCode}: ${stderr}`);
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }

  const archiveBytes = await Bun.file(archivePath).arrayBuffer();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(archiveBytes);
  const sha256 = hasher.digest("hex");

  await writeFile(checksumsPath, `${sha256}  ${archiveName}\n`, "utf8");

  return {
    archiveName,
    archivePath,
    checksumsPath,
    sha256,
    includedFiles,
  };
}

async function runCli(argv: string[]): Promise<void> {
  const [command, argTag] = argv;
  const tag = argTag ?? process.env.GITHUB_REF_NAME;
  const repoRoot = process.cwd();

  if (!command || (command !== "validate" && command !== "stage")) {
    throw new Error("Usage: bun run scripts/release.ts <validate|stage> [tag]");
  }

  if (!tag) {
    throw new Error("Missing release tag. Pass [tag] argument or set GITHUB_REF_NAME.");
  }

  if (command === "validate") {
    const pkgRaw = await readFile(join(repoRoot, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as { version?: unknown };
    if (typeof pkg.version !== "string") {
      throw new Error("package.json is missing a valid string 'version' field.");
    }

    const validated = await validateRelease({
      tag,
      repoRoot,
      packageVersion: pkg.version,
    });
    console.log(
      `Validated ${validated.tag} (${validated.isPrerelease ? "prerelease" : "release"}, notes: ${validated.releaseNotePath})`,
    );
    return;
  }

  const licenseFiles = DEFAULT_LICENSE_CANDIDATES.map((rel) => join(repoRoot, rel));
  const staged = await stageReleaseAssets({
    tag,
    binaryPath: join(repoRoot, "dist", "slt"),
    outDir: join(repoRoot, "release-assets"),
    licenseFiles,
  });
  console.log(`Staged ${staged.archivePath} (${staged.includedFiles.join(", ")})`);
  console.log(`Checksums: ${staged.checksumsPath}`);
}

if (import.meta.main) {
  await runCli(process.argv.slice(2));
}
