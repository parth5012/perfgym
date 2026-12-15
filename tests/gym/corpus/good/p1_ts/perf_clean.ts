export async function loadAllUsers(ids: string[], loader: (id: string) => Promise<string>): Promise<string[]> {
  return Promise.all(ids.map((id) => loader(id)));
}
export function safeAdd(a: number, b: number): number {
  return a + b;
}
