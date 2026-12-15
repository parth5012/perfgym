declare function work(x: string): Promise<void>;
export async function processEach(xs: string[]): Promise<void> {
  for (let x of xs) { await work(x); }
}
