/**
 * R69：Streamdown 渲染链接统一 `_blank` + `rel="noopener noreferrer"`。
 *
 * 壳内点击外部链接经新窗口处理器（on_new_window）转系统浏览器、主窗口不动；
 * `_blank` 也让浏览器直连形态保持新标签语义。rel 补齐 1705 基线缺口
 * （Streamdown 渲染点此前无 rel——noopener/noreferrer 卫生面）。
 *
 * 消费方：ai-elements/message.tsx（Response）、ai-elements/reasoning.tsx、
 * sidebar/SummarySection.tsx、chat/ProjectArtifactDrawer.tsx、
 * chat/BookSidebar.tsx——新增 Streamdown 渲染点应复用本覆写（新外链面
 * 不注册即在壳内静默失联）。backup-routes 同族教训：`components` 放在
 * `{...props}` 之后强制生效（调用方未传 components，覆写恒在场）。
 */
import type { Components } from "streamdown";

export const sdLinkComponents: Components = {
  a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
};
