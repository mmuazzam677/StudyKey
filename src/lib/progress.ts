/**
 * Прогресс прохождения юнитов в браузере (IndexedDB).
 *
 * Две таблицы:
 *  - books    — разобранные книги (юниты, оглавление), чтобы вернуться к книге
 *               без повторной загрузки PDF;
 *  - progress — по каждому юниту: какие пункты отвечены, что верно/неверно,
 *               докуда дошли (индекс последнего пункта).
 *
 * Ключ книги считается по содержимому (число страниц + оглавление), а не по имени
 * файла: та же книга, загруженная снова, находит свой сохранённый прогресс.
 */
import type { ParsedUnit, UnitListing } from "./parse-book";

export type UnitProgress = {
  /** `${bookKey}|${unit}` */
  id: string;
  bookKey: string;
  bookName: string;
  unit: number;
  /** «Unit 2 · Present Simple» */
  label: string;
  /** Куда ведёт «продолжить». */
  href: string;
  answers: Record<string, string>;
  checked: Record<string, boolean>;
  /** Индекс пункта (в списке всех пунктов юнита), на котором остановились. */
  position: number;
  total: number;
  correct: number;
  updatedAt: number;
};

export type StoredBook = {
  key: string;
  name: string;
  pages: number;
  catalog: UnitListing[];
  units: ParsedUnit[];
  updatedAt: number;
};

const DB_NAME = "studykey";
const DB_VERSION = 1;
const BOOKS = "books";
const PROGRESS = "progress";

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(BOOKS)) {
            db.createObjectStore(BOOKS, { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains(PROGRESS)) {
            const store = db.createObjectStore(PROGRESS, { keyPath: "id" });
            store.createIndex("bookKey", "bookKey", { unique: false });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function read<T>(storeName: string, run: (store: IDBObjectStore) => IDBRequest): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const request = run(db.transaction(storeName, "readonly").objectStore(storeName));
          request.onsuccess = () => resolve((request.result as T) ?? null);
          request.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

function write(storeName: string, run: (store: IDBObjectStore) => void): Promise<boolean> {
  return openDb().then(
    (db) =>
      new Promise<boolean>((resolve) => {
        if (!db) return resolve(false);
        try {
          const tx = db.transaction(storeName, "readwrite");
          run(tx.objectStore(storeName));
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      }),
  );
}

function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(36);
}

/** Ключ книги по содержимому: страницы + оглавление. Имя файла не участвует. */
export function bookKey(pages: number, catalog: UnitListing[]): string {
  const signature = `${pages}|${catalog.map((entry) => `${entry.number}:${entry.title}`).join("|")}`;
  return `book-${pages}-${hash(signature)}`;
}

export function checkedCount(progress: UnitProgress): number {
  return Object.values(progress.checked).filter(Boolean).length;
}

/** Пройдено — пункты, на которые дан ответ или которые уже проверены. */
export function answeredCount(progress: UnitProgress): number {
  const ids = new Set<string>();
  for (const [id, value] of Object.entries(progress.answers)) {
    if (value.trim()) ids.add(id);
  }
  for (const [id, value] of Object.entries(progress.checked)) {
    if (value) ids.add(id);
  }
  return ids.size;
}

export function progressPercent(progress: UnitProgress | null | undefined): number {
  if (!progress || progress.total <= 0) return 0;
  return Math.round((answeredCount(progress) / progress.total) * 100);
}

export async function getBook(key: string): Promise<StoredBook | null> {
  return read<StoredBook>(BOOKS, (store) => store.get(key));
}

export async function getRecentBook(): Promise<StoredBook | null> {
  const books = (await read<StoredBook[]>(BOOKS, (store) => store.getAll())) ?? [];
  return books.filter((book) => book.units.length > 0).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/** Сохраняет разобранную книгу; юниты из прошлых разборов не теряются. */
export async function saveBook(book: StoredBook): Promise<void> {
  const previous = await getBook(book.key);
  const merged = new Map<number, ParsedUnit>();
  for (const unit of previous?.units ?? []) merged.set(unit.number, unit);
  for (const unit of book.units) merged.set(unit.number, unit);
  await write(BOOKS, (store) =>
    store.put({ ...book, units: [...merged.values()].sort((a, b) => a.number - b.number) }),
  );
}

export async function getBookProgress(bookKeyValue: string): Promise<Record<number, UnitProgress>> {
  const rows =
    (await read<UnitProgress[]>(PROGRESS, (store) =>
      store.index("bookKey").getAll(bookKeyValue),
    )) ?? [];
  const map: Record<number, UnitProgress> = {};
  for (const row of rows) map[row.unit] = row;
  return map;
}

export async function getProgress(id: string): Promise<UnitProgress | null> {
  return read<UnitProgress>(PROGRESS, (store) => store.get(id));
}

export async function getRecentProgress(): Promise<UnitProgress | null> {
  const rows = (await read<UnitProgress[]>(PROGRESS, (store) => store.getAll())) ?? [];
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

export async function saveProgress(progress: UnitProgress): Promise<void> {
  await write(PROGRESS, (store) => store.put(progress));
}

export async function clearProgress(bookKeyValue: string, unit: number): Promise<void> {
  await write(PROGRESS, (store) => store.delete(`${bookKeyValue}|${unit}`));
}
