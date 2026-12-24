import rawSample from "./unit-sample.json";

/**
 * The shape every unit has, whether it comes from this hand-written sample or
 * (later) from a parsed PDF. Keep the parser output in exactly this shape.
 */
export type Question = {
  id: string;
  /** Sentence with a ___ gap, or any short prompt. */
  prompt: string;
  options: string[];
  /** Index into `options` of the correct answer. */
  answer: number;
  explanation?: string;
};

export type Unit = {
  id: string;
  title: string;
  subtitle?: string;
  instructions?: string;
  questions: Question[];
};

export const sampleUnit = rawSample as Unit;
