import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  BookDiagnostics,
  ParsedItem,
  ParsedUnit,
  ParseResult,
  UnitListing,
} from "~/lib/parse-book";
import { isAnswerCorrect } from "~/lib/answers";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, formatFileSize } from "~/lib/limits";
import {
  bookKey,
  getBook,
  getBookProgress,
  getRecentBook,
  progressPercent,
  saveBook,
  saveProgress,
  type UnitProgress,
} from "~/lib/progress";

export const Route = createFileRoute("/upload")({
  head: () => ({
    meta: [
      { title: "Загрузить PDF-учебник — StudyKey" },
      {
        name: "description",
        content:
          "Загрузите PDF-учебник с упражнениями и ключами: StudyKey соберёт из него интерактивную страницу с проверкой ответов по ключам книги.",
      },
    ],
  }),
  component: UploadPage,
});

/** Индекс юнита, который открывали последним — с него и продолжаем. */
function recentUnitIndex(
  units: ParsedUnit[],
  progress: Record<number, UnitProgress>,
): number {
  const recent = Object.values(progress).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!recent) return 0;
  const index = units.findIndex((unit) => unit.number === recent.unit);
  return index >= 0 ? index : 0;
}

const SERVER_UNAVAILABLE = "Сервер был недоступен. Попробуйте ещё раз.";
/** Сколько ждём ответа сервера, прежде чем считать, что он недоступен. */
const REQUEST_TIMEOUT_MS = 240_000;

/** Текст ошибки, когда сервер ответил не JSON: показываем настоящий код и ответ. */
function describeHttpFailure(status: number, raw: string): string {
  const text = raw.trim().replace(/\s+/g, " ").slice(0, 200);
  return text
    ? `Сервер ответил ошибкой HTTP ${status}: ${text}`
    : `Сервер ответил ошибкой HTTP ${status} без пояснения.`;
}

