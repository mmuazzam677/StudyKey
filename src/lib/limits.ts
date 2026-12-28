/**
 * Предельный размер PDF, который принимает загрузка. Держим с запасом ниже
 * лимита запроса сервера (~128 МБ): иначе запрос обрывается до нашего кода
 * и пользователь не видит понятного сообщения.
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_UPLOAD_LABEL = "100 МБ";

/** Размер файла для сообщений об ошибке: «35,0 МБ». */
export function formatFileSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  const rounded = mb >= 10 ? mb.toFixed(1) : mb.toFixed(2);
  return `${rounded.replace(".", ",")} МБ`;
}
