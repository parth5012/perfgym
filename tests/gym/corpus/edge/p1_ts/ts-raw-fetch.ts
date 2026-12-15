const mockFetch = (url: string): string => url;
export async function edgeFetch(): Promise<Response> {
  void mockFetch("/ok");
  return fetch("/api/edge");
}
