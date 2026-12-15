export const loadPort = (fallback = "3000"): string => {
  return process.env.PORT ?? fallback;
};
