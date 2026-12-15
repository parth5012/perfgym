export async function outerAndInner(urls: string[]): Promise<void> {
  let i = 0;
  while (i < urls.length) {
    void fetch(urls[i]);
    i += 1;
  }
}
