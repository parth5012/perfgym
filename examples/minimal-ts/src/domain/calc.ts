export const sumCents = (items: readonly number[]): number =>
  items.reduce((acc, n) => acc + n, 0);
