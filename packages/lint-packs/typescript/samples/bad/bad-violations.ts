export let mutableCounter = 0;

export const readSecret = (): string | undefined => {
  return process.env.API_SECRET;
};

export const loadItems = async (): Promise<unknown> => {
  try {
    const res = await fetch("https://example.com/items");
    return await res.json();
  } catch (_err) {}
  return null;
};
