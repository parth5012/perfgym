import { sumCents } from "./domain/calc.js";

export const formatReceipt = (items: readonly number[]): string =>
  `total=${sumCents(items)}`;
