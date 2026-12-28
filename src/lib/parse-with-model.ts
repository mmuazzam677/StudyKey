/**
 * Разбор книги облачной моделью DeepSeek (запасной путь, когда правила
 * parse-book.ts не нашли упражнения или ключи).
 *
 * На вход — уже извлечённый постраничный текст книги. Текст режется на части
 * по границам страниц, каждая часть уходит в DeepSeek API с просьбой вернуть
 * JSON той же структуры, что дают правила: units → exercises → items с keys.
 */
import type {
  ParsedExercise,
  ParsedItem,
  ParsedOption,
  ParsedUnit,
} from "./parse-book";

export class ModelParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelParseError";
  }
}

export type ModelParseOptions = {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  maxChunkChars?: number;
  maxChunks?: number;
  fetchImpl?: typeof fetch;
};

export type ModelParseResult = {
  units: ParsedUnit[];
  warnings: string[];
  skippedItems: number;
};

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_MAX_CHUNK_CHARS = 28_000;
const DEFAULT_MAX_CHUNKS = 30;
const REQUEST_TIMEOUT_MS = 120_000;

const SYSTEM_PROMPT = `You extract exercises and their answer keys from a scanned-text textbook.
You receive raw text extracted from a chunk of PDF pages (pages are marked "[Page N]").
Return ONLY a JSON object, no markdown, with this exact shape:

{
  "units": [
    {
      "number": 1,
      "title": "Unit title if visible, else empty string",
      "exercises": [
        {
          "number": "1",
          "title": "Exercise instruction/title",
          "wordBank": ["optional words from a word box"],
          "items": [
            {
              "number": "1",
              "prompt": "Full sentence or question as printed, with ___ where the gap is",
              "kind": "gap",
              "before": "text before the gap",
              "after": "text after the gap",
              "keys": ["accepted answer", "variant"]
            }
          ]
        }
      ]
    }
  ]
}

Rules:
- "kind" is one of:
  - "gap": one missing word/phrase inside a sentence. Split the sentence into "before" and "after" around the gap. "keys" lists accepted answers (include capitalised/lowercase variants if the gap is at sentence start).
  - "answer": the whole answer is typed (e.g. write the correct form, short answer). "before" is the prompt/question, "after" is "", "keys" are accepted answers.
  - "choice": multiple-choice. Add "options": [{"label":"a","text":"..."}]. "keys" must include the correct option text and its label.
  - "multi": two or more gaps in one sentence. Add "parts" (the sentence pieces between gaps, length = gaps + 1) and "slots" (array of accepted-answer arrays, one per gap). "keys" lists combined variants joined by " … ".
- Take answers from the answer key section if it is present in the text. If an item has no answer visible in this chunk, omit that item.
- "number" of an item is the printed item number as a string ("1", "2", ...).
- "number" of an exercise is the printed exercise number as a string ("1" for "1.1", or "1.1" if printed that way).
- "number" of a unit is an integer.
- Include only the units requested by the user message. If the user says "all units", include every unit present.
- Never invent exercises that are not in the text.`;

