// R96 批一（1740 号）：pagedjs 0.4.3 无官方类型——最小声明面。组件只消费
// Previewer.preview(content, stylesheets, renderTo) → { pages } 与实例上的
// chunker/polisher（destroy 释放该次渲染占用的 <style>/页模板）。
//
// 1745 号勘误：stylesheets 实参形态按 polisher.add 源码（src/polisher/
// polisher.js）——字符串一律当样式表 URL 去 fetch；CSS 文本须以单键对象
// { href: cssText } 传入。
declare module "pagedjs" {
  export class Previewer {
    constructor(options?: unknown);
    preview(
      content: string,
      stylesheets: ReadonlyArray<Record<string, string>>,
      renderTo: HTMLElement,
    ): Promise<{ pages: ReadonlyArray<unknown> }>;
    chunker?: { destroy(): void };
    polisher?: { destroy(): void };
  }
}
