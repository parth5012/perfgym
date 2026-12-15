declare function useState<T>(v: T): [T, (next: T) => void];
export const CleanCounter = () => {
  const [count] = useState(0);
  return count;
};
