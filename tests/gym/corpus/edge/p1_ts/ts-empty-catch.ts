export function optionalCatchBinding(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {}
  return null;
}
