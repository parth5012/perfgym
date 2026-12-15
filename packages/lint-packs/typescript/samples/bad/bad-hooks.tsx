declare function useState<T>(initial: T): [T, (next: T) => void];
declare function useEffect(fn: () => void): void;

export const BadHooks = (items: number[], enabled: boolean) => {
  if (enabled) {
    useEffect(() => {});
  }
  return items.map((item) => {
    const [val] = useState(item);
    return val;
  });
};
