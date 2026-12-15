export async function pollEndpoints(urls: string[]): Promise<void> {
  for (const url of urls) {
    const res = await fetch(url);
    void res;
  }
}
