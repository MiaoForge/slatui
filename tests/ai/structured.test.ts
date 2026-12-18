import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import {
  createThinkStreamFilter,
  extractJsonText,
  generateStructuredObject,
  StructuredOutputError,
  stripThinkTags,
} from "../../src/ai/structured.ts";

const SampleSchema = z.object({
  title: z.string().min(1),
  count: z.number().int().min(1),
});

function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    },
    warnings: [],
  };
}

describe("structured output pipeline", () => {
  test("stripThinkTags removes closed and unclosed think blocks", () => {
    expect(stripThinkTags('<think>internal plan</think>\n{"a":1}')).toBe('{"a":1}');
    expect(stripThinkTags("hello <think>cut off mid-thought")).toBe("hello");
    expect(extractJsonText('<think>hmm</think>```json\n{"title":"ok","count":2}\n```')).toBe(
      '{"title":"ok","count":2}',
    );
  });

  test("Layer 1 succeeds with native structured output", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => textResult('{"title":"cvpr","count":3}'),
    });
    const out = await generateStructuredObject({
      model,
      schema: SampleSchema,
      system: "sys",
      prompt: "go",
    });
    expect(out.layer).toBe(1);
    expect(out.data).toEqual({ title: "cvpr", count: 3 });
  });

  test("falls back to Layer 2, includes serialized JSON Schema, and strips <think> tags when Layer 1 fails", async () => {
    let call = 0;
    let layer2System = "";
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        call += 1;
        if (call === 1) {
          throw new Error("json_schema unsupported");
        }
        const sysPart = options.prompt.find((p) => p.role === "system");
        layer2System = typeof sysPart?.content === "string" ? sysPart.content : "";
        return textResult(
          '<think>reasoning...</think>\n```json\n{"title":"ablation","count":2}\n```',
        );
      },
    });
    const out = await generateStructuredObject({
      model,
      schema: SampleSchema,
      system: "sys",
      prompt: "go",
    });
    expect(out.layer).toBe(2);
    expect(out.data).toEqual({ title: "ablation", count: 2 });
    expect(call).toBe(2);
    expect(layer2System).toContain("JSON Schema:");
    expect(layer2System).toContain('"title"');
    expect(layer2System).toContain('"count"');
  });

  test("Layer 3 performs a single corrective retry and recovers", async () => {
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        call += 1;
        if (call === 1) {
          throw new Error("no native output");
        }
        if (call === 2) {
          return textResult('{"title":"bad","count":0}');
        }
        return textResult('{"title":"fixed","count":4}');
      },
    });
    const out = await generateStructuredObject({
      model,
      schema: SampleSchema,
      system: "sys",
      prompt: "go",
    });
    expect(out.layer).toBe(3);
    expect(out.data).toEqual({ title: "fixed", count: 4 });
    expect(call).toBe(3);
  });

  test("createThinkStreamFilter strips split-chunk think tags in real time", () => {
    const emitted: string[] = [];
    const filter = createThinkStreamFilter((chunk) => emitted.push(chunk));
    const chunks = [
      "He",
      "llo ",
      "<th",
      "ink>secret ",
      "plan</th",
      "ink>wor",
      "ld<thi",
      "nk>trailing unclosed",
    ];
    for (const c of chunks) {
      filter.push(c);
    }
    filter.flush();
    expect(emitted.join("")).toBe("Hello world");

    const leading: string[] = [];
    const filter2 = createThinkStreamFilter((chunk) => leading.push(chunk));
    filter2.push("<think>hidden</think>\n\n  Answer");
    filter2.flush();
    expect(leading.join("")).toBe("Answer");
  });

  test("Layer 1 rethrows fatal network and timeout errors without Layer 2 retry", async () => {
    let calls = 0;
    const netFailModel = new MockLanguageModelV4({
      doGenerate: async () => {
        calls += 1;
        throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:8184");
      },
    });
    await expect(
      generateStructuredObject({
        model: netFailModel,
        schema: SampleSchema,
        system: "sys",
        prompt: "go",
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(calls).toBe(1);

    let abortCalls = 0;
    const controller = new AbortController();
    const abortModel = new MockLanguageModelV4({
      doGenerate: async () => {
        abortCalls += 1;
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });
    await expect(
      generateStructuredObject({
        model: abortModel,
        schema: SampleSchema,
        system: "sys",
        prompt: "go",
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(abortCalls).toBe(1);
  });

  test("throws StructuredOutputError preserving rawText after retry fails", async () => {
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        call += 1;
        if (call === 1) throw new Error("no native");
        return textResult("not json at all");
      },
    });

    try {
      await generateStructuredObject({
        model,
        schema: SampleSchema,
        system: "sys",
        prompt: "go",
      });
      throw new Error("Expected StructuredOutputError");
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredOutputError);
      expect((error as StructuredOutputError).rawText).toBe("not json at all");
    }
  });
});
