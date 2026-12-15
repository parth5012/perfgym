declare function useEffect(cb: () => void): void;
export const ConditionalHook = (ready: boolean) => {
  if (ready) {
    useEffect(() => {});
  }
  return ready;
};
