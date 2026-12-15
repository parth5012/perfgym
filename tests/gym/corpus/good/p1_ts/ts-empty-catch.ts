export function parseSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    return { error: String(err) };
  }
}
