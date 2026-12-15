const envHint = "process.env.FAKE";
export const readDirect = (): string | undefined => process.env.JWT_SECRET;
export const label = envHint;