function normalizeSpace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    const text = normalizeSpace(asString(entry));
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function stripFences(content: string): string {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

type Chunk = { text: string; pageFrom: number; pageTo: number };

function splitPagesIntoChunks(pages: string[], maxChars: number): Chunk[] {
  const chunks: Chunk[] = [];
  let current = "";
  let from = 0;
  let to = 0;

  const flush = () => {
    if (current.trim()) chunks.push({ text: current, pageFrom: from, pageTo: to });
    current = "";
    from = 0;
    to = 0;
  };

  for (let i = 0; i < pages.length; i++) {
    const block = `\n[Page ${i + 1}]\n${pages[i].trim()}\n`;

    if (block.length > maxChars) {
      flush();
      let part = "";
      for (const line of block.split("\n")) {
        if (part && part.length + line.length + 1 > maxChars) {
          if (part.trim()) chunks.push({ text: part, pageFrom: i + 1, pageTo: i + 1 });
          part = "";
        }
        part += (part ? "\n" : "") + line;
      }
      if (part.trim()) chunks.push({ text: part, pageFrom: i + 1, pageTo: i + 1 });
      continue;
    }

    if (current && current.length + block.length > maxChars) flush();
    if (!current) from = i + 1;
    to = i + 1;
    current += block;
  }
  flush();
  return chunks;
}

function relevancePattern(unitNumbers: number[]): RegExp | null {
  if (unitNumbers.length === 0) return null;
  const parts = unitNumbers.map(
    (unit) =>
      `(?:unit|юнит)\\s*${unit}(?![0-9])|(?:^|[^0-9])${unit}\\.\\d{1,2}(?![0-9])`,
  );
  return new RegExp(parts.join("|"), "i");
}

function selectChunks(
  pages: string[],
  unitNumbers: number[],
  maxChunkChars: number,
  maxChunks: number,
): { chunks: Chunk[]; truncated: boolean } {
  const all = splitPagesIntoChunks(pages, maxChunkChars);
  const pattern = relevancePattern(unitNumbers);
  let chosen = pattern ? all.filter((chunk) => pattern.test(chunk.text)) : all;
  // Если по номерам ничего не нашли (нестандартная вёрстка) — отправляем всю книгу.
  if (chosen.length === 0) chosen = all;
  const truncated = chosen.length > maxChunks;
  if (truncated) chosen = chosen.slice(0, maxChunks);
  return { chunks: chosen, truncated };
}

function normalizeOptions(value: unknown): ParsedOption[] {
  if (!Array.isArray(value)) return [];
  const options: ParsedOption[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const text = normalizeSpace(asString(record.text ?? record.answer));
    if (!text) continue;
    const rawLabel = normalizeSpace(asString(record.label ?? record.letter)).toLowerCase();
    const label = rawLabel || String.fromCharCode(97 + options.length);
    options.push({ label, text });
  }
  return options;
}

function deriveGapParts(prompt: string): { before: string; after: string } {
  const match = /_{2,}|…|\.\.\./.exec(prompt);
  if (!match) return { before: prompt, after: "" };
  return {
    before: prompt.slice(0, match.index).trimEnd(),
    after: prompt.slice(match.index + match[0].length).trimStart(),
  };
}

function normalizeItem(
  raw: unknown,
  unitNumber: number,
  exerciseNumber: string,
  fallbackNumber: number,
): ParsedItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;

  const number = normalizeSpace(asString(record.number)) || String(fallbackNumber);
  const prompt = normalizeSpace(asString(record.prompt ?? record.text));
  if (!prompt) return null;

  const rawKind = asString(record.kind).toLowerCase();
  const kind: ParsedItem["kind"] =
    rawKind === "answer" || rawKind === "choice" || rawKind === "multi" ? rawKind : "gap";

  const keys = asStringArray(record.keys ?? record.answers ?? record.answer);
  if (keys.length === 0) return null;

  const id = `u${unitNumber}-${exerciseNumber}-${number}`;

  if (kind === "choice") {
    const options = normalizeOptions(record.options);
    if (options.length === 0) return null;
    const accepted = new Set(keys);
    for (const option of options) {
      if (accepted.has(option.text) || accepted.has(option.label)) {
        accepted.add(option.text);
        accepted.add(option.label);
      }
    }
    return {
      id,
      number,
      prompt,
      before: prompt,
      after: "",
      kind: "choice",
      keys: [...accepted],
      options,
    };
  }

  if (kind === "multi") {
    const partsRaw = Array.isArray(record.parts) ? record.parts.map((p) => asString(p)) : [];
    const slotsRaw = Array.isArray(record.slots) ? record.slots : [];
    const slots = slotsRaw
      .map((slot) => asStringArray(slot))
      .filter((slot) => slot.length > 0);
    if (partsRaw.length === slots.length + 1 && slots.length > 0) {
      const parts = partsRaw.map((part) => part.trim());
      return {
        id,
        number,
        prompt,
        before: parts[0],
        after: parts[parts.length - 1],
        kind: "multi",
        keys,
        parts,
        slots,
      };
    }
    // Модель не дала разбивку на пропуски — считаем обычным пропуском.
  }

  const derived = deriveGapParts(prompt);
  const before = typeof record.before === "string" && record.before.trim() ? record.before.trim() : derived.before;
  const after = typeof record.after === "string" && record.after.trim() ? record.after.trim() : derived.after;

  return {
    id,
    number,
    prompt,
    before,
    after,
    kind: kind === "answer" ? "answer" : "gap",
    keys,
  };
}

