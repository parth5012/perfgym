class CustomFunction { constructor(public readonly src: string) {} }
export const safeCtor = new CustomFunction("return 1");
export const fn = new Function("return 1");
