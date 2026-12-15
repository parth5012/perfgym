import { readFileSync } from "node:fs";
import * as fs from "node:fs";
export const readConfig = (p: string): string => fs.readFileSync(p, "utf8");
void readFileSync;