function UploadPage() {
  const [stage, setStage] = useState<"idle" | "scanning" | "choose" | "parsing" | "ready">("idle");
  const [error, setError] = useState("");
  const [diagnostics, setDiagnostics] = useState<BookDiagnostics | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const lastAttempt = useRef<{ mode: "scan" | "parse"; units: number[] } | null>(null);
  const [catalog, setCatalog] = useState<UnitListing[]>([]);
  const [pagesCount, setPagesCount] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [filter, setFilter] = useState("");
  const [result, setResult] = useState<ParseResult | null>(null);
  const [fileName, setFileName] = useState("");
  const [activeUnit, setActiveUnit] = useState(0);
  const [storedKey, setStoredKey] = useState("");
  const [unitProgress, setUnitProgress] = useState<Record<number, UnitProgress>>({});
  const [restored, setRestored] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const unitTopRef = useRef<HTMLElement | null>(null);

  const busy = stage === "scanning" || stage === "parsing";

  // Возврат на сайт: показываем последнюю разобранную книгу с сохранённым прогрессом.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const stored = await getRecentBook();
      if (!alive || !stored) return;
      const progress = await getBookProgress(stored.key);
      if (!alive) return;
      setStoredKey(stored.key);
      setFileName(stored.name);
      setPagesCount(stored.pages);
      setCatalog(stored.catalog);
      setUnitProgress(progress);
      setResult({
        pages: stored.pages,
        catalog: stored.catalog,
        units: stored.units,
        warnings: [],
        skippedItems: 0,
      });
      setDiagnostics(null);
      setActiveUnit(recentUnitIndex(stored.units, progress));
      setStage("ready");
      setRestored(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  async function send(mode: "scan" | "parse", unitsOverride?: number[]) {
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setError("Выберите PDF-файл.");
      return;
    }
    const unitsToParse = unitsOverride ?? selected;

    setError("");
    setDiagnostics(null);
    setServerDown(false);
    lastAttempt.current = { mode, units: unitsToParse };
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(
        `Файл «${file.name}» весит ${formatFileSize(file.size)} — больше ${MAX_UPLOAD_LABEL}. Такой PDF пока не разбираем.`,
      );
      return;
    }
    setStage(mode === "scan" ? "scanning" : "parsing");

    const form = new FormData();
    form.append("file", file);
    form.append("mode", mode);
    if (mode === "parse") form.append("units", unitsToParse.join(","));
    // Скрытый переключатель для теста: ?engine=model разбирает книгу только моделью.
    if (new URLSearchParams(window.location.search).get("engine") === "model") {
      form.append("engine", "model");
    }

    const failServer = (message = SERVER_UNAVAILABLE) => {
      setDiagnostics(null);
      setServerDown(true);
      setError(message);
      setStage(catalog.length > 0 ? (result ? "ready" : "choose") : "idle");
    };

    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let response: Response;
      let raw = "";
      try {
        response = await fetch("/api/parse-book", {
          method: "POST",
          body: form,
          signal: controller.signal,
        });
        raw = await response.text();
      } catch (caught) {
        // Сеть, обрыв или таймаут — сервер не ответил.
        const aborted = caught instanceof DOMException && caught.name === "AbortError";
        failServer(
          aborted
            ? `Сервер не ответил за ${REQUEST_TIMEOUT_MS / 1000} секунд. Попробуйте ещё раз.`
            : SERVER_UNAVAILABLE,
        );
        return;
      } finally {
        window.clearTimeout(timer);
      }

      let parsed: unknown = null;
      try {
        parsed = raw.trim() ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object") {
        // Не JSON, пустой или оборванный ответ — показываем настоящий HTTP-код и текст.
        failServer(describeHttpFailure(response.status, raw));
        return;
      }
      const payload = parsed as ParseResult & {
        error?: string;
        diagnostics?: BookDiagnostics;
      };
      if (!response.ok || payload.error) {
        const message = typeof payload.error === "string" ? payload.error.trim() : "";
        if (message && ![502, 503, 504].includes(response.status)) {
          setDiagnostics(payload.diagnostics ?? null);
          throw new Error(`${message} (HTTP ${response.status})`);
        }
        failServer(
          message ? `${message} (HTTP ${response.status})` : describeHttpFailure(response.status, raw),
        );
        return;
      }
      setDiagnostics(payload.diagnostics ?? null);
      const shaped =
        mode === "scan"
          ? Array.isArray(payload.catalog) && typeof payload.pages === "number"
          : Array.isArray(payload.units) && Array.isArray(payload.catalog);
      if (!shaped) {
        failServer();
        return;
      }

      setFileName(file.name);
      setCatalog(payload.catalog);
      setPagesCount(payload.pages);

      const key = bookKey(payload.pages, payload.catalog);
      setStoredKey(key);
      const savedProgress = await getBookProgress(key);
      setUnitProgress(savedProgress);

      if (mode === "scan") {
        const stored = await getBook(key);
        if (stored && stored.units.length > 0) {
          // Эта книга уже разбиралась — возвращаем к сохранённому.
          setResult({
            pages: stored.pages,
            catalog: stored.catalog.length > 0 ? stored.catalog : payload.catalog,
            units: stored.units,
            warnings: [],
            skippedItems: 0,
          });
          setDiagnostics(null);
          setActiveUnit(recentUnitIndex(stored.units, savedProgress));
          setRestored(true);
          setStage("ready");
          return;
        }
        setResult(null);
        setSelected([]);
        setFilter("");
        setRestored(false);
        setStage("choose");
        return;
      }

      await saveBook({
        key,
        name: file.name,
        pages: payload.pages,
        catalog: payload.catalog,
        units: payload.units,
        updatedAt: Date.now(),
      });
      setResult(payload);
      setActiveUnit(0);
      setRestored(false);
      setStage("ready");
    } catch (caught) {
      setServerDown(false);
      setError(
        caught instanceof Error ? caught.message : "Не удалось загрузить и разобрать файл.",
      );
      setStage(catalog.length > 0 ? (result ? "ready" : "choose") : "idle");
    }
  }

  function retry() {
    const attempt = lastAttempt.current;
    if (!attempt) return;
    void send(attempt.mode, attempt.units);
  }

  function parseWholeBook() {
    const all = catalog.map((entry) => entry.number);
    setSelected(all);
    void send("parse", all);
  }

  const recentUnit = useMemo(() => {
    return Object.values(unitProgress)
      .filter((entry) => result?.units.some((unit) => unit.number === entry.unit))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }, [unitProgress, result]);

  function continueRecent() {
    if (!recentUnit || !result) return;
    const index = result.units.findIndex((unit) => unit.number === recentUnit.unit);
    if (index >= 0) setActiveUnit(index);
    unitTopRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function toggle(number: number) {
    setSelected((previous) =>
      previous.includes(number)
        ? previous.filter((value) => value !== number)
        : [...previous, number].sort((a, b) => a - b),
    );
  }

  const query = filter.trim().toLowerCase();
  const visibleUnits = catalog.filter(
    (entry) => !query || `${entry.number} ${entry.title}`.toLowerCase().includes(query),
  );
  const currentUnit = result?.units[activeUnit];

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      <main className="mx-auto flex max-w-3xl flex-col px-5 py-10 sm:py-14">
        <div className="flex items-center justify-between gap-4">
          <Link to="/" className="text-sm font-semibold text-indigo-700 hover:text-indigo-900">
            ← StudyKey
          </Link>
          <Link
            to="/"
            className="rounded-xl border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-white"
          >
            На главную
          </Link>
        </div>

        <h1 className="mt-8 text-3xl font-bold tracking-tight sm:text-4xl">
          Загрузите PDF-учебник
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-slate-600">
          StudyKey читает оглавление книги и показывает список всех её юнитов. Выберите любые из
          них — разберутся только выбранные: упражнения по номерам вида 1.1 / 1.2 или Exercise N /
          Упражнение N и ключи из конца книги.
        </p>

        {restored && (
          <div className="mt-6 flex flex-wrap items-center gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-[13px] text-indigo-900">
            <p className="flex-1">
              Вернулись к сохранённому: «{fileName}». Прогресс по юнитам уже на месте.
            </p>
            {recentUnit && (
              <button
                type="button"
                onClick={continueRecent}
                className="cursor-pointer rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-700"
              >
                Продолжить · {recentUnit.label} · {progressPercent(recentUnit)}%
              </button>
            )}
          </div>
        )}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send("scan");
          }}
          className="mt-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
        >
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf,.pdf"
            onChange={() => {
              setCatalog([]);
              setResult(null);
              setSelected([]);
              setError("");
              setDiagnostics(null);
              setServerDown(false);
              lastAttempt.current = null;
              setStoredKey("");
              setUnitProgress({});
              setRestored(false);
              setStage("idle");
            }}
            className="block w-full cursor-pointer rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-sm text-slate-600 file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:bg-indigo-600 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-white hover:border-indigo-400"
          />
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={busy}
              className={`rounded-xl px-5 py-2.5 text-sm font-semibold text-white transition ${
                busy
                  ? "cursor-wait bg-indigo-400"
                  : "cursor-pointer bg-indigo-600 hover:bg-indigo-700"
              }`}
            >
              {stage === "scanning" ? "Читаю книгу…" : "Показать список юнитов"}
            </button>
            <span className="text-[13px] text-slate-500">
              {busy
                ? "Это может занять до минуты: книга читается целиком."
                : `PDF с текстовым слоем, до ${MAX_UPLOAD_LABEL}.`}
            </span>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] leading-relaxed text-rose-800"
            >
              <p className="font-semibold">Разбор не удался</p>
              <p className="mt-1">{error}</p>
              {serverDown && lastAttempt.current && (
                <button
                  type="button"
                  onClick={retry}
                  disabled={busy}
                  className={`mt-3 rounded-xl px-4 py-2 text-xs font-semibold text-white transition ${
                    busy ? "cursor-wait bg-indigo-400" : "cursor-pointer bg-indigo-600 hover:bg-indigo-700"
                  }`}
                >
                  {busy ? "Повторяю…" : "Повторить"}
                </button>
              )}
            </div>
          )}

          {diagnostics && (error || (result && result.units.length === 0)) && (
            <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-[13px] leading-relaxed text-slate-700">
              <p className="font-semibold text-slate-900">Что нашёл разбор</p>
              <ul className="mt-2 space-y-1">
                <li>
                  Страниц с текстовым слоем: {diagnostics.textPages} из {diagnostics.totalPages}.
                </li>
                <li>
                  Раздел ключей:{" "}
                  {diagnostics.keySectionFound
                    ? `найден${diagnostics.keySectionPage ? ` (стр. ${diagnostics.keySectionPage})` : ""}.`
                    : "не найден."}
                </li>
                <li>
                  Номера упражнений:{" "}
                  {diagnostics.exerciseNumbers.length > 0
                    ? diagnostics.exerciseNumbers.join(", ")
                    : "не найдены."}
                </li>
                <li>
                  Заголовки упражнений:{" "}
                  {diagnostics.exerciseHeadings.length > 0
                    ? diagnostics.exerciseHeadings.join("; ")
                    : "не найдены."}
                </li>
              </ul>
            </div>
          )}
        </form>

        {catalog.length > 0 && (
          <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-5 py-4 sm:px-6">
              <div>
                <p className="text-[11px] font-semibold tracking-[0.12em] text-slate-500 uppercase">
                  {fileName}
                </p>
                <h2 className="mt-1 text-lg font-bold">
                  Юниты книги — {catalog.length}
                </h2>
              </div>
              <p className="text-[13px] text-slate-500">Страниц в файле: {pagesCount}</p>
            </div>

            <div className="px-5 py-4 sm:px-6">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Поиск по номеру или названию"
                  aria-label="Поиск юнита"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 sm:w-64"
                />
                <span className="text-[13px] text-slate-600">
                  Выбрано: <span className="font-semibold tabular-nums">{selected.length}</span>
                </span>
                {selected.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelected([])}
                    className="cursor-pointer text-[13px] font-semibold text-indigo-700 hover:text-indigo-900"
                  >
                    Снять выбор
                  </button>
                )}
              </div>

              <ul className="mt-3 max-h-80 space-y-1 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50/60 p-2">
                {visibleUnits.map((entry) => {
                  const isSelected = selected.includes(entry.number);
                  const saved = unitProgress[entry.number];
                  const percent = progressPercent(saved);
                  return (
                    <li key={entry.number}>
                      <button
                        type="button"
                        onClick={() => toggle(entry.number)}
                        aria-pressed={isSelected}
                        className={`flex w-full items-baseline gap-2 rounded-lg px-3 py-2 text-left text-[14px] transition ${
                          isSelected
                            ? "bg-indigo-600 text-white"
                            : "bg-white text-slate-800 hover:bg-indigo-50"
                        }`}
                      >
                        <span
                          className={`text-xs font-bold tabular-nums ${
                            isSelected ? "text-indigo-200" : "text-slate-400"
                          }`}
                        >
                          {entry.number}
                        </span>
                        <span className="font-medium">{entry.title || "без названия"}</span>
                        {saved && (
                          <span
                            className={`ml-auto text-[11px] font-semibold tabular-nums ${
                              isSelected
                                ? "text-indigo-100"
                                : percent >= 100
                                  ? "text-emerald-700"
                                  : "text-indigo-600"
                            }`}
                          >
                            {percent >= 100 ? "пройден" : `${percent}%`}
                          </span>
                        )}
                        {isSelected && <span className="text-xs">✓</span>}
                      </button>
                    </li>
                  );
                })}
                {visibleUnits.length === 0 && (
                  <li className="px-3 py-2 text-[13px] text-slate-500">
                    По запросу «{filter.trim()}» ничего не нашлось.
                  </li>
                )}
              </ul>

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void send("parse")}
                  disabled={selected.length === 0 || busy}
                  className={`rounded-xl px-5 py-2.5 text-sm font-semibold text-white transition ${
                    selected.length === 0 || busy
                      ? "cursor-not-allowed bg-slate-300"
                      : "cursor-pointer bg-indigo-600 hover:bg-indigo-700"
                  }`}
                >
                  {stage === "parsing"
                    ? "Разбираю выбранные юниты…"
                    : `Разобрать выбранные${selected.length > 0 ? ` (${selected.length})` : ""}`}
                </button>
                <button
                  type="button"
                  onClick={parseWholeBook}
                  disabled={busy || catalog.length === 0}
                  className={`rounded-xl border px-5 py-2.5 text-sm font-semibold transition ${
                    busy || catalog.length === 0
                      ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400"
                      : "cursor-pointer border-indigo-300 bg-white text-indigo-700 hover:bg-indigo-50"
                  }`}
                >
                  {stage === "parsing"
                    ? "Разбираю…"
                    : `Весь учебник — отметить и разобрать все ${catalog.length}`}
                </button>
                <span className="text-[13px] text-slate-500">
                  {selected.length === 0
                    ? "Отметьте юниты или разберите весь учебник целиком."
                    : "Упражнения и ключи берутся из этого же PDF."}
                </span>
              </div>
            </div>
          </section>
        )}

        {result && result.warnings.length > 0 && (
          <ul className="mt-6 space-y-1 rounded-xl bg-amber-50 px-4 py-3 text-[13px] text-amber-800">
            {result.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}

        {result && result.units.length > 0 && (
          <section ref={unitTopRef} className="mt-8 scroll-mt-6">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h2 className="text-xl font-bold">
                Разобрано юнитов: {result.units.length}
              </h2>
              {recentUnit && (
                <button
                  type="button"
                  onClick={continueRecent}
                  className="cursor-pointer rounded-xl bg-indigo-600 px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-indigo-700"
                >
                  Продолжить · {recentUnit.label} · {progressPercent(recentUnit)}%
                </button>
              )}
            </div>

            {result.units.length > 1 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {result.units.map((candidate, index) => {
                  const percent = progressPercent(unitProgress[candidate.number]);
                  return (
                    <button
                      key={candidate.number}
                      type="button"
                      onClick={() => setActiveUnit(index)}
                      className={`max-w-[18rem] cursor-pointer truncate rounded-lg px-3 py-1.5 text-[13px] font-semibold transition ${
                        index === activeUnit
                          ? "bg-indigo-600 text-white"
                          : "border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      {candidate.number} · {candidate.title}
                      {percent > 0 && (
                        <span
                          className={`ml-1.5 tabular-nums ${
                            index === activeUnit ? "text-indigo-200" : "text-indigo-600"
                          }`}
                        >
                          {percent}%
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {currentUnit && (
              <>
                <h3 className="mt-4 text-lg font-bold">
                  {currentUnit.number} · {currentUnit.title || "без названия"}
                </h3>
                <p className="mt-1 text-[13px] text-slate-500">
                  Упражнений: {currentUnit.exercises.length} · пунктов:{" "}
                  {currentUnit.exercises.reduce((sum, exercise) => sum + exercise.items.length, 0)}
                  {unitProgress[currentUnit.number] &&
                    ` · пройдено ${progressPercent(unitProgress[currentUnit.number])}%`}
                </p>
                <UnitView
                  key={`${storedKey}-${currentUnit.number}`}
                  unit={currentUnit}
                  storedKey={storedKey}
                  bookName={fileName}
                  saved={unitProgress[currentUnit.number]}
                  onSaved={(progress) =>
                    setUnitProgress((previous) => ({ ...previous, [progress.unit]: progress }))
                  }
                />
              </>
            )}
          </section>
        )}

        {result && result.units.length === 0 && (
          <p className="mt-6 rounded-xl bg-amber-50 px-4 py-3 text-[13px] text-amber-800">
            Выбранные юниты не собрались. Попробуйте другие юниты или другой PDF.
          </p>
        )}

        <footer className="mt-12 border-t border-slate-200 pt-5 text-xs text-slate-500">
          StudyKey · упражнения и ключи разбираются из вашего PDF
        </footer>
      </main>
    </div>
  );
}

function UnitView({
  unit,
  storedKey,
  bookName,
  saved,
  onSaved,
}: {
  unit: ParsedUnit;
  storedKey: string;
  bookName: string;
  saved?: UnitProgress;
  onSaved: (progress: UnitProgress) => void;
}) {
  const allItems = useMemo(() => unit.exercises.flatMap((exercise) => exercise.items), [unit]);
  const indexById = useMemo(
    () => new Map(allItems.map((item, index) => [item.id, index])),
    [allItems],
  );
  const total = allItems.length;

  const [answers, setAnswers] = useState<Record<string, string>>(() => saved?.answers ?? {});
  const [checked, setChecked] = useState<Record<string, boolean>>(() => saved?.checked ?? {});
  const [position, setPosition] = useState(() => saved?.position ?? 0);
  const [resumed] = useState(() => (saved?.position ?? 0) > 0);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const hadSaved = useRef(Boolean(saved));
  const latest = useRef({ answers, checked, position });
  latest.current = { answers, checked, position };

  const checkedCount = allItems.filter((item) => checked[item.id]).length;
  const correctCount = allItems.filter(
    (item) => checked[item.id] && isAnswerCorrect(answers[item.id] ?? "", item.keys),
  ).length;
  const allChecked = total > 0 && checkedCount === total;

  function buildProgress(values: { answers: Record<string, string>; checked: Record<string, boolean>; position: number }): UnitProgress {
    return {
      id: `${storedKey}|${unit.number}`,
      bookKey: storedKey,
      bookName,
      unit: unit.number,
      label: `Unit ${unit.number} · ${unit.title || "без названия"}`,
      href: "/upload",
      answers: values.answers,
      checked: values.checked,
      position: values.position,
      total,
      correct: allItems.filter(
        (item) => values.checked[item.id] && isAnswerCorrect(values.answers[item.id] ?? "", item.keys),
      ).length,
      updatedAt: Date.now(),
    };
  }

  // Вернулись к юниту — прокручиваем к пункту, на котором остановились.
  useEffect(() => {
    const item = allItems[saved?.position ?? 0];
    if (!saved || !item || saved.position <= 0) return;
    document.getElementById(`item-${item.id}`)?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (allChecked && resultRef.current) {
      resultRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [allChecked]);

  // Прогресс сохраняется в браузере: ответы, верно/неверно и текущая позиция.
  useEffect(() => {
    const hasWork = Object.keys(answers).length > 0 || Object.keys(checked).length > 0;
    if (!hasWork && !hadSaved.current) return;
    hadSaved.current = true;
    const timer = window.setTimeout(() => {
      const progress = buildProgress({ answers, checked, position });
      void saveProgress(progress);
      onSaved(progress);
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answers, checked, position, storedKey, unit.number]);

  // Закрытие вкладки до срабатывания задержки — сохраняем сразу.
  useEffect(() => {
    function flush() {
      const values = latest.current;
      const hasWork = Object.keys(values.answers).length > 0 || Object.keys(values.checked).length > 0;
      if (!hasWork && !hadSaved.current) return;
      void saveProgress(buildProgress(values));
    }
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function setAnswer(itemId: string, value: string) {
    setAnswers((previous) => ({ ...previous, [itemId]: value }));
    const index = indexById.get(itemId);
    if (index !== undefined) setPosition(index);
  }

  function checkExercise(exercise: ParsedUnit["exercises"][number]) {
    setChecked((previous) => {
      const next = { ...previous };
      for (const item of exercise.items) next[item.id] = true;
      return next;
    });
    const last = exercise.items.at(-1);
    const index = last ? indexById.get(last.id) : undefined;
    if (index !== undefined) setPosition(index);
  }

  return (
    <div className="mt-5 space-y-4">
      {resumed && !allChecked && (
        <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 px-4 py-2.5 text-[13px] leading-relaxed text-indigo-900">
          Продолжаем с сохранённого места — пункт {position + 1} из {total}. Проверено{" "}
          {checkedCount}, верно {correctCount}.
        </div>
      )}
      {unit.exercises.map((exercise) => {
        const exerciseChecked = exercise.items.every((item) => checked[item.id]);
        const filled = exercise.items.every((item) => (answers[item.id] ?? "").trim().length > 0);

        return (
          <article
            key={exercise.number}
            className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
          >
            <div className="border-b border-slate-100 bg-slate-50/70 px-5 py-3.5 sm:px-6">
              <p className="text-[11px] font-semibold tracking-[0.12em] text-indigo-600 uppercase">
                Задание {unit.number}.{exercise.number}
              </p>
              <h3 className="mt-1 text-[15px] leading-relaxed font-semibold text-slate-900">
                {exercise.title}
              </h3>
              {exercise.wordBank.length > 0 && (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {exercise.wordBank.map((word) => (
                    <li
                      key={word}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[13px] text-slate-700"
                    >
                      {word}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <ol className="divide-y divide-slate-100">
              {exercise.items.map((item) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  value={answers[item.id] ?? ""}
                  isChecked={!!checked[item.id]}
                  onChange={(value) => setAnswer(item.id, value)}
                  onFocus={() => {
                    const index = indexById.get(item.id);
                    if (index !== undefined) setPosition(index);
                  }}
                />
              ))}
            </ol>

            <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 bg-slate-50/60 px-5 py-3.5 sm:px-6">
              {exerciseChecked ? (
                <p className="text-[13px] font-medium text-slate-600">
                  Проверено:{" "}
                  <span className="tabular-nums">
                    {
                      exercise.items.filter((item) =>
                        isAnswerCorrect(answers[item.id] ?? "", item.keys),
                      ).length
                    }
                  </span>{" "}
                  из {exercise.items.length}
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => checkExercise(exercise)}
                    disabled={!filled}
                    className={`rounded-xl px-5 py-2.5 text-sm font-semibold transition ${
                      filled
                        ? "cursor-pointer bg-indigo-600 text-white hover:bg-indigo-700"
                        : "cursor-not-allowed bg-slate-200 text-slate-500"
                    }`}
                  >
                    Проверить
                  </button>
                  <span className="text-[13px] text-slate-500">
                    {filled
                      ? "Проверка по ключам книги."
                      : `Заполните все ${exercise.items.length} пропусков.`}
                  </span>
                </>
              )}
            </div>
          </article>
        );
      })}

      <div ref={resultRef}>
        {allChecked && (
          <ResultPanel
            correct={correctCount}
            total={total}
            items={allItems}
            answers={answers}
            onRestart={() => {
              setAnswers({});
              setChecked({});
              setPosition(0);
            }}
          />
        )}
      </div>
    </div>
  );
}

function ItemRow({
  item,
  value,
  isChecked,
  onChange,
  onFocus,
}: {
  item: ParsedItem;
  value: string;
  isChecked: boolean;
  onChange: (value: string) => void;
  onFocus: () => void;
}) {
  const isRight = isChecked && isAnswerCorrect(value, item.keys);
  const inputClass = `rounded-lg border px-2.5 py-1 text-[15px] font-medium outline-none transition ${
    isChecked
      ? isRight
        ? "border-emerald-400 bg-emerald-50 text-emerald-900"
        : "border-rose-400 bg-rose-50 text-rose-900"
      : "border-slate-300 bg-white text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
  }`;

  // Пункт с несколькими пропусками: ответы хранятся одной строкой через «…».
  const gapCount = item.parts ? item.parts.length - 1 : 0;
  const pieces = value.split("…").map((piece) => piece.trim());
  const setPiece = (index: number, next: string) => {
    const updated = Array.from({ length: gapCount }, (_, i) => pieces[i] ?? "");
    updated[index] = next;
    onChange(updated.join(" … "));
  };

  return (
    <li id={`item-${item.id}`} className="scroll-mt-24 px-5 py-3.5 sm:px-6">
      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-2 text-[15px] leading-relaxed text-slate-900">
        <span className="mr-1 text-xs font-bold text-slate-400">{item.number}</span>

        {item.kind === "choice" ? (
          <span>{item.prompt}</span>
        ) : item.kind === "answer" ? (
          <span>{item.prompt}</span>
        ) : item.kind === "multi" && item.parts ? (
          <>
            {item.parts.map((part, index) => (
              <span key={index} className="contents">
                {part && <span>{part}</span>}
                {index < gapCount && (
                  <input
                    type="text"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={pieces[index] ?? ""}
                    disabled={isChecked}
                    onChange={(event) => setPiece(index, event.target.value)}
                    onFocus={onFocus}
                    placeholder="…"
                    aria-label={`Ответ ${item.id}, пропуск ${index + 1}`}
                    className={`${inputClass} w-28 sm:w-36`}
                  />
                )}
              </span>
            ))}
          </>
        ) : (
          <>
            {item.before && <span>{item.before}</span>}
            <input
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={value}
              disabled={isChecked}
              onChange={(event) => onChange(event.target.value)}
              onFocus={onFocus}
              placeholder="…"
              aria-label={`Ответ ${item.id}`}
              className={`${inputClass} w-36 sm:w-48`}
            />
            {item.after && <span>{item.after}</span>}
          </>
        )}

        {isChecked && (
          <span
            className={`ml-auto text-xs font-semibold ${isRight ? "text-emerald-700" : "text-rose-600"}`}
          >
            {isRight ? "верно" : "неверно"}
          </span>
        )}
      </div>

      {item.kind === "choice" && item.options && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {item.options.map((option) => {
            const chosen = value === option.text;
            const optionRight = isChecked && isAnswerCorrect(option.text, item.keys);
            return (
              <button
                key={option.label}
                type="button"
                disabled={isChecked}
                onClick={() => onChange(option.text)}
                className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[13px] transition ${
                  isChecked && optionRight
                    ? "border-emerald-400 bg-emerald-50 text-emerald-900"
                    : chosen
                      ? "border-rose-300 bg-rose-50 text-rose-900"
                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                } ${isChecked ? "cursor-default" : ""}`}
              >
                <span className="mr-1 font-semibold text-slate-400">{option.label}</span>
                {option.text}
              </button>
            );
          })}
        </div>
      )}

      {item.kind === "answer" && (
        <div className="mt-2">
          <input
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={value}
            disabled={isChecked}
            onChange={(event) => onChange(event.target.value)}
            onFocus={onFocus}
            placeholder="Введите ответ"
            aria-label={`Ответ ${item.id}`}
            className={`${inputClass} w-full sm:w-2/3`}
          />
        </div>
      )}

      {isChecked && !isRight && (
        <div
          role="status"
          className="mt-2 rounded-xl bg-rose-50 px-3 py-2 text-[13px] leading-relaxed text-rose-800"
        >
          Правильный вариант: <span className="font-semibold">{item.keys[0]}</span>
          {value.trim() ? (
            <>
              {" "}
              · у вас: <span className="italic">{value.trim()}</span>
            </>
          ) : null}
        </div>
      )}
    </li>
  );
}

function ResultPanel({
  correct,
  total,
  items,
  answers,
  onRestart,
}: {
  correct: number;
  total: number;
  items: ParsedItem[];
  answers: Record<string, string>;
  onRestart: () => void;
}) {
  const percent = total > 0 ? Math.round((correct / total) * 100) : 0;
  const mistakes = items.filter((item) => !isAnswerCorrect(answers[item.id] ?? "", item.keys));

  const verdict =
    percent === 100
      ? "Отлично — ни одной ошибки."
      : percent >= 75
        ? "Хороший результат."
        : percent >= 50
          ? "Неплохо, но есть что повторить."
          : "Стоит повторить этот юнит.";

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-col items-center gap-2 bg-gradient-to-br from-indigo-600 to-violet-600 px-6 py-8 text-center text-white">
        <p className="text-xs font-semibold tracking-[0.16em] uppercase opacity-80">Результат</p>
        <p className="text-4xl font-bold tabular-nums">
          {correct} <span className="text-2xl font-semibold opacity-70">из {total}</span>
        </p>
        <p className="text-sm opacity-90">
          {percent}% · {verdict}
        </p>
      </div>

      <div className="px-5 py-5 sm:px-6">
        {mistakes.length === 0 ? (
          <p className="text-sm text-slate-600">Все ответы верные. Можно брать следующий юнит.</p>
        ) : (
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Разбор ошибок</h2>
            <ul className="mt-3 space-y-3">
              {mistakes.map((item) => (
                <li key={item.id} className="text-sm">
                  <p className="font-medium text-slate-800">{item.prompt}</p>
                  <p className="mt-1 text-[13px] text-slate-500">
                    Ваш ответ:{" "}
                    <span className="text-rose-600">{answers[item.id]?.trim() || "—"}</span> ·
                    Правильно: <span className="font-medium text-emerald-700">{item.keys[0]}</span>
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mt-6 flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            onClick={onRestart}
            className="flex-1 cursor-pointer rounded-xl bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700"
          >
            Пройти заново
          </button>
          <Link
            to="/"
            className="flex-1 rounded-xl border border-slate-300 px-5 py-3 text-center text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
          >
            На главную
          </Link>
        </div>
      </div>
    </section>
  );
}
