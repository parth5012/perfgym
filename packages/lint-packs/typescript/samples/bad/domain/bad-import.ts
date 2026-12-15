import { repoSave } from "../infra/repo.js";

export const createEntity = (id: string): void => {
  repoSave(id);
};
