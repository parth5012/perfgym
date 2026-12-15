export const pingHealth = async (base: string): Promise<Response> => {
  return fetch(`${base}/health`);
};
