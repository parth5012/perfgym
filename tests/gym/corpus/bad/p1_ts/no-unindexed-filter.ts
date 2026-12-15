declare const usersCol: { find: () => { filter: (fn: (u: { active: boolean }) => boolean) => unknown[] } };
export const activeUsers = (): unknown[] => usersCol.find().filter((u) => u.active);
