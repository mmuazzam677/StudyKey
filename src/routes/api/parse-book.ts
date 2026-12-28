import { createFileRoute } from "@tanstack/react-router";

import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "~/lib/limits";
import type { BookDiagnostics, ParseResult, ScanResult } from "~/lib/parse-book";

function jsonError(
  message: string,
  status: number,
  diagnostics?: BookDiagnostics,
): Response {
  return Response.json({ error: message, diagnostics }, { status });
}

export const Route = createFileRoute("/api/parse-book")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          return jsonError("Не удалось прочитать отправленный файл.", 400);
        }

        const file = form.get("file");
        if (!(file instanceof File) || file.size === 0) {
          return jsonError("PDF не пришёл: выберите файл и попробуйте снова.", 400);
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          return jsonError(`Файл больше ${MAX_UPLOAD_LABEL} — такой PDF пока не разбираем.`, 413);
        }

        const mode = String(form.get("mode") ?? "parse");
        // Скрытый переключатель для теста: engine=model разбирает книгу только моделью.
        const engine =
          String(form.get("engine") ?? process.env.STUDYKEY_PARSE_ENGINE ?? "auto") === "model"
            ? "model"
            : "auto";
        const units = [
          ...new Set(
            String(form.get("units") ?? "")
              .split(",")
              .map((value) => Number.parseInt(value.trim(), 10))
              .filter((value) => Number.isInteger(value) && value > 0 && value <= 400),
          ),
        ].slice(0, 200);

        if (mode !== "scan" && units.length === 0) {
          return jsonError("Не выбрано ни одного юнита для разбора.", 400);
        }

        const { scanBook, parseBook, ParseError } = await import("~/lib/parse-book");

        try {
          const buffer = new Uint8Array(await file.arrayBuffer());
          if (mode === "scan") {
            const scanned: ScanResult = await scanBook(buffer, { engine });
            return Response.json(scanned);
          }
          const result: ParseResult = await parseBook(buffer, units, { engine });
          return Response.json(result);
        } catch (error) {
          if (error instanceof ParseError) {
            return jsonError(error.message, 422, error.diagnostics);
          }
          return jsonError(
            `Не удалось разобрать PDF: ${error instanceof Error ? error.message : "неизвестная ошибка"}.`,
            500,
          );
        }
      },
    },
  },
});
