declare function work(x: string): Promise<void>;
export async function edgeConstLoop(xs: string[]): Promise<void> {
  await Promise.all(xs.map((x) => work(x)));
  for (const x of xs) { await work(x); }
}
