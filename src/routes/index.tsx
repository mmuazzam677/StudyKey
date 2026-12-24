import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { getRecentProgress, progressPercent, type UnitProgress } from "~/lib/progress";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "StudyKey — учебник превращается в тренажёр" },
      {
        name: "description",
        content:
          "StudyKey превращает PDF-учебник с упражнениями и ключами в интерактивную страницу: ответы проверяются сразу, в конце — счёт и разбор ошибок.",
      },
    ],
  }),
  component: Home,
});

const steps = [
  {
    title: "Загрузите учебник",
    text: "PDF с упражнениями и ключами в конце книги.",
  },
  {
    title: "Получите интерактивный юнит",
    text: "Задания и варианты ответов собираются автоматически.",
  },
  {
    title: "Проверяйте сразу",
    text: "Каждый клик подсвечивается, в конце — счёт и разбор ошибок.",
  },
];

function Home() {
  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      <main className="mx-auto flex max-w-3xl flex-col px-5 py-14 sm:py-20">
        <span className="inline-flex w-fit items-center gap-2 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-semibold tracking-wide text-indigo-700">
          StudyKey · MVP
        </span>

        <h1 className="mt-6 text-4xl leading-tight font-bold tracking-tight sm:text-5xl">
          Учебник с упражнениями
          <br />
          <span className="bg-gradient-to-r from-indigo-600 to-violet-600 bg-clip-text text-transparent">
            становится тренажёром
          </span>
        </h1>

        <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-600">
          Загрузите PDF-учебник с упражнениями и ключами — StudyKey разберёт его на задания и
          соберёт интерактивную страницу. Варианты ответов кликабельны, каждый ответ проверяется
          сразу по ключам из конца книги, а в конце вы видите счёт и разбор ошибок.
        </p>

        <div className="mt-8 flex flex-col gap-3 sm:flex-row">
          <Link
            to="/unit"
            className="rounded-xl bg-indigo-600 px-6 py-3 text-center text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700"
          >
            Попробовать пример
          </Link>
          <Link
            to="/unit-2"
            className="rounded-xl border border-indigo-300 bg-white px-6 py-3 text-center text-sm font-semibold text-indigo-700 transition hover:bg-indigo-50"
          >
            Unit 2 · вписать слово
          </Link>
          <Link
            to="/upload"
            className="rounded-xl border border-slate-300 bg-white px-6 py-3 text-center text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
          >
            Загрузить свой PDF
          </Link>
          <a
            href="#how"
            className="rounded-xl border border-slate-300 px-6 py-3 text-center text-sm font-semibold text-slate-700 transition hover:bg-white"
          >
            Как это работает
          </a>
        </div>

        <p className="mt-3 text-xs text-slate-500">
          Демо-юнит — собственный образец по английской лексике, 8 заданий.
        </p>

        <ContinueCard />

        <section id="how" className="mt-16 scroll-mt-8">
          <h2 className="text-lg font-semibold text-slate-900">Как это работает</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {steps.map((step, i) => (
              <div
                key={step.title}
                className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
              >
                <span className="flex size-7 items-center justify-center rounded-full bg-indigo-50 text-xs font-bold text-indigo-600">
                  {i + 1}
                </span>
                <h3 className="mt-3 text-sm font-semibold text-slate-900">{step.title}</h3>
                <p className="mt-1 text-[13px] leading-relaxed text-slate-600">{step.text}</p>
              </div>
            ))}
          </div>
        </section>

        <footer className="mt-16 border-t border-slate-200 pt-5 text-xs text-slate-500">
          StudyKey · публичное демо собрано на собственных примерах
        </footer>
      </main>
    </div>
  );
}

/** «Продолжить» с процентом пройденного — по прогрессу из браузера. */
function ContinueCard() {
  const [progress, setProgress] = useState<UnitProgress | null>(null);

  useEffect(() => {
    let alive = true;
    void getRecentProgress().then((saved) => {
      if (alive) setProgress(saved);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!progress) return null;
  const percent = progressPercent(progress);

  return (
    <section className="mt-8 rounded-2xl border border-indigo-200 bg-white p-5 shadow-sm">
      <p className="text-[11px] font-semibold tracking-[0.12em] text-indigo-600 uppercase">
        Продолжить
      </p>
      <p className="mt-1 text-sm font-semibold text-slate-900">{progress.label}</p>
      <p className="mt-0.5 text-[13px] text-slate-500">
        {progress.bookName} · пройдено {percent}%
      </p>
      <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
        <div
          className="h-full rounded-full bg-indigo-500 transition-all duration-300"
          style={{ width: `${percent}%` }}
        />
      </div>
      <a
        href={progress.href}
        className="mt-4 inline-block rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-700"
      >
        Продолжить · {percent}%
      </a>
    </section>
  );
}
