/**
 * Разбор PDF-учебника с упражнениями и ключами (серверная часть).
 *
 * Порядок работы:
 *  1. Извлекаем текстовый слой постранично (unpdf).
 *  2. Ищем страницу юнита (`Unit` + номер) и следующие за ней страницы упражнений.
 *  3. Режем упражнения по номерам вида 1.1 / 1.2, внутри — пункты 1, 2, 3 …
 *  4. Ищем раздел ключей в конце книги (`UNIT 1` → `1.1` → «2 ответ»).
 *  5. Сопоставляем пункты с ключами по номеру и определяем, куда в предложении
 *     встаёт пропуск, который заполняется словом из ключа.
 */
import { extractText, getDocumentProxy } from "unpdf";

import { ModelParseError, parseWithModel } from "./parse-with-model";

export type ParsedOption = { label: string; text: string };

export type ParsedItem = {
  id: string;
  number: string;
  prompt: string;
  /** Текст предложения до пропуска. */
  before: string;
  /** Текст предложения после пропуска. */
  after: string;
  /**
   * gap — пропуск внутри предложения, answer — вписать ответ целиком,
   * choice — выбор варианта, multi — несколько пропусков в одном предложении.
   */
  kind: "gap" | "answer" | "choice" | "multi";
  /** Принятые ответы: для multi — полные варианты вида «takes … does it take». */
  keys: string[];
  options?: ParsedOption[];
  /** Для multi: куски предложения между пропусками, их на один больше, чем пропусков. */
  parts?: string[];
  /** Для multi: принятые ответы по каждому пропуску отдельно. */
  slots?: string[][];
};

export type ParsedExercise = {
  number: string;
  title: string;
  wordBank: string[];
  items: ParsedItem[];
};

export type ParsedUnit = {
  number: number;
  title: string;
  exercises: ParsedExercise[];
};

/** Юнит из списка книги: номер и заголовок из оглавления (или из шапки страницы). */
export type UnitListing = { number: number; title: string };

export type BookDiagnostics = {
  totalPages: number;
  /** Сколько страниц содержат текстовый слой. */
  textPages: number;
  keySectionFound: boolean;
  keySectionPage: number | null;
  /** Номера найденных упражнений: «1.1», «Exercise 1», «Упражнение 1». */
  exerciseNumbers: string[];
  /** Заголовки найденных упражнений. */
  exerciseHeadings: string[];
};

export type ScanResult = {
  pages: number;
  catalog: UnitListing[];
  warnings: string[];
  diagnostics?: BookDiagnostics;
};

export type ParseResult = ScanResult & {
  units: ParsedUnit[];
  skippedItems: number;
};

export class ParseError extends Error {
  diagnostics?: BookDiagnostics;

  constructor(message: string, diagnostics?: BookDiagnostics) {
    super(message);
    this.name = "ParseError";
    this.diagnostics = diagnostics;
  }
}

/** Заголовок раздела ключей: Key, Answer key, Answers, Ключи, Ответы и их варианты. */
const KEY_TITLE =
  /^(?:(?:answer\s+)?key(?:\s+to\s+(?:the\s+)?exercises)?|answers?(?:\s+to\s+(?:the\s+)?exercises)?|ключи(?:\s+к\s+(?:всем\s+)?упражнениям)?|ответы(?:\s+к\s+(?:всем\s+)?упражнениям)?)$/i;
const KEY_UNIT_HEADING_STRICT = /^UNIT\s+(\d{1,3})$/;
const KEY_UNIT_HEADING = /^(?:unit|юнит)\s+(\d{1,3})(?:\s*[:.\-–—]\s*.*)?$/i;
const NUMBERED_EXERCISE_HEADING = /^(\d{1,3})\.(\d{1,2})(?:\s+(.*))?$/;
const NAMED_EXERCISE_HEADING =
  /^(?:exercise|упражнение|ex\.?)\s*(\d{1,2})(?:\s*[:.\-–—)]\s*|\s+|$)(.*)$/i;

type ExerciseHeading = {
  kind: "numbered" | "named";
  unit: number | null;
  number: string;
  label: string;
  title: string;
};

function parseExerciseHeading(line: string): ExerciseHeading | null {
  const numbered = NUMBERED_EXERCISE_HEADING.exec(line);
  if (numbered) {
    const unit = Number(numbered[1]);
    if (!Number.isInteger(unit) || unit < 1 || unit > 400) return null;
    const number = numbered[2];
    return {
      kind: "numbered",
      unit,
      number,
      label: `${unit}.${number}`,
      title: (numbered[3] ?? "").trim(),
    };
  }
  const named = NAMED_EXERCISE_HEADING.exec(line);
  if (named) {
    const number = named[1];
    const prefix = line.trim().split(/\s+/)[0] ?? "Exercise";
    return {
      kind: "named",
      unit: null,
      number,
      label: `${prefix.replace(/[.:]$/, "")} ${number}`,
      title: (named[2] ?? "").trim(),
    };
  }
  return null;
}

function isKeyTitleLine(line: string): boolean {
  const trimmed = line.replace(/[.:\-–—]+$/, "").trim();
  if (!KEY_TITLE.test(trimmed)) return false;
  return /^[A-ZА-ЯЁ]/.test(trimmed);
}
const PREPS = new Set([
  "to",
  "in",
  "at",
  "on",
  "for",
  "from",
  "into",
  "with",
  "by",
  "about",
  "the",
  "a",
  "an",
  "some",
  "any",
  "this",
  "that",
]);
const PRONOUNS = new Set(["i", "he", "she", "it", "we", "they", "you", "there"]);

function pageLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function normWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/[\u2018\u2019\u02BC\u00B4`]/g, "'")
    .replace(/[^a-z0-9']/g, "");
}

function stripContraction(word: string): string {
  return word.replace(/'(s|re|m|ve|ll|d|t)$/, "");
}

function sameWord(a: string, b: string): boolean {
  const x = normWord(a);
  const y = normWord(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return stripContraction(x) === stripContraction(y);
}

/** Все группы в скобках, похожие на подсказку к пропуску: «(take)», «(it / take)». */
function findCues(prompt: string): { start: number; end: number }[] {
  const cues: { start: number; end: number }[] = [];
  const all = /\(([^)]{1,40})\)/g;
  let match: RegExpExecArray | null;
  while ((match = all.exec(prompt))) {
    const inner = match[1].trim();
    if (!/^[a-z][a-z’' \-/]*$/.test(inner)) continue;
    cues.push({ start: match.index, end: match.index + match[0].length });
  }
  return cues;
}

/** Группа в скобках, которая похожа на подсказку («(you / listen)», «(flow)»). */
function findCue(prompt: string): { start: number; end: number } | null {
  const all = /\(([^)]{1,40})\)/g;
  let match: RegExpExecArray | null;
  while ((match = all.exec(prompt))) {
    if (match[1].includes("/")) {
      return { start: match.index, end: match.index + match[0].length };
    }
  }
  const tail = /\(([^)]{1,40})\)[.?!]?\s*$/.exec(prompt);
  if (tail && /^[a-z][a-z’' -]*$/.test(tail[1].trim())) {
    return { start: tail.index, end: tail.index + tail[0].length };
  }
  // Однословная подсказка в середине предложения: «(work)», «(flow)».
  const single = /\(([a-z][a-z’'-]{1,20})\)/.exec(prompt);
  if (single) {
    return { start: single.index, end: single.index + single[0].length };
  }
  return null;
}

/**
 * Находит пропуск: где в предложении упражнения стоит ответ из ключа.
 * Если надёжно определить не удалось — ответ вписывается целиком (kind "answer").
 */
function splitGap(
  prompt: string,
  answer: string,
): { before: string; after: string; kind: "gap" | "answer"; gapText: string } {
  // Прочерк в предложении сам показывает место пропуска: «The cat ___ on the mat.»
  const blank = /_{2,}/.exec(prompt);
  if (blank) {
    return {
      before: prompt.slice(0, blank.index).trimEnd(),
      after: prompt
        .slice(blank.index + blank[0].length)
        .trimStart()
        .replace(/^[.?!]\s*/, ""),
      kind: "gap",
      gapText: answer,
    };
  }

  const cue = findCue(prompt);
  if (cue) {
    let after = prompt.slice(cue.end).trimStart();
    const before = prompt.slice(0, cue.start).trimEnd();
    if (!before) after = after.replace(/^[.?!]\s*/, "");
    return { before, after, kind: "gap", gapText: answer };
  }

  const pTok = prompt.split(/\s+/).filter(Boolean);
  const aTok = answer.split(/\s+/).filter(Boolean);

  let pre = 0;
  while (pre < pTok.length && pre < aTok.length && sameWord(pTok[pre], aTok[pre])) pre++;
  let suf = 0;
  while (
    suf < pTok.length - pre &&
    suf < aTok.length - pre &&
    sameWord(pTok[pTok.length - 1 - suf], aTok[aTok.length - 1 - suf])
  ) {
    suf++;
  }

  const inserted = aTok.length - pre - suf;
  const anchored =
    suf >= 1 || pre >= 2 || (pre >= 1 && pTok.length <= 3 && PRONOUNS.has(normWord(pTok[0])));

  if (inserted >= 1 && pre >= 1 && anchored) {
    return {
      before: pTok.slice(0, pre).join(" "),
      after: pTok.slice(pre).join(" "),
      kind: "gap",
      gapText: aTok.slice(pre, aTok.length - suf).join(" "),
    };
  }

  // Обрывок предложения с маленькой буквы — пропуск в его начале.
  if (/^[a-z]/.test(prompt)) {
    return { before: "", after: prompt, kind: "gap", gapText: answer };
  }

  // Предложение заканчивается коротким обрывком с маленькой буквы — пропуск перед ним.
  const split = prompt.lastIndexOf(". ");
  if (split > 0) {
    const fragment = prompt.slice(split + 2).trim();
    if (/^[a-z]/.test(fragment) && fragment.split(/\s+/).length <= 6) {
      return {
        before: prompt.slice(0, split + 1).trimEnd(),
        after: fragment,
        kind: "gap",
        gapText: answer,
      };
    }
  }

  // Одно слово в предложении с предлогом/артиклем — пропуск перед ним.
  if (pTok.length >= 3 && aTok.length === 1) {
    for (let i = 2; i < pTok.length; i++) {
      if (PREPS.has(normWord(pTok[i])) && !PREPS.has(normWord(pTok[i - 1]))) {
        return {
          before: pTok.slice(0, i).join(" "),
          after: pTok.slice(i).join(" "),
          kind: "gap",
          gapText: answer,
        };
      }
    }
  }

  return { before: prompt, after: "", kind: "answer", gapText: answer };
}

function hasExerciseHeading(page: string, unit: number): boolean {
  return pageLines(page).some((line) => {
    const heading = parseExerciseHeading(line);
    if (!heading) return false;
    return heading.kind === "numbered" ? heading.unit === unit : true;
  });
}

/**
 * Номер юнита из шапки страницы. В книге шапка свёрстана по-разному:
 * «Unit» отдельной строкой и номер под ним, «Unit 13 Present perfect …» одной
 * строкой, «11Exercises» слипшимися, «Exercises Unit» и номер строкой ниже.
 */
function headerUnitNumber(page: string): number | null {
  const lines = pageLines(page).slice(0, 6);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inline = /^unit\s+(\d{1,3})(?:\s|$)/i.exec(line);
    if (inline) return Number(inline[1]);
    const glued = /^(\d{1,3})exercises$/i.exec(line);
    if (glued) return Number(glued[1]);
    if (/^(?:exercises\s+)?unit(?:\s+exercises)?$/i.test(line)) {
      const next = lines[i + 1];
      if (!next) continue;
      const number = /^(\d{1,3})(?:\s|exercises\b|$)/i.exec(next);
      if (number) return Number(number[1]);
    }
  }
  return null;
}

/** Первая страница приложений, доп. упражнений и study guide — юниты кончаются раньше. */
function findUnitsSectionEnd(pages: string[]): number {
  for (let i = 20; i < pages.length; i++) {
    const first = pageLines(pages[i])[0] ?? "";
    if (/^appendix\b/i.test(first) || /^additional exercises$/i.test(first)) return i;
    if (/^study guide$/i.test(first)) return i;
  }
  return pages.length;
}

/**
 * Страницы упражнений по юнитам: страница относится к юниту N, если на ней есть
 * заголовки вида «N.1», «N.2» … или «Exercise 1» / «Упражнение 1» в юните N.
 * Для заголовков без номера юнита берём номер из шапки страницы или предыдущей
 * страницы книги.
 */
function indexExercisePages(
  pages: string[],
  sectionEnd: number,
  keyStart: number,
): Map<number, number[]> {
  const byUnit = new Map<number, number[]>();
  let currentUnit: number | null = null;
  const limit = Math.min(sectionEnd, keyStart >= 0 ? keyStart + 1 : pages.length, pages.length);
  for (let i = 0; i < limit; i++) {
    if (keyStart >= 0 && i > keyStart) break;
    let lines = pageLines(pages[i]);
    // Страница, с которой начинается раздел ключей: упражнения на ней только до заголовка ключей.
    if (i === keyStart) {
      const cut = lines.findIndex(isKeyTitleLine);
      lines = cut >= 0 ? lines.slice(0, cut) : [];
    }
    const headerUnit = headerUnitNumber(lines.join("\n"));
    if (headerUnit !== null) currentUnit = headerUnit;
    for (const line of lines) {
      const heading = parseExerciseHeading(line);
      if (!heading) continue;
      let unit: number | null;
      if (heading.kind === "numbered") {
        unit = heading.unit;
        if (unit !== null) currentUnit = unit;
      } else {
        // Книга без юнитов: «Exercise 1», «Упражнение 1» само по себе юнит.
        unit = headerUnit ?? currentUnit ?? Number(heading.number);
      }
      if (unit === null || !Number.isInteger(unit) || unit < 1 || unit > 400) continue;
      const list = byUnit.get(unit) ?? [];
      if (list.at(-1) !== i) list.push(i);
      byUnit.set(unit, list);
    }
  }
  return byUnit;
}

/** Страница с объяснением юнита — последняя перед упражнениями, где в шапке его номер. */
function findUnitPage(pages: string[], unit: number, exercisePages: number[]): number {
  const first = exercisePages[0] ?? pages.length;
  for (let i = first; i >= Math.max(0, first - 3); i--) {
    if (headerUnitNumber(pages[i]) === unit) return i;
  }
  for (let i = 0; i < pages.length; i++) {
    if (headerUnitNumber(pages[i]) === unit && hasExerciseHeading(pages[i], unit)) return i;
  }
  return -1;
}

function looksLikeKeyPage(page: string): boolean {
  const lines = pageLines(page);
  if (lines.some((line) => KEY_UNIT_HEADING.test(line) || KEY_UNIT_HEADING_STRICT.test(line))) {
    return true;
  }
  if (lines.some((line) => parseExerciseHeading(line) !== null)) return true;
  return lines.filter((line) => /^\d{1,2}[.)]?\s+\S/.test(line)).length >= 2;
}

function findKeySectionStart(pages: string[]): number {
  // Ключи без заголовка «Key»: раздел начинается с «UNIT 1» в конце книги.
  // Ищем с конца, чтобы не принять за ключи шапку «UNIT 1» из упражнений.
  let unitStart = -1;
  for (let i = pages.length - 1; i >= 0; i--) {
    if (pageLines(pages[i]).some((line) => /^UNIT\s+1$/.test(line))) {
      unitStart = i;
      break;
    }
  }

  let titleStart = -1;
  const minIndex = pages.length > 30 ? 5 : 0;
  for (let i = minIndex; i < pages.length; i++) {
    if (isContentsPage(pages[i])) continue;
    if (!pageLines(pages[i]).some(isKeyTitleLine)) continue;
    if (!looksLikeKeyPage(pages[i]) && !(pages[i + 1] && looksLikeKeyPage(pages[i + 1]))) {
      continue;
    }
    titleStart = i;
    break;
  }

  if (unitStart >= 0 && titleStart >= 0) return Math.min(unitStart, titleStart);
  return unitStart >= 0 ? unitStart : titleStart;
}

type ExerciseKeys = { byNumber: Map<string, string>; ordered: string[] };
type KeyBlock = Map<string, ExerciseKeys>;

/** Строка ключа без номера: полное предложение-ответ, а не пометка вроде «Example answers:». */
function looksLikeOrderedAnswer(line: string): boolean {
  const text = line.trim();
  if (!text || /[:;]$/.test(text)) return false;
  if (/^(?:example|пример|образец|note|примечание)\b/i.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  return /[A-Za-zА-Яа-яЁё]{2}/.test(text);
}

/** Пометка диапазона в ключе («2–6», «2–5 I like cats.») — ответы свободные, не по пунктам. */
const KEY_RANGE_MARKER = /^(?:[•\-–—]\s*)?\d{1,2}\s*[–—\-]\s*\d{1,2}\b/;

/** Ответы в одну строку после номера упражнения: «1 plays 2 lives 3 leaves». */
function parseInlineAnswers(text: string): [string, string][] {
  const answers: [string, string][] = [];
  const pattern = /(?:^|\s)(\d{1,2})[.)]?\s+(.+?)(?=\s+\d{1,2}[.)]?\s+|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const value = match[2].trim();
    if (value) answers.push([match[1], value]);
  }
  return answers;
}

function parseKeyBlock(pages: string[], keyStart: number, unit: number): KeyBlock | null {
  const lines = pages
    .slice(keyStart)
    .flatMap((page) => page.split("\n"))
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const hasUnitHeadings = lines.some((line) => KEY_UNIT_HEADING.test(line));
  let from = 0;
  let to = lines.length;
  if (hasUnitHeadings) {
    const unitIndex = lines.findIndex((line) => {
      const match = KEY_UNIT_HEADING.exec(line);
      return match !== null && Number(match[1]) === unit;
    });
    if (unitIndex < 0) return null;
    from = unitIndex;
    const next = lines.findIndex((line, i) => i > unitIndex && KEY_UNIT_HEADING.test(line));
    if (next >= 0) to = next;
  }

  const byExercise: KeyBlock = new Map();
  let current: ExerciseKeys | null = null;
  let lastNumber: string | null = null;
  let mode: "none" | "numbered" | "ordered" = "none";
  let orderedAllowed = true;

  for (const line of lines.slice(hasUnitHeadings ? from + 1 : 0, to)) {
    if (isKeyTitleLine(line)) continue;
    const exerciseHeading = parseExerciseHeading(line);
    if (exerciseHeading) {
      if (exerciseHeading.kind === "numbered" && exerciseHeading.unit !== unit) continue;
      current = { byNumber: new Map(), ordered: [] };
      byExercise.set(exerciseHeading.number, current);
      lastNumber = null;
      mode = "none";
      orderedAllowed = true;
      if (exerciseHeading.title) {
        const inline = parseInlineAnswers(exerciseHeading.title);
        if (inline.length > 0) {
          for (const [number, value] of inline) {
            current.byNumber.set(number, value);
            lastNumber = number;
          }
          mode = "numbered";
        }
      }
      continue;
    }
    if (!current) continue;
    if (KEY_RANGE_MARKER.test(line)) {
      orderedAllowed = false;
      current.ordered.length = 0;
      continue;
    }

    const answer = /^(\d{1,2})[.)]?\s+(.+)$/.exec(line);
    if (answer) {
      current.byNumber.set(answer[1], answer[2].trim());
      lastNumber = answer[1];
      mode = "numbered";
      continue;
    }

    // Перенос строки внутри ответа ключа.
    if (mode === "numbered" && lastNumber) {
      current.byNumber.set(lastNumber, `${current.byNumber.get(lastNumber) ?? ""} ${line}`.trim());
      continue;
    }

    // Ключ без номеров — полными предложениями, по одному на строку.
    if (mode === "ordered") {
      if (!orderedAllowed) continue;
      const previous = current.ordered[current.ordered.length - 1];
      if (previous !== undefined && /^[a-zа-яё]/.test(line) && !/[.!?]$/.test(previous)) {
        current.ordered[current.ordered.length - 1] = `${previous} ${line}`.trim();
      } else if (looksLikeOrderedAnswer(line)) {
        current.ordered.push(line);
      }
      continue;
    }
    if (orderedAllowed && looksLikeOrderedAnswer(line)) {
      mode = "ordered";
      current.ordered.push(line);
    }
  }
  return byExercise;
}

function countTextPages(pages: string[]): number {
  return pages.filter((page) => page.trim().length > 0).length;
}

function collectExerciseInfo(
  pages: string[],
  end: number,
  keyStart: number,
): { exerciseNumbers: string[]; exerciseHeadings: string[] } {
  const numbers = new Set<string>();
  const headings = new Set<string>();
  const limit = Math.min(Math.max(0, end), pages.length);
  for (let i = 0; i < limit; i++) {
    if (keyStart >= 0 && i > keyStart) break;
    let lines = pageLines(pages[i]);
    if (i === keyStart) {
      const cut = lines.findIndex(isKeyTitleLine);
      lines = cut >= 0 ? lines.slice(0, cut) : [];
    }
    for (const line of lines) {
      const heading = parseExerciseHeading(line);
      if (!heading) continue;
      numbers.add(heading.label);
      if (heading.title) headings.add(heading.title);
    }
  }
  return {
    exerciseNumbers: [...numbers].slice(0, 80),
    exerciseHeadings: [...headings].slice(0, 40),
  };
}

function buildDiagnostics(
  pages: string[],
  totalPages: number,
  keyStart: number,
): BookDiagnostics {
  const sectionEnd = findUnitsSectionEnd(pages);
  const end = keyStart >= 0 ? Math.min(keyStart + 1, sectionEnd) : sectionEnd;
  return {
    totalPages,
    textPages: countTextPages(pages),
    keySectionFound: keyStart >= 0,
    keySectionPage: keyStart >= 0 ? keyStart + 1 : null,
    ...collectExerciseInfo(pages, end, keyStart),
  };
}

type RawExercise = { number: string; title: string; lines: string[] };

function cleanText(text: string): string {
  return text
    .replace(/\s+([.,?!;:])/g, "$1")
    .replace(/\.([?!])/g, "$1")
    .replace(/\.{2,}/g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isPageFurniture(line: string): boolean {
  return (
    /^Exercises$/i.test(line) ||
    /^Unit$/i.test(line) ||
    /^\d{1,3}$/.test(line) ||
    /^\d{1,3}\s+\d{1,3}$/.test(line) ||
    // Колонцифры и навигация «1 2 3 4 5 6» в подвале страницы.
    /^\d{1,3}(?:\s+\d{1,3}){2,}$/.test(line)
  );
}

/** Принятые ответы одного пропуска: «is / 's» → ["is", "'s", "is"] (сокращения без глагола тоже). */
function acceptedAnswers(slot: string): string[] {
  const variants = slot
    .split(/\s+\/\s+/)
    .map((variant) => variant.trim())
    .filter(Boolean);
  const accepted = new Set(variants);
  for (const variant of variants) {
    const bare = variant.replace(
      /^(?:'s|’s|is|are|am|was|were|do|does|did|has|have|had)\s+/i,
      "",
    );
    if (bare && bare !== variant) accepted.add(bare);
  }
  return [...accepted];
}

/** Куски предложения между подсказками: их на один больше, чем пропусков. */
function splitAtCues(prompt: string, cues: { start: number; end: number }[]): string[] | null {
  if (cues.length === 0) return null;
  const parts: string[] = [];
  let cursor = 0;
  for (const cue of cues) {
    parts.push(cleanText(prompt.slice(cursor, cue.start)));
    cursor = cue.end;
  }
  parts.push(cleanText(prompt.slice(cursor)));
  parts[0] = parts[0].replace(/^[.,?!]\s*/, "");
  parts[parts.length - 1] = parts[parts.length - 1].replace(/^[.,?!]\s*/, "");
  return parts;
}

/** Полные варианты ответа на пункт с несколькими пропусками: «a … b». */
function combineSlots(slots: string[][]): string[] {
  let combos = [""];
  for (const options of slots) {
    const next: string[] = [];
    for (const combo of combos) {
      for (const option of options) {
        next.push(combo ? `${combo} … ${option}` : option);
      }
    }
    combos = next;
    if (combos.length > 12) combos = combos.slice(0, 12);
  }
  return combos;
}

function splitExercises(pages: string[], unit: number): RawExercise[] {
  const blocks: RawExercise[] = [];
  for (const page of pages) {
    for (const line of pageLines(page)) {
      if (isPageFurniture(line)) continue;
      const heading = parseExerciseHeading(line);
      if (heading) {
        if (heading.kind === "numbered" && heading.unit !== unit) continue;
        blocks.push({ number: heading.number, title: heading.title, lines: [] });
        continue;
      }
      blocks.at(-1)?.lines.push(line);
    }
  }
  return blocks;
}

/** Ключ к пункту: по номеру, а для ключей полными предложениями — по порядку. */
function keyForItem(
  keys: ExerciseKeys | undefined,
  rawItems: { number: string }[],
  index: number,
): string | undefined {
  if (!keys) return undefined;
  const raw = rawItems[index];
  const direct = keys.byNumber.get(raw.number);
  if (direct !== undefined) return direct;
  if (keys.ordered.length === 0) return undefined;
  let orderedIndex: number;
  if (keys.ordered.length === rawItems.length) orderedIndex = index;
  else if (keys.ordered.length === rawItems.length - 1) orderedIndex = index - 1;
  else orderedIndex = Number(raw.number) - 1;
  return orderedIndex >= 0 && orderedIndex < keys.ordered.length
    ? keys.ordered[orderedIndex]
    : undefined;
}

function looksLikeWordBank(line: string): boolean {
  const tokens = line.split(/\s+/);
  if (tokens.length < 3) return false;
  return tokens.every((token) => /^[A-Za-z][A-Za-z()'’/-]*$/.test(token));
}

function parseExerciseBlock(
  block: RawExercise,
  unit: number,
  keys: ExerciseKeys | undefined,
): { exercise: ParsedExercise; skipped: number } {
  const letterLine = /^([a-h])\s+(.+)$/;

  // Ищем сплошной список вариантов a, b, c … — это задание на выбор.
  let optionStart = -1;
  let optionEnd = -1;
  for (let i = 0; i < block.lines.length; i++) {
    const first = letterLine.exec(block.lines[i]);
    if (!first || first[1] !== "a") continue;
    let k = i;
    let expected = "a".charCodeAt(0);
    while (k < block.lines.length) {
      const match = letterLine.exec(block.lines[k]);
      if (!match || match[1].charCodeAt(0) !== expected) break;
      expected++;
      k++;
    }
    if (k - i >= 3) {
      optionStart = i;
      optionEnd = k;
      break;
    }
  }

  const options: ParsedOption[] = [];
  const rawItems: { number: string; text: string }[] = [];
  const preLines: string[] = [];
  let current: { number: string; text: string } | null = null;

  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i];

    if (optionStart >= 0 && i >= optionStart && i < optionEnd) {
      const match = letterLine.exec(line);
      if (match) options.push({ label: match[1], text: match[2].trim() });
      continue;
    }

    const item = /^(\d{1,2})\s+(.+)$/.exec(line);
    if (item) {
      const number = item[1];
      if (rawItems.some((existing) => existing.number === number)) {
        // Номера в задании повторяются (строка для ответа) — берём первое вхождение.
        current = null;
        continue;
      }
      current = { number, text: cleanText(item[2]) };
      rawItems.push(current);
      continue;
    }

    if (current) {
      current.text = cleanText(`${current.text} ${line}`);
    } else {
      preLines.push(line);
    }
  }

  const wordBank: string[] = [];
  for (const line of preLines) {
    if (!looksLikeWordBank(line)) continue;
    if ((line.match(/\bI\b/g) ?? []).length >= 2) {
      wordBank.push(...line.split(/\s+(?=I\b)/));
    } else {
      wordBank.push(...line.split(/\s+/));
    }
  }

  const items: ParsedItem[] = [];
  let skipped = 0;

  for (let rawIndex = 0; rawIndex < rawItems.length; rawIndex++) {
    const raw = rawItems[rawIndex];
    const keyAnswer = keyForItem(keys, rawItems, rawIndex);
    if (!keyAnswer) {
      // Пункт без ключа — это пример с готовым ответом в книге.
      continue;
    }

    const id = `u${unit}-${block.number}-${raw.number}`;
    const answerText = keyAnswer.trim();
    const keySlots = answerText
      .split(/…|\.\.\./)
      .map((slot) => slot.trim())
      .filter(Boolean);
    const cues = findCues(raw.text);

    // Несколько пропусков в одном пункте: ключ «takes … does it take»,
    // подсказки в предложении — «(take)» и «(it / take)».
    if (keySlots.length >= 2 && cues.length === keySlots.length) {
      const parts = splitAtCues(raw.text, cues);
      if (parts) {
        const slots = keySlots.map((slot) => acceptedAnswers(slot));
        items.push({
          id,
          number: raw.number,
          prompt: raw.text,
          before: parts[0],
          after: parts[parts.length - 1],
          kind: "multi",
          keys: combineSlots(slots),
          parts,
          slots,
        });
        continue;
      }
    }

    const variants =
      keySlots.length >= 2
        ? [answerText, answerText.replace(/\s*(?:…|\.\.\.)\s*/g, " ").trim()]
        : answerText
            .split(/\s+\/\s+/)
            .map((variant) => variant.trim())
            .filter(Boolean);

    if (options.length >= 3 && variants.length === 1 && /^[a-h]$/.test(variants[0])) {
      const option = options.find((candidate) => candidate.label === variants[0]);
      if (!option) {
        skipped++;
        continue;
      }
      items.push({
        id,
        number: raw.number,
        prompt: raw.text,
        before: raw.text,
        after: "",
        kind: "choice",
        keys: [option.text, option.label],
        options,
      });
      continue;
    }

    const gap = splitGap(raw.text, variants[0]);
    const accepted = new Set(variants);
    if (gap.kind === "gap" && gap.gapText) {
      accepted.add(gap.gapText);
      const bare = gap.gapText.replace(
        /^(?:'s|’s|is|are|am|was|were|do|does|did|has|have|had)\s+/i,
        "",
      );
      if (bare && bare !== gap.gapText) accepted.add(bare);
    }

    items.push({
      id,
      number: raw.number,
      prompt: raw.text,
      before: gap.before,
      after: gap.after,
      kind: gap.kind,
      keys: [...accepted],
    });
  }

  return {
    exercise: { number: block.number, title: block.title, wordBank, items },
    skipped,
  };
}

function unitTitle(pages: string[], unitPage: number): string {
  const lines = pageLines(pages[unitPage]);
  const unitIndex = lines.findIndex((line) => /^unit$/i.test(line));
  return headerTitle(lines, unitIndex);
}

/** Заголовок юнита — строка перед шапкой «Unit N» на странице. */
function headerTitle(lines: string[], unitIndex: number): string {
  if (unitIndex <= 0) return "";
  for (let i = unitIndex - 1; i >= Math.max(0, unitIndex - 3); i--) {
    const candidate = lines[i];
    if (/^[A-Z]$/.test(candidate)) continue; // метка раздела A / B / C
    if (/^\d+$/.test(candidate)) continue;
    if (/^unit$/i.test(candidate)) continue;
    return candidate;
  }
  return "";
}

/** Строка оглавления: «12 for and since when … ?» — номер и заголовок. */
const TOC_ENTRY = /^(\d{1,3})\s+(\S.{0,140})$/;

function isContentsPage(page: string): boolean {
  return /^(?:contents|содержание|оглавление)$/i.test(pageLines(page)[0] ?? "");
}

/**
 * Список юнитов книги целиком: сначала по оглавлению в начале PDF,
 * а если его нет — по заголовкам «Unit N» на страницах книги.
 */
export function listUnits(pages: string[]): UnitListing[] {
  const found = new Map<number, string>();

  const contentsStart = pages.findIndex((page, index) => index < 40 && isContentsPage(page));
  if (contentsStart >= 0) {
    let quiet = 0;
    for (let i = contentsStart; i < Math.min(contentsStart + 16, pages.length); i++) {
      let hits = 0;
      for (const line of pageLines(pages[i])) {
        const match = TOC_ENTRY.exec(line);
        if (!match) continue;
        const number = Number(match[1]);
        const title = match[2].trim();
        if (!Number.isInteger(number) || number < 1 || number > 400) continue;
        if (!/[A-Za-z\u0400-\u04FF]/.test(title)) continue;
        hits++;
        if (!found.has(number)) found.set(number, title);
      }
      // Две страницы подряд без единой строки оглавления — оглавление кончилось.
      quiet = hits === 0 ? quiet + 1 : 0;
      if (quiet >= 2) break;
    }
  }

  if (found.size === 0) {
    for (let i = 0; i < pages.length; i++) {
      const lines = pageLines(pages[i]);
      for (let k = 0; k < Math.min(6, lines.length); k++) {
        let number: number | null = null;
        let title = "";
        const inline = /^unit\s+(\d{1,3})(?:\s*[:.\-–—]\s*|\s+)?(.*)$/i.exec(lines[k]);
        if (inline) {
          number = Number(inline[1]);
          title = inline[2].trim();
        } else if (/^unit$/i.test(lines[k]) && lines[k + 1]) {
          const next = /^(\d{1,3})(?:\s|$)/.exec(lines[k + 1]);
          if (next) number = Number(next[1]);
        }
        if (number === null || !Number.isInteger(number) || number < 1 || number > 400) continue;
        if (found.has(number)) continue;
        // Настоящий юнит — тот, рядом с которым есть упражнения «N.1» или «Exercise 1».
        const hasExercises = pages
          .slice(i, i + 4)
          .some((page) => page !== undefined && hasExerciseHeading(page, number));
        if (!hasExercises) continue;
        found.set(number, title || headerTitle(lines, k));
      }
    }
  }

  // Книга без «Unit N»: юнит — это само упражнение «1.1» или «Exercise 1».
  if (found.size === 0) {
    let stopped = false;
    for (let i = 0; i < pages.length && !stopped; i++) {
      for (const line of pageLines(pages[i])) {
        if (isKeyTitleLine(line)) {
          stopped = true;
          break;
        }
        const heading = parseExerciseHeading(line);
        if (!heading) continue;
        const number = heading.kind === "numbered" ? heading.unit : Number(heading.number);
        if (!Number.isInteger(number) || number < 1 || number > 400) continue;
        if (found.has(number)) continue;
        found.set(number, heading.title || heading.label);
      }
    }
  }

  return [...found.entries()]
    .map(([number, title]) => ({ number, title }))
    .sort((a, b) => a.number - b.number);
}

async function readPages(data: Uint8Array): Promise<{ pages: string[]; totalPages: number }> {
  let pages: string[];
  let totalPages: number;

  try {
    const doc = await getDocumentProxy(data);
    const extracted = await extractText(doc, { mergePages: false });
    totalPages = extracted.totalPages;
    pages = Array.isArray(extracted.text) ? extracted.text : [extracted.text];
  } catch {
    throw new ParseError(
      "Не удалось прочитать PDF: файл повреждён или защищён паролем. Нужен обычный PDF с текстовым слоем.",
    );
  }

  // Текстовый слой есть, если в PDF извлеклись настоящие слова, а не пара цифр.
  const letters = pages.reduce(
    (sum, page) => sum + (page.match(/[A-Za-z\u0400-\u04FF\u00C0-\u024F]/g)?.length ?? 0),
    0,
  );
  if (letters < 20) {
    throw new ParseError(
      "В PDF нет текстового слоя — похоже, это сканы страниц. Такой файл пока не разбирается.",
      buildDiagnostics(pages, totalPages, -1),
    );
  }

  return { pages, totalPages };
}

function prepareFromPages(pages: string[], totalPages: number) {
  const keyStart = findKeySectionStart(pages);
  const diagnostics = buildDiagnostics(pages, totalPages, keyStart);
  if (diagnostics.exerciseNumbers.length === 0) {
    throw new ParseError(
      "В PDF есть текст, но не нашлось ни одного упражнения — искал заголовки вида «1.1», «Exercise 1» или «Упражнение 1».",
      diagnostics,
    );
  }
  if (keyStart < 0) {
    throw new ParseError(
      "Не нашёл раздел ключей в конце книги (заголовки «Key», «Answer key», «Answers», «Ключи», «Ответы» или «UNIT 1»). Без ключей проверять ответы не по чему.",
      diagnostics,
    );
  }

  const sectionEnd = findUnitsSectionEnd(pages);
  // Книга без юнитов: упражнения «Exercise 1» / «1.1» — сами по себе юниты.
  const namedOnly = !pages
    .slice(0, keyStart + 1)
    .some((page) => pageLines(page).some((line) => parseExerciseHeading(line)?.kind === "numbered"));
  return {
    pages,
    totalPages,
    keyStart,
    namedOnly,
    catalog: listUnits(pages),
    exercisePages: indexExercisePages(pages, sectionEnd, keyStart),
    diagnostics,
  };
}

/**
 * Скрытый переключатель для теста: "model" — разбирать только моделью,
 * не глядя на правила. По умолчанию "auto": сначала правила, модель — только
 * если правила не нашли упражнений или ключей.
 */
export type ParseEngine = "auto" | "model";
export type ParseOptions = { engine?: ParseEngine };

function resolveEngine(options?: ParseOptions): ParseEngine {
  return options?.engine === "model" ? "model" : "auto";
}

async function modelFallback(
  pages: string[],
  totalPages: number,
  unitNumbers: number[],
  diagnostics: BookDiagnostics,
  rulesError: ParseError | null,
  ruleWarnings: string[],
): Promise<ParseResult> {
  try {
    const model = await parseWithModel(pages, unitNumbers);
    if (model.units.length === 0) {
      throw new ModelParseError("модель не нашла ни одного упражнения с ключами.");
    }
    const ruleCatalog = listUnits(pages);
    const catalog =
      ruleCatalog.length > 0
        ? ruleCatalog
        : model.units.map((unit) => ({ number: unit.number, title: unit.title }));
    const warnings = [
      ...ruleWarnings,
      ...model.warnings,
      "Книга разобрана моделью: правила не справились.",
    ];
    return {
      pages: totalPages,
      catalog,
      units: model.units,
      warnings,
      skippedItems: model.skippedItems,
      diagnostics,
    };
  } catch (error) {
    const modelMessage =
      error instanceof ModelParseError
        ? error.message
        : `неизвестная ошибка (${error instanceof Error ? error.message : "без описания"})`;
    if (rulesError) {
      throw new ParseError(
        `${rulesError.message} Разбор моделью тоже не удался: ${modelMessage}`,
        diagnostics,
      );
    }
    throw new ParseError(
      `Не удалось разобрать книгу моделью: ${modelMessage}`,
      diagnostics,
    );
  }
}

/** Первый шаг: прочитать книгу и отдать список всех её юнитов. */
export async function scanBook(data: Uint8Array, options?: ParseOptions): Promise<ScanResult> {
  const engine = resolveEngine(options);
  const { pages, totalPages } = await readPages(data);
  const diagnostics = buildDiagnostics(pages, totalPages, findKeySectionStart(pages));

  let rulesError: ParseError | null = null;
  if (engine === "auto") {
    try {
      const prepared = prepareFromPages(pages, totalPages);
      if (prepared.catalog.length > 0) {
        return { pages: totalPages, catalog: prepared.catalog, warnings: [], diagnostics };
      }
      rulesError = new ParseError(
        "Не нашёл в книге ни оглавления, ни заголовков «Unit N», ни упражнений — список юнитов построить не из чего.",
        diagnostics,
      );
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      rulesError = error;
    }
  }

  try {
    const model = await parseWithModel(pages, []);
    if (model.units.length === 0) {
      throw new ModelParseError("модель не нашла в книге ни одного упражнения с ключами.");
    }
    return {
      pages: totalPages,
      catalog: model.units.map((unit) => ({ number: unit.number, title: unit.title })),
      warnings: ["Список юнитов построен моделью: правила не справились."],
      diagnostics,
    };
  } catch (error) {
    const modelMessage =
      error instanceof ModelParseError
        ? error.message
        : `неизвестная ошибка (${error instanceof Error ? error.message : "без описания"})`;
    if (rulesError) {
      throw new ParseError(
        `${rulesError.message} Разбор моделью тоже не удался: ${modelMessage}`,
        diagnostics,
      );
    }
    throw new ParseError(`Не удалось разобрать книгу моделью: ${modelMessage}`, diagnostics);
  }
}

/** Текст страницы для разбора упражнений: на странице с ключами — только часть до заголовка ключей. */
function exercisePageText(pages: string[], index: number, keyStart: number): string {
  if (index !== keyStart) return pages[index];
  const lines = pageLines(pages[index]);
  const cut = lines.findIndex(isKeyTitleLine);
  return cut >= 0 ? lines.slice(0, cut).join("\n") : "";
}

function parseRules(
  pages: string[],
  totalPages: number,
  unitNumbers: number[],
): ParseResult {
  const { keyStart, namedOnly, catalog, exercisePages, diagnostics } = prepareFromPages(
    pages,
    totalPages,
  );
  const titles = new Map(catalog.map((unit) => [unit.number, unit.title]));

  const warnings: string[] = [];
  const units: ParsedUnit[] = [];
  let skippedItems = 0;

  for (const unit of unitNumbers) {
    const pageIndexes = exercisePages.get(unit) ?? [];
    if (pageIndexes.length === 0) {
      warnings.push(
        `Unit ${unit}: не нашёл страницу с упражнениями (заголовки вида ${unit}.1, Exercise 1 или Упражнение 1).`,
      );
      continue;
    }

    const keys = parseKeyBlock(pages, keyStart, unit);
    if (!keys) {
      warnings.push(`Unit ${unit}: в разделе ключей нет блока «UNIT ${unit}».`);
      continue;
    }

    const exercises: ParsedExercise[] = [];
    const pagesOfUnit = pageIndexes.map((index) => exercisePageText(pages, index, keyStart));
    const blocks = splitExercises(pagesOfUnit, unit).filter(
      (block) => !namedOnly || block.number === String(unit),
    );
    for (const block of blocks) {
      const parsed = parseExerciseBlock(block, unit, keys.get(block.number));
      skippedItems += parsed.skipped;
      if (parsed.exercise.items.length > 0) exercises.push(parsed.exercise);
    }

    if (exercises.length === 0) {
      warnings.push(`Unit ${unit}: упражнения нашлись, но ни один пункт не сопоставился с ключом.`);
      continue;
    }

    const unitPage = findUnitPage(pages, unit, pageIndexes);
    units.push({
      number: unit,
      title: titles.get(unit) || (unitPage >= 0 ? unitTitle(pages, unitPage) : ""),
      exercises,
    });
  }

  if (units.length === 0 && warnings.length === 0) {
    throw new ParseError("Не выбрано ни одного юнита для разбора.", diagnostics);
  }

  if (skippedItems > 0) {
    warnings.push(`Пропущено заданий с несколькими пропусками в одном пункте: ${skippedItems}.`);
  }

  return { pages: totalPages, catalog, units, warnings, skippedItems, diagnostics };
}

/** Второй шаг: разобрать только выбранные юниты. */
export async function parseBook(
  data: Uint8Array,
  unitNumbers: number[],
  options?: ParseOptions,
): Promise<ParseResult> {
  const engine = resolveEngine(options);
  const { pages, totalPages } = await readPages(data);
  const diagnostics = buildDiagnostics(pages, totalPages, findKeySectionStart(pages));

  let rulesError: ParseError | null = null;
  let ruleWarnings: string[] = [];
  if (engine === "auto") {
    try {
      const rulesResult = parseRules(pages, totalPages, unitNumbers);
      if (rulesResult.units.length > 0) return rulesResult;
      ruleWarnings = rulesResult.warnings;
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      rulesError = error;
    }
  }

  return modelFallback(pages, totalPages, unitNumbers, diagnostics, rulesError, ruleWarnings);
}
