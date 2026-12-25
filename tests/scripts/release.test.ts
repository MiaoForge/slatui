import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseReleaseTag,
  releaseNotePathFor,
  stageReleaseAssets,
  validateRelease,
} from "../../scripts/release.ts";

describe("scripts/release", () => {
  test("parseReleaseTag accepts valid release and rc tags", () => {
    expect(parseReleaseTag("v0.1.0")).toEqual({
      tag: "v0.1.0",
      semver: "0.1.0",
      baseVersion: "0.1.0",
      isPrerelease: false,
    });

    expect(parseReleaseTag("v1.2.3-rc1")).toEqual({
      tag: "v1.2.3-rc1",
      semver: "1.2.3-rc1",
      baseVersion: "1.2.3",
      isPrerelease: true,
    });
  });

  test("parseReleaseTag rejects invalid tags", () => {
    for (const invalidTag of ["0.1.0", "v01.0.0", "v0.1.0-rc0", "v0.1.0-beta1", "v1.2"]) {
      expect(() => parseReleaseTag(invalidTag)).toThrow();
    }
  });

  test("releaseNotePathFor builds docs/release path for valid tags", () => {
    expect(releaseNotePathFor("v0.1.0")).toBe("docs/release/releasenote-v0.1.0.md");
    expect(releaseNotePathFor("v0.1.0-rc1")).toBe("docs/release/releasenote-v0.1.0-rc1.md");
    expect(() => releaseNotePathFor("v01.0.0")).toThrow();
  });

  test("validateRelease checks note existence, non-empty content, and version matching", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "slatui-release-validate-"));
    try {
      const notesDir = join(repoRoot, "docs", "release");
      await mkdir(notesDir, { recursive: true });

      // Missing note file
      await expect(
        validateRelease({ tag: "v0.1.0", repoRoot, packageVersion: "0.1.0" }),
      ).rejects.toThrow("Missing release note file");

      // Empty/whitespace note file
      await writeFile(join(notesDir, "releasenote-v0.1.0.md"), "   \n\t  ", "utf8");
      await expect(
        validateRelease({ tag: "v0.1.0", repoRoot, packageVersion: "0.1.0" }),
      ).rejects.toThrow("Release note file is empty");

      // Valid release note, mismatched version
      await writeFile(join(notesDir, "releasenote-v0.1.0.md"), "# slatui v0.1.0\n", "utf8");
      await expect(
        validateRelease({ tag: "v0.1.0", repoRoot, packageVersion: "0.2.0" }),
      ).rejects.toThrow("does not match tag");

      // RC version cannot be used for final release tag
      await expect(
        validateRelease({ tag: "v0.1.0", repoRoot, packageVersion: "0.1.0-rc1" }),
      ).rejects.toThrow("does not match tag");

      // Valid final release
      expect(await validateRelease({ tag: "v0.1.0", repoRoot, packageVersion: "0.1.0" })).toEqual({
        tag: "v0.1.0",
        semver: "0.1.0",
        baseVersion: "0.1.0",
        isPrerelease: false,
        releaseNotePath: "docs/release/releasenote-v0.1.0.md",
      });

      // Valid RC releases with baseVersion, X.Y.Z-rcN, and X.Y.Z-rc.N
      await writeFile(join(notesDir, "releasenote-v0.1.0-rc1.md"), "# slatui v0.1.0-rc1\n", "utf8");
      for (const packageVersion of ["0.1.0", "0.1.0-rc1", "0.1.0-rc.1"]) {
        const res = await validateRelease({ tag: "v0.1.0-rc1", repoRoot, packageVersion });
        expect(res.isPrerelease).toBe(true);
        expect(res.releaseNotePath).toBe("docs/release/releasenote-v0.1.0-rc1.md");
      }
      await expect(
        validateRelease({ tag: "v0.1.0-rc1", repoRoot, packageVersion: "0.1.0-rc2" }),
      ).rejects.toThrow("does not match tag");
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  test("stageReleaseAssets creates tar.gz with binary and licenses plus valid SHA256SUMS.txt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slatui-release-stage-test-"));
    try {
      const binaryPath = join(dir, "slt-mock");
      const licensePath = join(dir, "LICENSE-FFMPEG");
      const sourceNotePath = join(dir, "FFMPEG-SOURCE.md");
      const missingLicensePath = join(dir, "DOES-NOT-EXIST");
      const outDir = join(dir, "out");

      await writeFile(binaryPath, "#!/bin/sh\necho ok\n", "utf8");
      await chmod(binaryPath, 0o755);
      await writeFile(licensePath, "LGPL text\n", "utf8");
      await writeFile(sourceNotePath, "Source offer\n", "utf8");

      const staged = await stageReleaseAssets({
        tag: "v0.1.0-rc1",
        binaryPath,
        outDir,
        licenseFiles: [licensePath, sourceNotePath, missingLicensePath],
      });

      expect(staged.archiveName).toBe("slt-v0.1.0-rc1-linux-x64.tar.gz");
      expect(staged.includedFiles).toEqual(["slt", "LICENSE-FFMPEG", "FFMPEG-SOURCE.md"]);

      const tarList = Bun.spawnSync(["tar", "-tzf", staged.archivePath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(tarList.exitCode).toBe(0);
      const entries = tarList.stdout.toString("utf8").trim().split(/\r?\n/).sort();
      expect(entries).toEqual(["FFMPEG-SOURCE.md", "LICENSE-FFMPEG", "slt"]);

      const checksums = await readFile(staged.checksumsPath, "utf8");
      const archiveBytes = await Bun.file(staged.archivePath).arrayBuffer();
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(archiveBytes);
      const expectedHex = hasher.digest("hex");

      expect(staged.sha256).toBe(expectedHex);
      expect(checksums).toBe(`${expectedHex}  slt-v0.1.0-rc1-linux-x64.tar.gz\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
