declare function work(x: string): Promise<void>;
export async function edgeLetLoop(xs: string[]): Promise<void> {
  for (let i = 0; i < xs.length; i += 1) { void i; }
  for (let x of xs) { await work(x); }
}
