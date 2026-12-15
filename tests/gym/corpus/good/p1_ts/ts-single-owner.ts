export interface CounterStore {
  readonly value: number;
}
export const createCounterStore = (initial = 0): CounterStore => ({ value: initial });
