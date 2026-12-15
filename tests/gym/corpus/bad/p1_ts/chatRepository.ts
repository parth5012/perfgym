declare const db: { findUser: (id: string) => Promise<unknown> };
export async function hydrateChatMembers(memberIds: string[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const id of memberIds) { await db.findUser(id); }
  return out;
}
