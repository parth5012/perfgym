const items = [1, 2, 3];
export const evens = items.filter((n) => n % 2 === 0);
declare const col: { find: () => { filter: (fn: (x: unknown) => boolean) => unknown[] } };
export const bad = col.find().filter((x) => Boolean(x));
