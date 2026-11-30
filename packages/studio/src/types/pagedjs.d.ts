// R96 批一（1740 号）：pagedjs 0.4.3 无官方类型——最小声明面（组件只消费
// Previewer.preview(content, styles, renderTo) → { pages }）。
declare module "pagedjs" {
  export class Previewer {
    constructor(options?: unknown);
    preview(
      content: string,
      stylesheets: string[],
      renderTo: HTMLElement,
    ): Promise<{ pages: ReadonlyArray<unknown> }>;
  }
}
