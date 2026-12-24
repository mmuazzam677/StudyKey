import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { sampleUnit, type Question } from "~/data/unit";

export const Route = createFileRoute("/unit")({
  head: () => ({
    meta: [
      { title: "Unit 1 — Everyday English · StudyKey" },
      {
        name: "description",
        content: "Interactive English vocabulary exercise with instant answer checking.",
      },
    ],
  }),
  component: UnitPage,
});

const LETTERS = ["A", "B", "C", "D", "E", "F"];

function UnitPage() {
  const unit = sampleUnit;
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const resultRef = useRef<HTMLDivElement | null>(null);

  const answeredCount = Object.keys(answers).length;
  const correctCount = unit.questions.filter((q) => answers[q.id] === q.answer).length;
  const isComplete = answeredCount === unit.questions.length;
  const total = unit.questions.length;

  useEffect(() => {
    if (isComplete && resultRef.current) {
      resultRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [isComplete]);

  function choose(question: Question, optionIndex: number) {
    setAnswers((prev) => {
      if (prev[question.id] !== undefined) return prev; // first click is the answer
      return { ...prev, [question.id]: optionIndex };
    });
  }

  function restart() {
    setAnswers({});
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
                style={{ width: `${(answeredCount / total) * 100}%` }}
              />
            </div>
            <span className="tabular-nums text-xs font-medium text-slate-500">
              {answeredCount}/{total}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-8 sm:py-12">
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{unit.title}</h1>
        {unit.subtitle && <p className="mt-1 text-sm text-slate-500">{unit.subtitle}</p>}
        {unit.instructions && (
          <p className="mt-4 rounded-xl border border-indigo-100 bg-indigo-50/70 px-4 py-3 text-sm text-indigo-900">
            {unit.instructions}
          </p>
        )}

        <ol className="mt-8 space-y-4">
          {unit.questions.map((question, qi) => {
            const chosen = answers[question.id];
            const answered = chosen !== undefined;
            const isRight = answered && chosen === question.answer;

            return (
              <li
                key={question.id}
                className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6"
              >
                <div className="flex gap-3">
                  <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-bold text-slate-600">
                    {qi + 1}
                  </span>
                  <p className="text-[15px] leading-relaxed font-medium text-slate-900 sm:text-base">
                    {question.prompt}
                  </p>
                </div>

                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {question.options.map((option, oi) => {
                    const isCorrect = oi === question.answer;
                    const isChosen = oi === chosen;

                    let tone =
                      "border-slate-200 bg-white hover:border-indigo-300 hover:bg-indigo-50/40";
                    if (answered && isCorrect) {
                      tone = "border-emerald-400 bg-emerald-50";
                    } else if (answered && isChosen) {
                      tone = "border-rose-400 bg-rose-50";
                    } else if (answered) {
                      tone = "border-slate-200 bg-white opacity-50";
                    }

                    let badge = "bg-slate-100 text-slate-500";
                    if (answered && isCorrect) badge = "bg-emerald-500 text-white";
                    else if (answered && isChosen) badge = "bg-rose-500 text-white";

                    return (
                      <button
                        key={option}
                        type="button"
                        disabled={answered}
                        onClick={() => choose(question, oi)}
                        aria-pressed={isChosen}
                        className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left text-sm transition ${tone} ${
                          answered ? "cursor-default" : "cursor-pointer"
                        }`}
                      >
                        <span
                          className={`flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-bold ${badge}`}
                        >
                          {LETTERS[oi]}
                        </span>
                        <span className="text-slate-800">{option}</span>
                        {answered && isCorrect && (
                          <span className="ml-auto text-xs font-semibold text-emerald-700">
                            верно
                          </span>
                        )}
                        {answered && isChosen && !isCorrect && (
                          <span className="ml-auto text-xs font-semibold text-rose-600">
                            ваш выбор
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {answered && (
                  <div
                    role="status"
                    className={`mt-3 rounded-xl px-3 py-2.5 text-sm ${
                      isRight
                        ? "bg-emerald-50 text-emerald-800"
                        : "bg-rose-50 text-rose-800"
                    }`}
                  >
                    <p className="font-semibold">
                      {isRight
                        ? "Верно!"
                        : `Неверно. Правильный ответ: ${question.options[question.answer]}`}
                    </p>
                    {question.explanation && (
                      <p className="mt-1 text-[13px] leading-relaxed opacity-90">
                        {question.explanation}
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>

        <div ref={resultRef} className="mt-8 scroll-mt-20">
          {isComplete ? (
            <ResultCard
              correct={correctCount}
              total={total}
              questions={unit.questions}
              answers={answers}
              onRestart={restart}
            />
          ) : (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white/60 px-5 py-4 text-center text-sm text-slate-500">
              Отвечено {answeredCount} из {total}. Счёт появится, когда ответите на все задания.
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

function ResultCard({
  correct,
  total,
  questions,
  answers,
  onRestart,
}: {
  correct: number;
  total: number;
  questions: Question[];
  answers: Record<string, number>;
  onRestart: () => void;
}) {
  const percent = Math.round((correct / total) * 100);
  const mistakes = questions
    .map((q, i) => ({ q, i }))
    .filter(({ q }) => answers[q.id] !== q.answer);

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
        <p className="text-xs font-semibold tracking-[0.16em] uppercase opacity-80">
          Результат
        </p>
        <p className="text-4xl font-bold tabular-nums">
          {correct} <span className="text-2xl font-semibold opacity-70">из {total}</span>
        </p>
        <p className="text-sm opacity-90">
          {percent}% · {verdict}
        </p>
      </div>

      <div className="px-5 py-5 sm:px-6">
        {mistakes.length === 0 ? (
          <p className="text-sm text-slate-600">Все ответы верные. Можно перейти к следующему юниту.</p>
        ) : (
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Разбор ошибок</h2>
            <ul className="mt-3 space-y-3">
              {mistakes.map(({ q, i }) => (
                <li key={q.id} className="text-sm">
                  <p className="font-medium text-slate-800">
                    {i + 1}. {q.prompt}
                  </p>
                  <p className="mt-1 text-[13px] text-slate-500">
                    Ваш ответ:{" "}
                    <span className="text-rose-600">{q.options[answers[q.id]] ?? "—"}</span>{" "}
                    · Правильно:{" "}
                    <span className="font-medium text-emerald-700">{q.options[q.answer]}</span>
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
