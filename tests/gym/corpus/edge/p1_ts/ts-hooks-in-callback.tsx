declare function useState<T>(v: T): [T, (next: T) => void];
export const TopOk = (items: number[]) => {
  const [first] = useState(0);
  return items.map((n) => {
    const [nested] = useState(n);
    return nested + first;
  });
};
