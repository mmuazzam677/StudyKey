import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";

import unit from "~/data/unit-2.json";
import { isAnswerCorrect } from "~/lib/answers";
import { getProgress, saveProgress, type UnitProgress } from "~/lib/progress";

type Item = {
  id: string;
  prompt: string;
  keys: string[];
  note?: string;
};

type Exercise = {
  id: string;
  number: string;
  title: string;
  instruction: string;
  wordBank?: string[];
  items: Item[];
};

type Unit2 = {
  id: string;
  title: string;
  subtitle?: string;
  instructions?: string;
  exercises: Exercise[];
};

const data = unit as Unit2;
const GAP = "___";

export const Route = createFileRoute("/unit-2")({
  head: () => ({
    meta: [
      { title: "Unit 2 · Present Simple — StudyKey" },
      {
        name: "description",
        content:
          "Интерактивный юнит в формате книги: слово из банка слов, форма глагола в present simple, отрицания. Ответ вводится с клавиатуры, проверка по ключам.",
      },
    ],
  }),
  component: Unit2Page,
});

const DEMO_BOOK_KEY = "demo-unit-2";
const DEMO_BOOK_NAME = "Unit 2 · Present Simple (демо-юнит)";
const DEMO_HREF = "/unit-2";

function Unit2Page() {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [position, setPosition] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  const [resumed, setResumed] = useState(false);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const hadSaved = useRef(false);
  const latest = useRef({ answers, checked, position });
  latest.current = { answers, checked, position };

  const allItems = useMemo(() => data.exercises.flatMap((ex) => ex.items), []);
  const total = allItems.length;

  const checkedCount = allItems.filter((item) => checked[item.id]).length;
  const correctCount = allItems.filter(
    (item) => checked[item.id] && isAnswerCorrect(answers[item.id] ?? "", item.keys),
  ).length;
  const allChecked = checkedCount === total;

  const orderedIds = allItems.map((item) => item.id);

  function buildProgress(values: {
    answers: Record<string, string>;
    checked: Record<string, boolean>;
    position: number;
  }): UnitProgress {
    return {
      id: `${DEMO_BOOK_KEY}|2`,
      bookKey: DEMO_BOOK_KEY,
      bookName: DEMO_BOOK_NAME,
      unit: 2,
      label: "Unit 2 · Present Simple",
      href: DEMO_HREF,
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

  // Возврат на страницу: поднимаем сохранённый прогресс.
  useEffect(() => {
    let alive = true;
    void getProgress(`${DEMO_BOOK_KEY}|2`).then((saved) => {
      if (!alive) return;
      if (saved) {
        hadSaved.current = true;
        setAnswers(saved.answers ?? {});
        setChecked(saved.checked ?? {});
        setPosition(saved.position ?? 0);
        setResumed((saved.position ?? 0) > 0);
      }
      setHydrated(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!hydrated || !resumed) return;
    const item = allItems[position];
    if (!item) return;
    document.getElementById(`answer-${item.id}`)?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  // Прогресс сохраняется в браузере: ответы, верно/неверно и текущая позиция.
  useEffect(() => {
    if (!hydrated) return;
    const hasWork = Object.keys(answers).length > 0 || Object.keys(checked).length > 0;
    if (!hasWork && !hadSaved.current) return;
    hadSaved.current = true;
    const timer = window.setTimeout(() => {
      void saveProgress(buildProgress({ answers, checked, position }));
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answers, checked, position, hydrated]);

  useEffect(() => {
    function flush() {
      const values = latest.current;
      const hasWork =
        Object.keys(values.answers).length > 0 || Object.keys(values.checked).length > 0;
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

  useEffect(() => {
    if (allChecked && resultRef.current) {
      resultRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [allChecked]);

  function setAnswer(itemId: string, value: string) {
    setAnswers((prev) => ({ ...prev, [itemId]: value }));
    const index = orderedIds.indexOf(itemId);
    if (index >= 0) setPosition(index);
  }

  function checkExercise(exercise: Exercise) {
    setChecked((prev) => {
      const next = { ...prev };
      for (const item of exercise.items) next[item.id] = true;
      return next;
    });
    const last = exercise.items.at(-1);
    const index = last ? orderedIds.indexOf(last.id) : -1;
    if (index >= 0) setPosition(index);
  }

  function focusNext(itemId: string) {
    const index = orderedIds.indexOf(itemId);
    const nextId = orderedIds[index + 1];
    if (!nextId) return;
    const el = document.getElementById(`answer-${nextId}`) as HTMLInputElement | null;
    el?.focus();
  }

  function restart() {
    setAnswers({});
    setChecked({});
    setPosition(0);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50/90 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-4 px-5 py-3">
          <Link to="/" className="text-sm font-semibold text-indigo-600 hover:text-indigo-700">
            ← StudyKey
          </Link>
          <div className="flex items-center gap-3">
            <div className="h-1.5 w-24 overflow-hidden rounded-full bg-slate-200 sm:w-40">
              <div
                className="h-full rounded-full bg-indigo-500 transition-all duration-300"
                style={{ width: `${(checkedCount / total) * 100}%` }}
              />
            </div>
            <span className="tabular-nums text-xs font-medium text-slate-500">
              {checkedCount}/{total}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-8 sm:py-12">
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{data.title}</h1>
        {data.subtitle && <p className="mt-1 text-sm text-slate-500">{data.subtitle}</p>}
        {data.instructions && (
          <p className="mt-4 rounded-xl border border-indigo-100 bg-indigo-50/70 px-4 py-3 text-sm leading-relaxed text-indigo-900">
            {data.instructions}
          </p>
        )}

        {resumed && !allChecked && (
          <p className="mt-4 rounded-xl border border-indigo-200 bg-white px-4 py-3 text-[13px] leading-relaxed text-indigo-900 shadow-sm">
            Продолжаем с сохранённого места — пункт {position + 1} из {total}. Проверено{" "}
            {checkedCount}, верно {correctCount}.
          </p>
        )}

        <div className="mt-8 space-y-6">
          {data.exercises.map((exercise) => {
            const exerciseChecked = exercise.items.every((item) => checked[item.id]);
            const filled = exercise.items.every(
              (item) => (answers[item.id] ?? "").trim().length > 0,
            );

            return (
              <section
                key={exercise.id}
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
              >
                <div className="border-b border-slate-100 px-5 py-4 sm:px-6">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex size-7 items-center justify-center rounded-lg bg-indigo-600 text-xs font-bold text-white">
                      {exercise.number}
                    </span>
                    <h2 className="text-sm font-semibold text-slate-900">{exercise.title}</h2>
                  </div>
                  <p className="mt-2 text-[15px] font-medium text-slate-800">
                    {exercise.instruction}
                  </p>
                  {exercise.wordBank && (
                    <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <p className="text-[11px] font-semibold tracking-[0.12em] text-slate-500 uppercase">
                        Word box
                      </p>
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
                    </div>
                  )}
                </div>

                <ol className="divide-y divide-slate-100">
                  {exercise.items.map((item) => {
                    const value = answers[item.id] ?? "";
                    const isChecked = !!checked[item.id];
                    const isRight = isChecked && isAnswerCorrect(value, item.keys);

                    const [before, after] = splitPrompt(item.prompt);

                    return (
                      <li key={item.id} className="px-5 py-3.5 sm:px-6">
                        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-2 text-[15px] leading-relaxed text-slate-900">
                          <span className="mr-1 text-xs font-bold text-slate-400">
                            {item.id.split(".").slice(1).join(".")}
                          </span>
                          <span>{before}</span>
                          <input
                            id={`answer-${item.id}`}
                            type="text"
                            inputMode="text"
                            autoComplete="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            value={value}
                            disabled={isChecked}
                            onChange={(event) => setAnswer(item.id, event.target.value)}
                            onFocus={() => {
                              const index = orderedIds.indexOf(item.id);
                              if (index >= 0) setPosition(index);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                focusNext(item.id);
                              }
                            }}
                            placeholder="…"
                            aria-label={`Ответ ${item.id}`}
                            className={`w-36 rounded-lg border px-2.5 py-1 text-[15px] font-medium tabular-nums outline-none transition sm:w-48 ${
                              isChecked
                                ? isRight
                                  ? "border-emerald-400 bg-emerald-50 text-emerald-900"
                                  : "border-rose-400 bg-rose-50 text-rose-900 line-through decoration-rose-400"
                                : "border-slate-300 bg-white text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
                            }`}
                          />
                          <span>{after}</span>
                          {isChecked && (
                            <span
                              className={`ml-auto text-xs font-semibold ${
                                isRight ? "text-emerald-700" : "text-rose-600"
                              }`}
                            >
                              {isRight ? "верно" : "неверно"}
                            </span>
                          )}
                        </div>

                        {isChecked && !isRight && (
                          <div
                            role="status"
                            className="mt-2 rounded-xl bg-rose-50 px-3 py-2 text-[13px] leading-relaxed text-rose-800"
                          >
                            <p>
                              Правильный вариант:{" "}
                              <span className="font-semibold">{item.keys[0]}</span>
                              {value.trim() ? (
                                <>
                                  {" "}
                                  · у вас: <span className="italic">{value.trim()}</span>
                                </>
                              ) : null}
                            </p>
                            {item.note && <p className="mt-1 opacity-80">{item.note}</p>}
                          </div>
                        )}
                        {isChecked && isRight && item.note && (
                          <p className="mt-2 text-[13px] text-emerald-700/80">{item.note}</p>
                        )}
                      </li>
                    );
                  })}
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
                          ? "Проверка по ключам — можно нажать Enter в поле."
                          : `Заполните все ${exercise.items.length} пропусков.`}
                      </span>
                    </>
                  )}
                </div>
              </section>
            );
          })}
        </div>

        <div ref={resultRef} className="mt-8 scroll-mt-20">
          {allChecked ? (
            <ResultCard
              correct={correctCount}
              total={total}
              items={allItems}
              answers={answers}
              onRestart={restart}
            />
          ) : (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white/60 px-5 py-4 text-center text-sm text-slate-500">
              Проверено {checkedCount} из {total}. Счёт появится, когда проверите все три
              упражнения.
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

function splitPrompt(prompt: string): [string, string] {
  const index = prompt.indexOf(GAP);
  if (index === -1) return [prompt, ""];
  return [prompt.slice(0, index), prompt.slice(index + GAP.length)];
}

function ResultCard({
  correct,
  total,
  items,
  answers,
  onRestart,
}: {
  correct: number;
  total: number;
  items: Item[];
  answers: Record<string, string>;
  onRestart: () => void;
}) {
  const percent = Math.round((correct / total) * 100);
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
          <p className="text-sm text-slate-600">
            Все ответы верные. Можно переходить к следующему юниту.
          </p>
        ) : (
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Разбор ошибок</h2>
            <ul className="mt-3 space-y-3">
              {mistakes.map((item) => (
                <li key={item.id} className="text-sm">
                  <p className="font-medium text-slate-800">
                    {item.id}: {item.prompt}
                  </p>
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
