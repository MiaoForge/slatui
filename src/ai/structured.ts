import { APICallError, generateText, type LanguageModel, Output } from "ai";
import { z } from "zod";

export class StructuredOutputError extends Error {
  readonly rawText: string;
  readonly validationErrors: string[];

  constructor(message: string, rawText: string, validationErrors: string[] = []) {
    super(message);
    this.name = "StructuredOutputError";
    this.rawText = rawText;
    this.validationErrors = validationErrors;
  }
}

/**
 * Strips `<think>...</think>` reasoning blocks (including unclosed trailing `<think>`)
 * emitted by Qwen / DeepSeek reasoning models before JSON extraction.
 */
export function stripThinkTags(text: string): string {
  const withoutClosed = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const withoutUnclosed = withoutClosed.replace(/<think>[\s\S]*$/gi, "");
  return withoutUnclosed.trim();
}

/**
 * Conservatively unwraps one outer `<answer>...</answer>` envelope when the entire
 * trimmed reply is wrapped by a single exact tag pair without attributes, nested/sibling
 * `<answer>` tags, or verbatim match in user, snapshot, or tool literals.
 */
export function unwrapOuterAnswerTag(
  text: string,
  protectedLiterals: readonly string[] = [],
): string {
  const trimmed = text.trim();
  if (!/^<answer>[\s\S]*<\/answer>$/i.test(trimmed)) return text;
  const lowered = trimmed.toLowerCase();
  if (protectedLiterals.some((lit) => lit.toLowerCase().includes(lowered))) return text;
  const inner = trimmed.slice("<answer>".length, trimmed.length - "</answer>".length);
  if (/<\/?answer(?:\s|>)/i.test(inner)) return text;
  return inner.trim();
}

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

function partialTagSuffixLength(text: string, tag: string): number {
  const lower = text.toLowerCase();
  const maxLen = Math.min(lower.length, tag.length - 1);
  for (let len = maxLen; len >= 1; len -= 1) {
    if (lower.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Stateful streaming filter that suppresses `<think>...</think>` blocks
 * (including tags split across arbitrary stream chunks) while emitting
 * visible response text in real time.
 */
export function createThinkStreamFilter(emit: (chunk: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let inThink = false;
  let buffer = "";
  let emittedAny = false;
  let sawThinkBlock = false;

  const emitVisible = (raw: string) => {
    let text = raw;
    if (!emittedAny && sawThinkBlock) {
      text = text.replace(/^\s+/, "");
    }
    if (!text) return;
    emittedAny = true;
    emit(text);
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      buffer += chunk;

      while (buffer.length > 0) {
        const lower = buffer.toLowerCase();
        if (!inThink) {
          const openIdx = lower.indexOf(THINK_OPEN);
          if (openIdx >= 0) {
            if (openIdx > 0) {
              emitVisible(buffer.slice(0, openIdx));
            }
            buffer = buffer.slice(openIdx + THINK_OPEN.length);
            inThink = true;
            sawThinkBlock = true;
            continue;
          }
          const hold = partialTagSuffixLength(buffer, THINK_OPEN);
          const safeLen = buffer.length - hold;
          if (safeLen > 0) {
            emitVisible(buffer.slice(0, safeLen));
            buffer = buffer.slice(safeLen);
          }
          break;
        }

        const closeIdx = lower.indexOf(THINK_CLOSE);
        if (closeIdx >= 0) {
          buffer = buffer.slice(closeIdx + THINK_CLOSE.length);
          inThink = false;
          continue;
        }
        const hold = partialTagSuffixLength(buffer, THINK_CLOSE);
        buffer = hold > 0 ? buffer.slice(buffer.length - hold) : "";
        break;
      }
    },

    flush() {
      if (!inThink && buffer.length > 0) {
        emitVisible(buffer);
      }
      buffer = "";
    },
  };
}

export function extractJsonText(rawText: string): string | null {
  const cleaned = stripThinkTags(rawText);
  if (!cleaned) return null;

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch?.[1]) {
    const inner = fenceMatch[1].trim();
    if (inner.startsWith("{") || inner.startsWith("[")) {
      return inner;
    }
  }

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }

  const firstBracket = cleaned.indexOf("[");
  const lastBracket = cleaned.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return cleaned.slice(firstBracket, lastBracket + 1);
  }

  return null;
}

