export function swallowError(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {}
  return null;
}