function normalizeExercises(
  raw: unknown,
  unitNumber: number,
): { exercises: ParsedExercise[]; skipped: number } {
  if (!Array.isArray(raw)) return { exercises: [], skipped: 0 };
  const byNumber = new Map<string, ParsedExercise>();
  let skipped = 0;

  raw.forEach((entry, exerciseIndex) => {
    if (!entry || typeof entry !== "object") return;
    const record = entry as Record<string, unknown>;
    const number = normalizeSpace(asString(record.number)) || String(exerciseIndex + 1);
    const title = normalizeSpace(asString(record.title ?? record.instruction));
    const wordBank = asStringArray(record.wordBank ?? record.words);
    const itemsRaw = Array.isArray(record.items) ? record.items : [];
    const items: ParsedItem[] = [];
    const seenItems = new Set<string>();

    itemsRaw.forEach((itemRaw, itemIndex) => {
      const item = normalizeItem(itemRaw, unitNumber, number, itemIndex + 1);
      if (!item) {
        skipped++;
        return;
      }
      if (seenItems.has(item.number)) return;
      seenItems.add(item.number);
      items.push(item);
    });

    if (items.length === 0) return;
    const existing = byNumber.get(number);
    if (existing) {
      const seen = new Set(existing.items.map((item) => item.number));
      for (const item of items) if (!seen.has(item.number)) existing.items.push(item);
      if (!existing.title && title) existing.title = title;
      if (existing.wordBank.length === 0 && wordBank.length > 0) existing.wordBank = wordBank;
    } else {
      byNumber.set(number, { number, title, wordBank, items });
    }
  });

  return { exercises: [...byNumber.values()], skipped };
}

function normalizeUnits(
  raw: unknown,
  requested: number[],
): { units: ParsedUnit[]; skippedItems: number } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { units?: unknown }).units)
      ? ((raw as { units: unknown[] }).units)
      : [];
  const wanted = new Set(requested);
  const byNumber = new Map<number, ParsedUnit>();
  let skippedItems = 0;

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const number = Number(record.number);
    if (!Number.isInteger(number) || number < 1 || number > 400) continue;
    if (wanted.size > 0 && !wanted.has(number)) continue;

    const title = normalizeSpace(asString(record.title));
    const { exercises, skipped } = normalizeExercises(record.exercises, number);
    skippedItems += skipped;
    if (exercises.length === 0) continue;

    const existing = byNumber.get(number);
    if (existing) {
      const seen = new Map(existing.exercises.map((exercise) => [exercise.number, exercise]));
      for (const exercise of exercises) {
        const match = seen.get(exercise.number);
        if (match) {
          const itemNumbers = new Set(match.items.map((item) => item.number));
          for (const item of exercise.items) {
            if (!itemNumbers.has(item.number)) match.items.push(item);
          }
          if (!match.title && exercise.title) match.title = exercise.title;
          if (match.wordBank.length === 0 && exercise.wordBank.length > 0) {
            match.wordBank = exercise.wordBank;
          }
        } else {
          existing.exercises.push(exercise);
          seen.set(exercise.number, exercise);
        }
      }
      if (!existing.title && title) existing.title = title;
    } else {
      byNumber.set(number, { number, title, exercises });
    }
  }

  const units = [...byNumber.values()].sort((a, b) => a.number - b.number);
  return { units, skippedItems };
}

function buildUserPrompt(chunk: Chunk, unitNumbers: number[]): string {
  const unitsLabel = unitNumbers.length > 0 ? unitNumbers.join(", ") : "all units";
  return `Requested units: ${unitsLabel}\nPages ${chunk.pageFrom}-${chunk.pageTo}.\n\nTEXT:\n${chunk.text}`;
}

