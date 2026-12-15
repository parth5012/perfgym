export const formatOrderTotal = (cents: number): string => {
  return `$${(cents / 100).toFixed(2)}`;
};

export const safeParseOrder = (raw: string): { id: string } | null => {
  try {
    return JSON.parse(raw) as { id: string };
  } catch (err) {
    console.warn("Invalid order JSON", err);
    return null;
  }
};
