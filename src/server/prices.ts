import type { Price } from "./pick.js";

export interface Usage { input: number; cached: number; output: number }

/** For converting list prices only; the provider's bill is what counts. */
const YUAN_PER_DOLLAR = 7.2;
const dollars = (input: number, cached: number, output: number): Price =>
  ({ input: input * YUAN_PER_DOLLAR, cached: cached * YUAN_PER_DOLLAR, output: output * YUAN_PER_DOLLAR });
const yuan = (input: number, cached: number, output: number): Price => ({ input, cached, output });

/** List prices per million tokens from the providers' own pages, read on 2026-12-31; the dearer one where they vary by hour or length. */
const listed: Record<string, readonly [RegExp, Price][]> = {
  deepseek: [[/^deepseek-v4-pro$/, dollars(1.32, 0.044, 3.96)], [/^deepseek-flash$/, dollars(0.3, 0.006, 1.2)]],
  glm: [[/^glm-5\.[234]$/, yuan(8, 2, 28)], [/^glm-5\.3-flash$/, yuan(0.8, 0.23, 2.8)], [/^glm-4\.7$/, yuan(4, 0.8, 16)]],
  kimi: [[/^kimi-k3\.1-pro$/, dollars(2, 0.2, 10)], [/^kimi-k3$/, dollars(3, 0.3, 15)]],
  minimax: [[/^minimax-m4$/i, yuan(5, 0.3, 20)], [/^minimax-m3\.1-flash$/i, yuan(1, 0.1, 4)]],
  qwen: [[/^qwen4-max$/, yuan(10, 10, 30)], [/^qwen3\.[78]-max$/, yuan(12, 12, 36)], [/^qwen3\.8-flash$/, yuan(0.8, 0.8, 2.7)],
    [/^qwen3\.6-flash$/, yuan(4.8, 4.8, 28.8)]],
};

/** For models without a known price. Dearer than any listed above except the largest, so a limit is not passed unnoticed. */
export const unknownPrice: Price = yuan(20, 20, 100);

export const fromDollars = dollars;

export const listPrice = (source: string | undefined, model: string): Price | undefined =>
  (source ? listed[source] : undefined)?.find(([pattern]) => pattern.test(model))?.[1];

export const costOf = (price: Price, { input, cached, output }: Usage) =>
  (input * price.input + cached * price.cached + output * price.output) / 1_000_000;
