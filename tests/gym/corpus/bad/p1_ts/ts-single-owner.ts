export let globalCounter = 0;
export function increment(): number {
  globalCounter += 1;
  return globalCounter;
}
