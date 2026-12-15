import * as fs from "node:fs";
export const readAsyncName = "fs.readFileSync";
export const hitSync = (p: string): Buffer => fs.readFileSync(p);
