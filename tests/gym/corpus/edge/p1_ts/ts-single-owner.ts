let localCounter = 0;
export const bumpLocal = (): number => ++localCounter;
export let leakedCounter: number = 1;
