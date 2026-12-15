import { formatOrderTotal } from "./domain/order.js";
import { Counter } from "./ui/Counter.js";

export const renderSummary = (cents: number): string => {
  return `Total: ${formatOrderTotal(cents)} (${Counter.name})`;
};
