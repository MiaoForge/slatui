import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SRC_ROOT = join(REPO_ROOT, "src");
const CORE_DIR = join(SRC_ROOT, "core");
const CLI_ENTRY = join(SRC_ROOT, "cli", "index.ts");

const CORE_FORBIDDEN_DIRS = ["tui", "ai", "integrations"] as const;
const CLI_FORBIDDEN_DIRS = ["tui", "ai"] as const;

const TYPE_IMPORT_RE =
  /^[ \t]*(?:import|export)\s+type\s+(?:[^;"']*?\s+from\s+)?["']([^"']+)["']/gm;

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/");
}

function isForbiddenSpecifier(
  fromFile: string,
  specifier: string,
  forbiddenDirs: readonly string[],
): boolean {
  if (
    specifier === "ai" ||
    specifier.startsWith("ai/") ||
    specifier === "@ai-sdk" ||
    specifier.startsWith("@ai-sdk/") ||
    specifier === "@opentui" ||
    specifier.startsWith("@opentui/")
  ) {
    return true;
  }

  for (const dir of forbiddenDirs) {
    if (specifier === `src/${dir}` || specifier.startsWith(`src/${dir}/`)) {
      return true;
    }
  }

  if (specifier.startsWith(".")) {
    const resolved = toPosixPath(resolve(fromFile, "..", specifier));
    for (const dir of forbiddenDirs) {
      const forbiddenRoot = toPosixPath(join(SRC_ROOT, dir));
      if (resolved === forbiddenRoot || resolved.startsWith(`${forbiddenRoot}/`)) {
        return true;
      }
    }
  }

  return false;
}

function scanTypeImports(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(TYPE_IMPORT_RE)) {
    const specifier = match[1];
    if (specifier) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
}

function stripShebang(source: string): string {
  return source.startsWith("#!") ? source.replace(/^#![^\r\n]*/, "") : source;
}

describe("architecture invariants", () => {
  const transpiler = new Bun.Transpiler({ loader: "tsx" });

  test("src/core does not import tui, ai, integrations, ai SDKs, or @opentui/*", () => {
    const coreFiles = collectSourceFiles(CORE_DIR);
    expect(coreFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of coreFiles) {
      const source = readFileSync(filePath, "utf8");
      const relFile = toPosixPath(relative(REPO_ROOT, filePath));

      for (const imp of transpiler.scanImports(stripShebang(source))) {
        if (isForbiddenSpecifier(filePath, imp.path, CORE_FORBIDDEN_DIRS)) {
          violations.push(`${relFile} (${imp.kind}): ${imp.path}`);
        }
      }

      for (const typeSpec of scanTypeImports(source)) {
        if (isForbiddenSpecifier(filePath, typeSpec, CORE_FORBIDDEN_DIRS)) {
          violations.push(`${relFile} (type-import): ${typeSpec}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("src/cli/index.ts does not statically import tui, ai, ai SDKs, or @opentui/*", () => {
    const source = readFileSync(CLI_ENTRY, "utf8");
    const violations: string[] = [];

    for (const imp of transpiler.scanImports(stripShebang(source))) {
      if (imp.kind === "dynamic-import") {
        continue;
      }
      if (isForbiddenSpecifier(CLI_ENTRY, imp.path, CLI_FORBIDDEN_DIRS)) {
        violations.push(`src/cli/index.ts (${imp.kind}): ${imp.path}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
