declare function useState<T>(initial: T): [T, (next: T) => void];
declare function useEffect(fn: () => void, deps: unknown[]): void;

export const Counter = () => {
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount(count + 1);
  }, [count]);
  return count;
};