async function requestChunk(
  chunk: Chunk,
  unitNumbers: number[],
  apiKey: string,
  model: string,
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        stream: false,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(chunk, unitNumbers) },
        ],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === "TimeoutError";
    throw new ModelParseError(
      aborted
        ? `DeepSeek не ответил за ${REQUEST_TIMEOUT_MS / 1000} секунд.`
        : `Не удалось связаться с DeepSeek: ${error instanceof Error ? error.message : "неизвестная ошибка"}.`,
    );
  }

  const rawBody = await response.text();
  let payload: unknown = null;
  try {
    payload = rawBody.trim() ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail =
      payload && typeof payload === "object"
        ? normalizeSpace(
            asString(
              (payload as { error?: { message?: unknown } }).error?.message ??
                (payload as { message?: unknown }).message,
            ),
          )
        : "";
    throw new ModelParseError(
      `DeepSeek API ответил ошибкой ${response.status}${detail ? `: ${detail}` : ""}.`,
    );
  }

  const content = (payload as { choices?: { message?: { content?: unknown } }[] } | null)
    ?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new ModelParseError("DeepSeek вернул пустой ответ.");
  }

  try {
    return JSON.parse(stripFences(content));
  } catch {
    throw new ModelParseError("DeepSeek вернул ответ не в формате JSON.");
  }
}

export function isModelConfigured(): boolean {
  return Boolean(process.env.DEEPSEEK_API_KEY?.trim());
}

/**
 * Разобрать извлечённый текст книги моделью DeepSeek.
 * `unitNumbers` — какие юниты нужны; пустой список значит «все юниты книги».
 */
export async function parseWithModel(
  pages: string[],
  unitNumbers: number[],
  options: ModelParseOptions = {},
): Promise<ModelParseResult> {
  const apiKey = (options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new ModelParseError(
      "Не задан ключ DEEPSEEK_API_KEY — разбор моделью пока не настроен.",
    );
  }

  const model = (options.model ?? process.env.DEEPSEEK_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const baseUrl = (options.baseUrl ?? process.env.DEEPSEEK_API_URL ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const maxChunks = options.maxChunks ?? DEFAULT_MAX_CHUNKS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const { chunks, truncated } = selectChunks(pages, unitNumbers, maxChunkChars, maxChunks);
  const warnings: string[] = [];
  if (truncated) {
    warnings.push(`Модель разобрала только первые ${maxChunks} частей книги — остальное не отправлено.`);
  }

  const mergedUnits = new Map<number, ParsedUnit>();
  let skippedItems = 0;

  for (const chunk of chunks) {
    const raw = await requestChunk(chunk, unitNumbers, apiKey, model, baseUrl, fetchImpl);
    const normalized = normalizeUnits(raw, unitNumbers);
    skippedItems += normalized.skippedItems;

    for (const unit of normalized.units) {
      const existing = mergedUnits.get(unit.number);
      if (!existing) {
        mergedUnits.set(unit.number, unit);
        continue;
      }
      const byNumber = new Map(existing.exercises.map((exercise) => [exercise.number, exercise]));
      for (const exercise of unit.exercises) {
        const match = byNumber.get(exercise.number);
        if (match) {
          const itemNumbers = new Set(match.items.map((item) => item.number));
          for (const item of exercise.items) {
            if (!itemNumbers.has(item.number)) match.items.push(item);
          }
          if (!match.title && exercise.title) match.title = exercise.title;
          if (match.wordBank.length === 0 && exercise.wordBank.length > 0) {
            match.wordBank = exercise.wordBank;
          }
        } else {
          existing.exercises.push(exercise);
          byNumber.set(exercise.number, exercise);
        }
      }
      if (!existing.title && unit.title) existing.title = unit.title;
    }
  }

  const units = [...mergedUnits.values()].sort((a, b) => a.number - b.number);
  return { units, warnings, skippedItems };
}
