#!/usr/bin/env bun
import { chmod, copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const args = new Set(process.argv.slice(2));
const shouldInstall = args.has("--install");
const libc = process.env.SLATUI_LIBC ?? "glibc";
const target =
  process.env.SLATUI_TARGET ??
  (process.platform === "win32"
    ? "bun-windows-x64"
    : libc === "musl"
      ? "bun-linux-x64-musl"
      : "bun-linux-x64");

const outDir = join(process.cwd(), "dist");
const windows = target.startsWith("bun-windows-");
const filename = windows ? "slt.exe" : "slt";
const outFile = join(outDir, filename);

await mkdir(outDir, { recursive: true });

console.log(`Building slatui standalone binary (${target})...`);

const result = await Bun.build({
  entrypoints: ["./src/cli/index.ts"],
  compile: {
    target: target as Bun.Build.CompileTarget,
    outfile: outFile,
  },
  define: {
    SLATUI_STANDALONE: "true",
    ...(windows
      ? {}
      : {
          "process.env.OPENTUI_LIBC": JSON.stringify(libc),
        }),
  },
  minify: false,
  sourcemap: "none",
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

if (!windows) await chmod(outFile, 0o755);
console.log(`Built: ${outFile}`);

if (shouldInstall) {
  const binDir = join(homedir(), ".local", "bin");
  const dest = join(binDir, filename);
  await mkdir(binDir, { recursive: true });
  await copyFile(outFile, dest);
  if (!windows) await chmod(dest, 0o755);
  console.log(`Installed: ${dest}`);
}
