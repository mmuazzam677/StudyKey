/**
 * Answer checking for typed answers (word-bank and gap-fill exercises).
 *
 * Typing an answer by hand is noisy, so comparison is forgiving on things that
 * carry no grammar: case, full stops, apostrophes ("doesn't" = "dont" =
 * "doesnt"), extra spaces, and a stray trailing comma/exclamation mark.
 */
export function normalizeAnswer(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019\u02BC\u00B4`]/g, "'") // curly / typographic apostrophes
    .replace(/['.]/g, "") // doesn't -> doesnt, Mr. -> Mr
    .replace(/[!?,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isAnswerCorrect(value: string, keys: string[]): boolean {
  const given = normalizeAnswer(value);
  if (!given) return false;
  return keys.some((key) => normalizeAnswer(key) === given);
}