function formatZodIssues(issues: z.core.$ZodIssue[]): string[] {
  return issues.slice(0, 6).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${path}: ${issue.message}`;
  });
}

function parseWithSchema<T>(
  rawText: string,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; errors: string[] } {
  const jsonText = extractJsonText(rawText);
  if (!jsonText) {
    return { ok: false, errors: ["No JSON object found in model response."] };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch (error) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const result = schema.safeParse(parsedJson);
  if (result.success) {
    return { ok: true, data: result.data };
  }
  return { ok: false, errors: formatZodIssues(result.error.issues) };
}

export interface GenerateStructuredOptions<T> {
  model: LanguageModel;
  schema: z.ZodType<T>;
  system: string;
  prompt: string;
  temperature?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

function combineSignal(abortSignal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  if (abortSignal && timeoutMs) {
    return AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)]);
  }
  if (abortSignal) return abortSignal;
  if (timeoutMs) return AbortSignal.timeout(timeoutMs);
  return undefined;
}

const FATAL_ERROR_RE =
  /ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|fetch failed|network error|timed out|aborted/i;

function isFatalModelError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (APICallError.isInstance(error)) {
    if (error.statusCode === 401 || error.statusCode === 403) {
      return true;
    }
  }
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return true;
    }
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (statusCode === 401 || statusCode === 403) {
      return true;
    }
    if (FATAL_ERROR_RE.test(error.message)) {
      return true;
    }
    const cause = error.cause;
    if (cause instanceof Error && FATAL_ERROR_RE.test(cause.message)) {
      return true;
    }
    if (
      cause &&
      typeof cause === "object" &&
      "code" in cause &&
      typeof (cause as { code?: unknown }).code === "string" &&
      FATAL_ERROR_RE.test((cause as { code: string }).code)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 3-layer structured output pipeline tailored for local & reasoning models:
 * - Layer 1: native `Output.object({ schema })`
 * - Layer 2: `generateText` + `<think>` stripping + JSON extraction + `zod.safeParse`
 * - Layer 3: single corrective retry with concise Zod validation errors
 */
export async function generateStructuredObject<T>(
  options: GenerateStructuredOptions<T>,
): Promise<{ data: T; layer: 1 | 2 | 3 }> {
  const signal = combineSignal(options.abortSignal, options.timeoutMs);

  // Layer 1: native structured output mode.
  try {
    const nativeResult = await generateText({
      model: options.model,
      system: options.system,
      prompt: options.prompt,
      output: Output.object({ schema: options.schema }),
      temperature: options.temperature,
      abortSignal: signal,
    });
    if (nativeResult.output !== undefined) {
      return { data: nativeResult.output as T, layer: 1 };
    }
  } catch (error) {
    if (isFatalModelError(error, signal)) {
      throw error;
    }
    // Fall through to Layer 2 text extraction for local servers that reject strict JSON schema.
  }

  // Layer 2: plain text generation + <think> strip + JSON extract.
  let schemaHint = "";
  try {
    const jsonSchema = z.toJSONSchema(options.schema);
    schemaHint = `\n\nJSON Schema:\n${JSON.stringify(jsonSchema)}`;
  } catch {
    schemaHint = "";
  }
  const layer2System = `${options.system}\n\nRespond with ONLY a single valid JSON object matching the requested schema. Do not include commentary outside JSON.${schemaHint}`;
  const layer2Result = await generateText({
    model: options.model,
    system: layer2System,
    prompt: options.prompt,
    temperature: options.temperature,
    abortSignal: signal,
  });

  const layer2Parsed = parseWithSchema(layer2Result.text, options.schema);
  if (layer2Parsed.ok) {
    return { data: layer2Parsed.data, layer: 2 };
  }

  // Layer 3: single corrective retry with compact validation errors.
  const retryPrompt = [
    options.prompt,
    "",
    "Your previous response could not be parsed:",
    layer2Parsed.errors.map((e) => `- ${e}`).join("\n"),
    "",
    "Previous response excerpt:",
    stripThinkTags(layer2Result.text).slice(0, 800),
    "",
    "Return ONLY the corrected valid JSON object.",
  ].join("\n");

  const layer3Result = await generateText({
    model: options.model,
    system: layer2System,
    prompt: retryPrompt,
    temperature: options.temperature,
    abortSignal: signal,
  });

  const layer3Parsed = parseWithSchema(layer3Result.text, options.schema);
  if (layer3Parsed.ok) {
    return { data: layer3Parsed.data, layer: 3 };
  }

  throw new StructuredOutputError(
    `Failed to produce valid structured output after retry: ${layer3Parsed.errors.join("; ")}`,
    layer3Result.text || layer2Result.text,
    layer3Parsed.errors,
  );
}
