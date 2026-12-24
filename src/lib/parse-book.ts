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

export type ScanResult = {
  pages: number;
  catalog: UnitListing[];
  warnings: string[];
};

export type ParseResult = ScanResult & {
  units: ParsedUnit[];
  skippedItems: number;
};

export class ParseError extends Error {}

const KEY_UNIT_HEADING = /^UNIT\s+(\d{1,3})$/;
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
  const re = new RegExp(`^${unit}\\.\\d{1,2}\\s+\\S`);
  return pageLines(page).some((line) => re.test(line));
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
 * заголовки вида «N.1», «N.2» … Это надёжнее шапки: шапка бывает свёрстана
 * как угодно, а номера упражнений всегда на своих местах.
 */
function indexExercisePages(pages: string[], sectionEnd: number): Map<number, number[]> {
  const heading = /^(\d{1,3})\.(\d{1,2})\s+\S/;
  const byUnit = new Map<number, number[]>();
  for (let i = 0; i < Math.min(sectionEnd, pages.length); i++) {
    for (const line of pageLines(pages[i])) {
      const match = heading.exec(line);
      if (!match) continue;
      const unit = Number(match[1]);
      if (!Number.isInteger(unit) || unit < 1 || unit > 400) continue;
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

function findKeySectionStart(pages: string[]): number {
  for (let i = 0; i < pages.length; i++) {
    if (pageLines(pages[i]).some((line) => KEY_UNIT_HEADING.test(line))) return i;
  }
  return -1;
}

type KeyBlock = Map<string, Map<string, string>>;

function parseKeyBlock(pages: string[], keyStart: number, unit: number): KeyBlock | null {
  const lines = pages
    .slice(keyStart)
    .flatMap((page) => page.split("\n"))
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const from = lines.findIndex((line) => line === `UNIT ${unit}`);
  if (from < 0) return null;

  let to = lines.findIndex((line, i) => i > from && KEY_UNIT_HEADING.test(line));
  if (to < 0) to = lines.length;

  const byExercise: KeyBlock = new Map();
  let current: Map<string, string> | null = null;
  let lastNumber: string | null = null;

  for (const line of lines.slice(from + 1, to)) {
    const exerciseHeading = new RegExp(`^${unit}\\.(\\d{1,2})$`).exec(line);
    if (exerciseHeading) {
      current = new Map();
      byExercise.set(exerciseHeading[1], current);
      lastNumber = null;
      continue;
    }
    const answer = /^(\d{1,2})[.)]?\s+(.+)$/.exec(line);
    if (current && answer) {
      current.set(answer[1], answer[2].trim());
      lastNumber = answer[1];
      continue;
    }
    // Перенос строки внутри ответа ключа.
    if (current && lastNumber) {
      current.set(lastNumber, `${current.get(lastNumber) ?? ""} ${line}`.trim());
    }
  }
  return byExercise;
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
  const heading = new RegExp(`^${unit}\\.(\\d{1,2})\\s+(.+)$`);
  const blocks: RawExercise[] = [];
  for (const page of pages) {
    for (const line of pageLines(page)) {
      if (isPageFurniture(line)) continue;
      const match = heading.exec(line);
      if (match) {
        blocks.push({ number: match[1], title: match[2].trim(), lines: [] });
        continue;
      }
      blocks.at(-1)?.lines.push(line);
    }
  }
  return blocks;
}

function looksLikeWordBank(line: string): boolean {
  const tokens = line.split(/\s+/);
  if (tokens.length < 3) return false;
  return tokens.every((token) => /^[A-Za-z][A-Za-z()'’/-]*$/.test(token));
}

function parseExerciseBlock(
  block: RawExercise,
  unit: number,
  keys: Map<string, string> | undefined,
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

  for (const raw of rawItems) {
    const keyAnswer = keys?.get(raw.number);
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
  return /^contents$/i.test(pageLines(page)[0] ?? "");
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
      for (let k = 0; k < Math.min(6, lines.length - 1); k++) {
        if (!/^unit$/i.test(lines[k])) continue;
        const number = Number(lines[k + 1]);
        if (!Number.isInteger(number) || number < 1 || number > 400) continue;
        if (found.has(number)) continue;
        // Настоящий юнит — тот, рядом с которым есть упражнения «N.1», «N.2» …
        const hasExercises = pages
          .slice(i, i + 4)
          .some((page) => page !== undefined && hasExerciseHeading(page, number));
        if (!hasExercises) continue;
        found.set(number, headerTitle(lines, k));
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

  const textLength = pages.reduce((sum, page) => sum + page.trim().length, 0);
  if (textLength < 500) {
    throw new ParseError(
      "В PDF нет текстового слоя — похоже, это сканы страниц. Такой файл пока не разбирается.",
    );
  }

  return { pages, totalPages };
}

async function prepare(data: Uint8Array) {
  const { pages, totalPages } = await readPages(data);

  const keyStart = findKeySectionStart(pages);
  if (keyStart < 0) {
    throw new ParseError(
      "Не нашёл раздел ключей в конце книги (страницы с заголовками вида «UNIT 1»). Без ключей проверять ответы не по чему.",
    );
  }

  const sectionEnd = findUnitsSectionEnd(pages);
  return {
    pages,
    totalPages,
    keyStart,
    catalog: listUnits(pages),
    exercisePages: indexExercisePages(pages, Math.min(sectionEnd, keyStart)),
  };
}

/** Первый шаг: прочитать книгу и отдать список всех её юнитов. */
export async function scanBook(data: Uint8Array): Promise<ScanResult> {
  const { totalPages, catalog } = await prepare(data);
  if (catalog.length === 0) {
    throw new ParseError(
      "Не нашёл в книге ни оглавления, ни заголовков «Unit N» — список юнитов построить не из чего.",
    );
  }
  return { pages: totalPages, catalog, warnings: [] };
}

/** Второй шаг: разобрать только выбранные юниты. */
export async function parseBook(data: Uint8Array, unitNumbers: number[]): Promise<ParseResult> {
  const { pages, totalPages, keyStart, catalog, exercisePages } = await prepare(data);
  const titles = new Map(catalog.map((unit) => [unit.number, unit.title]));

  const warnings: string[] = [];
  const units: ParsedUnit[] = [];
  let skippedItems = 0;

  for (const unit of unitNumbers) {
    const pageIndexes = exercisePages.get(unit) ?? [];
    if (pageIndexes.length === 0) {
      warnings.push(`Unit ${unit}: не нашёл страницу с упражнениями (заголовки вида ${unit}.1).`);
      continue;
    }

    const keys = parseKeyBlock(pages, keyStart, unit);
    if (!keys) {
      warnings.push(`Unit ${unit}: в разделе ключей нет блока «UNIT ${unit}».`);
      continue;
    }

    const exercises: ParsedExercise[] = [];
    const pagesOfUnit = pageIndexes.map((index) => pages[index]);
    for (const block of splitExercises(pagesOfUnit, unit)) {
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
    throw new ParseError("Не выбрано ни одного юнита для разбора.");
  }

  if (skippedItems > 0) {
    warnings.push(`Пропущено заданий с несколькими пропусками в одном пункте: ${skippedItems}.`);
  }

  return { pages: totalPages, catalog, units, warnings, skippedItems };
}
