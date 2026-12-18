import { describe, expect, test } from "bun:test";
import {
  parseLinkSpec,
  parsePriorityAlias,
  parseQuickCapture,
  parseRecurrenceAlias,
  parseStatusAlias,
} from "../../src/cli/parser.ts";

describe("cli/parser", () => {
  const knownKinds = ["paper", "exp", "pr", "errand", "finance", "meet"];
  const now = new Date("2026-12-19T02:00:00.000Z");

  test("parses full inline quick-capture syntax", () => {
    const parsed = parseQuickCapture(
      "Review Clang Lexer PR #pr #clang @llvm !high status:wip ref:llvm/llvm-project#91240 due:3d defer:12h +weekly",
      knownKinds,
      now,
    );

    expect(parsed.title).toBe("Review Clang Lexer PR");
    expect(parsed.kind).toBe("pr");
    expect(parsed.tags).toEqual(["clang"]);
    expect(parsed.targetRef).toBe("llvm");
    expect(parsed.priority).toBe("high");
    expect(parsed.status).toBe("in_progress");
    expect(parsed.externalRef).toBe("llvm/llvm-project#91240");
    expect(parsed.dueAt).toBe("2026-12-22T02:00:00.000Z");
    expect(parsed.deferUntil).toBe("2026-12-19T14:00:00.000Z");
    expect(parsed.recurrence).toBe("weekly");
  });

  test("keeps unknown hashtags as tags and maps p0-p3 priority aliases", () => {
    const parsed = parseQuickCapture("续签租房合同 #housing @life !p0 +monthly", knownKinds, now);

    expect(parsed.title).toBe("续签租房合同");
    expect(parsed.kind).toBeNull();
    expect(parsed.tags).toEqual(["housing"]);
    expect(parsed.targetRef).toBe("life");
    expect(parsed.priority).toBe("urgent");
    expect(parsed.recurrence).toBe("monthly");
  });

  test("parses alias helpers and link specs cleanly", () => {
    expect(parsePriorityAlias("p1")).toBe("high");
    expect(parseStatusAlias("wip")).toBe("in_progress");
    expect(parseStatusAlias("blocked")).toBe("waiting");
    expect(parseRecurrenceAlias("yearly")).toBe("yearly");
    expect(() => parseStatusAlias("unknown")).toThrow();

    expect(parseLinkSpec("https://arxiv.org/abs/1234")).toEqual({
      label: "https://arxiv.org/abs/1234",
      kind: "url",
      target: "https://arxiv.org/abs/1234",
    });
    expect(parseLinkSpec("Paper|pdf|/home/me/paper.pdf")).toEqual({
      label: "Paper",
      kind: "pdf",
      target: "/home/me/paper.pdf",
    });
    expect(parseLinkSpec("Repo=https://github.com/MiaoForge/slatui")).toEqual({
      label: "Repo",
      kind: "url",
      target: "https://github.com/MiaoForge/slatui",
    });
    expect(parseLinkSpec("PR|pr|https://github.com/MiaoForge/slatui/pull/1")).toEqual({
      label: "PR",
      kind: "pr",
      target: "https://github.com/MiaoForge/slatui/pull/1",
    });
    expect(parseLinkSpec("Issue|issue|https://github.com/MiaoForge/slatui/issues/2")).toEqual({
      label: "Issue",
      kind: "issue",
      target: "https://github.com/MiaoForge/slatui/issues/2",
    });
    expect(parseLinkSpec("Notes|doc|/home/me/notes.md")).toEqual({
      label: "Notes",
      kind: "doc",
      target: "/home/me/notes.md",
    });
    expect(parseLinkSpec("Docs|https://example.com/docs")).toEqual({
      label: "Docs",
      kind: "url",
      target: "https://example.com/docs",
    });
    expect(parseLinkSpec("Local|/home/me/file.txt")).toEqual({
      label: "Local",
      kind: "path",
      target: "/home/me/file.txt",
    });
  });
});
