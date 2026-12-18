#!/usr/bin/env bun
import { mkdir, chmod, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const args = new Set(process.argv.slice(2));
const shouldInstall = args.has("--install");
const libc = process.env.SLATUI_LIBC ?? "glibc";
const target =
  process.env.SLATUI_TARGET ??
  (libc === "musl" ? "bun-linux-x64-musl" : "bun-linux-x64");

const outDir = join(process.cwd(), "dist");
const outFile = join(outDir, "slt");

await mkdir(outDir, { recursive: true });

console.log(`Building slatui standalone binary (${target}, libc=${libc})...`);

const result = await Bun.build({
  entrypoints: ["./src/cli/index.ts"],
  compile: {
    target: target as Bun.Build.CompileTarget,
    outfile: outFile,
  },
  define: {
    "process.env.OPENTUI_LIBC": JSON.stringify(libc),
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

await chmod(outFile, 0o755);
console.log(`Built: ${outFile}`);

if (shouldInstall) {
  const binDir = join(homedir(), ".local", "bin");
  const dest = join(binDir, "slt");
  await mkdir(binDir, { recursive: true });
  await copyFile(outFile, dest);
  await chmod(dest, 0o755);
  console.log(`Installed: ${dest}`);
}
