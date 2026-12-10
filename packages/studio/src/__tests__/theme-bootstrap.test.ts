import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyDocumentTheme,
  bootTheme,
  getTimeBasedThemeForHour,
  readStoredThemeMode,
  resolveEffectiveTheme,
  THEME_STORAGE_KEY,
} from "../lib/theme-boot";
import {
  compileThemeBootScript,
  THEME_BOOT_MARKER,
  THEME_BOOT_SOURCE,
  themeBootInlinePlugin,
} from "../build/theme-boot-inline";
import * as useThemeModule from "../hooks/use-theme";
import {
  BACKDROP_CSS_VARIABLE,
  notifyShellBackdrop,
  sampleDocumentBackdrop,
  SHELL_BACKDROP_COMMAND,
} from "../lib/shell-backdrop";

/**
 * 1824 号：深浅底板闭环的守卫面。
 *
 * ①主题首屏引导——单一源 lib/theme-boot.ts 的判定向量 + 「React 侧与内联脚本
 *   确是同一份函数」+ 构建期内联管道（源码只留标记，禁止再手写内联镜像）；
 * ②studio 画布底色——index.css 的 color-scheme 规则与 html 根背景在位；
 * ③底色采样/上报（lib/shell-backdrop.ts）纯函数向量；
 * ④壳内静态页（picker / settings）——调色板浅深两半同键集、无残留硬编码色、
 *   上报块结构、深色半表可读性下限。
 *
 * 全文件不动态执行任何代码串：引导逻辑经 import 直接测，内联产物只做结构钉定。
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..", "..");
const read = (relative: string): string => readFileSync(join(repoRoot, relative), "utf-8");

/** `document.documentElement.classList` 的测试替身：只实现 toggle(token, force?)。 */
function fakeClassList() {
  const tokens = new Set<string>();
  return {
    tokens,
    toggle(token: string, force?: boolean): void {
      if (force === undefined) {
        if (tokens.has(token)) tokens.delete(token);
        else tokens.add(token);
      } else if (force) tokens.add(token);
      else tokens.delete(token);
    },
  };
}

type SystemAppearance = "dark" | "light" | "absent";

interface StorageFake {
  getItem(key: string): string | null;
}

const stored = (value: string): StorageFake => ({ getItem: () => value });
const deniedStorage = (): StorageFake => ({
  getItem: () => {
    throw new Error("SecurityError");
  },
});

/** 跑一次首屏引导，返回生效主题与文档根是否带 .dark。 */
function boot(input: {
  storage: StorageFake | null;
  system: SystemAppearance;
  hour: number;
}): { theme: "light" | "dark"; isDark: boolean } {
  const classList = fakeClassList();
  const theme = bootTheme({
    root: { classList },
    storage: input.storage,
    systemPrefersDark: input.system === "absent" ? null : () => input.system === "dark",
    // 本地时间构造：判据读的是本地小时数（getHours）。
    now: new Date(2026, 0, 15, input.hour, 30, 0),
  });
  return { theme, isDark: classList.tokens.has("dark") };
}

describe("① 首屏引导 bootTheme（单一源）", () => {
  const storages: ReadonlyArray<[string, StorageFake | null]> = [
    ["从未选择", null],
    ["显式浅色", stored("light")],
    ["显式深色", stored("dark")],
    ["跟随系统", stored("auto")],
    ["垃圾值", stored("blue")],
    ["存储被拒", deniedStorage()],
  ];
  const systems: ReadonlyArray<SystemAppearance> = ["dark", "light", "absent"];
  const hours: ReadonlyArray<number> = [5, 9, 23];

  it("全矩阵：.dark 类与生效主题恒一致，判定 == resolveEffectiveTheme", () => {
    let darkCount = 0;
    let lightCount = 0;
    for (const [storageLabel, storage] of storages) {
      for (const system of systems) {
        for (const hour of hours) {
          const result = boot({ storage, system, hour });
          expect(result.isDark, `[${storageLabel} × ${system} × ${hour}点] .dark 类`).toBe(
            result.theme === "dark",
          );
          expect(result.theme, `[${storageLabel} × ${system} × ${hour}点]`).toBe(
            resolveEffectiveTheme({
              mode: readStoredThemeMode(storage),
              systemPrefersDark:
                system === "absent" ? getTimeBasedThemeForHour(hour) === "dark" : system === "dark",
              hour,
            }),
          );
          if (result.isDark) darkCount += 1;
          else lightCount += 1;
        }
      }
    }
    // 矩阵非退化：两侧取值都有实例（防「恒浅」类假绿）。
    expect(darkCount).toBeGreaterThan(0);
    expect(lightCount).toBeGreaterThan(0);
  });

  it("硬编码锚点：期望不引用被测常量（防断言随实现同步放大）", () => {
    // 显式档压过系统外观与时段。
    expect(boot({ storage: stored("dark"), system: "light", hour: 9 }).isDark).toBe(true);
    expect(boot({ storage: stored("light"), system: "dark", hour: 23 }).isDark).toBe(false);
    // 跟随系统：看系统，不看时段。
    expect(boot({ storage: stored("auto"), system: "dark", hour: 9 }).isDark).toBe(true);
    expect(boot({ storage: stored("auto"), system: "light", hour: 23 }).isDark).toBe(false);
    // 无 matchMedia 环境：auto 档回落时段。
    expect(boot({ storage: stored("auto"), system: "absent", hour: 23 }).isDark).toBe(true);
    expect(boot({ storage: stored("auto"), system: "absent", hour: 9 }).isDark).toBe(false);
    // 从未选择：按时段（6/18 点翻转），系统外观不参与。
    expect(boot({ storage: null, system: "dark", hour: 23 }).isDark).toBe(true);
    expect(boot({ storage: null, system: "dark", hour: 9 }).isDark).toBe(false);
    expect(boot({ storage: null, system: "dark", hour: 6 }).isDark).toBe(false);
    expect(boot({ storage: null, system: "light", hour: 17 }).isDark).toBe(false);
    expect(boot({ storage: null, system: "light", hour: 18 }).isDark).toBe(true);
    // 存储被拒 / 垃圾值 == 从未选择，且不抛。
    expect(boot({ storage: deniedStorage(), system: "light", hour: 23 }).isDark).toBe(true);
    expect(boot({ storage: stored("blue"), system: "dark", hour: 9 }).isDark).toBe(false);
  });

  it("文档根已带 .dark 而本次判浅色时撤类（不是只加不撤）", () => {
    const root = { classList: fakeClassList() };
    root.classList.tokens.add("dark");
    bootTheme({ root, storage: stored("light"), systemPrefersDark: () => true, now: new Date(0) });
    expect(root.classList.tokens.has("dark")).toBe(false);
  });

  it("存储键 THEME_STORAGE_KEY 硬编码钉定（既有用户偏好不丢）", () => {
    expect(THEME_STORAGE_KEY).toBe("inkos:studio:theme");
  });
});

describe("① React 侧与内联脚本是同一份函数（无可漂移的镜像）", () => {
  const bootSource = read("packages/studio/src/lib/theme-boot.ts");

  it("hooks/use-theme 再导出的就是 theme-boot 的同一函数对象", () => {
    expect(useThemeModule.resolveEffectiveTheme).toBe(resolveEffectiveTheme);
    expect(useThemeModule.readStoredThemeMode).toBe(readStoredThemeMode);
    expect(useThemeModule.applyDocumentTheme).toBe(applyDocumentTheme);
    expect(useThemeModule.getTimeBasedThemeForHour).toBe(getTimeBasedThemeForHour);
  });

  it("theme-boot.ts 零 import / export-from（内联脚本不打包依赖）", () => {
    expect(bootSource).not.toMatch(/^\s*import\b/m);
    expect(bootSource).not.toMatch(/^\s*export\b[^\n]*\bfrom\b/m);
  });

  it("index.html 只留标记位，禁止手写内联镜像；标记先于一切资源", () => {
    const html = read("packages/studio/index.html");
    expect(html.split(THEME_BOOT_MARKER)).toHaveLength(2);
    expect(html.match(/<script>/g), "源码里不得有无属性内联 <script>").toBeNull();
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html.indexOf(THEME_BOOT_MARKER)).toBeLessThan(html.indexOf('<link rel="icon"'));
    // vite 配置挂了内联插件（dev 与 build 同一条链路）。
    expect(read("packages/studio/vite.config.ts")).toMatch(
      /plugins:\s*\[react\(\),\s*tailwindcss\(\),\s*themeBootInlinePlugin\(\)\]/,
    );
  });
});

describe("① 构建期内联管道 themeBootInlinePlugin", () => {
  const runPlugin = async (html: string): Promise<string> => {
    const plugin = themeBootInlinePlugin();
    const hook = plugin.transformIndexHtml;
    expect(typeof hook, "transformIndexHtml 须为函数形态").toBe("function");
    return (hook as (html: string) => Promise<string>).call(plugin, html);
  };

  it("标记位被编译后的引导脚本替换：唯一 data-inkos-theme-boot 内联 <script>，先于图标链接", async () => {
    const out = await runPlugin(read("packages/studio/index.html"));
    expect(out).not.toContain(THEME_BOOT_MARKER);
    // R76/1832 号：内联脚本带 data-inkos-theme-boot 属性——CSP 面用它把合法
    // 应用内联脚本与未知内联脚本区分（违例采集 hash / dist 审计白名单）。
    const scripts = out.match(/<script data-inkos-theme-boot>[\s\S]*?<\/script>/g);
    expect(scripts).toHaveLength(1);
    const script = scripts![0]!;
    expect(out.indexOf(script)).toBeLessThan(out.indexOf('<link rel="icon"'));
    // ESM 语法已转译为经典脚本。
    expect(script).not.toContain("export ");
    expect(script).not.toContain("import ");
    // 关键字面量随源码穿过 esbuild（证明内联的确是引导源的转译，不是空壳）。
    expect(script).toContain(THEME_STORAGE_KEY);
    expect(script).toContain('classList.toggle("dark"');
    expect(script).toContain("(prefers-color-scheme: dark)");
    for (const mode of ['"light"', '"dark"', '"auto"']) {
      expect(script).toContain(mode);
    }
    // 时段边界 6 / 18 在位。
    expect(script).toContain(">=6");
    expect(script).toContain("<18");
    // 与直接编译引导源逐字同值（同一条编译链）。
    const expected = await compileThemeBootScript(readFileSync(THEME_BOOT_SOURCE, "utf-8"));
    expect(script).toBe(`<script data-inkos-theme-boot>\n${expected}\n</script>`);
  });

  it("无标记的 HTML 原样返回（不误注入）", async () => {
    const html = "<!doctype html><html><head><title>x</title></head><body></body></html>";
    expect(await runPlugin(html)).toBe(html);
  });
});

/** 取 `marker` 之后首个 `{ … }` 块的正文（花括号计数，嵌套安全）。 */
function blockAfter(source: string, marker: string): string {
  const markerIndex = source.indexOf(marker);
  expect(markerIndex, `须有 ${marker}`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf("{", markerIndex);
  expect(open, `${marker} 须带块`).toBeGreaterThan(markerIndex);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(open + 1, index);
  }
  throw new Error(`${marker} 的块未闭合`);
}

/**
 * CSS 声明表：行首属性 `name: value;` → Map。锚定行首——块内注释里的
 * "Background: …" 之类说明文字不得被当成声明（否则会吞掉紧跟其后的真声明）。
 */
function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of block.matchAll(/^[ \t]*([a-z-]+):[ \t]*([^;]+);/gm)) {
    map.set(match[1]!, match[2]!.trim());
  }
  return map;
}

describe("② studio 画布底色与 color-scheme（index.css / print.css）", () => {
  const css = read("packages/studio/src/index.css");
  const printCss = read("packages/studio/src/print.css");

  it("浅色档 color-scheme: light、深色档 color-scheme: dark", () => {
    // 标记带 `{`：`.dark` 裸串会先命中 @custom-variant dark (&:is(.dark *))。
    expect(declarations(blockAfter(css, ":root {")).get("color-scheme")).toBe("light");
    expect(declarations(blockAfter(css, ".dark {")).get("color-scheme")).toBe("dark");
  });

  it("html 根携带不透明画布底色 + 径向渐变；body 不再自带背景", () => {
    const html = declarations(blockAfter(css, "html {"));
    expect(html.get("background-color")).toBe("var(--background)");
    expect(html.get("background-image")).toBe("var(--background-radial)");
    expect(html.get("background-attachment")).toBe("fixed");
    const body = blockAfter(css, "body {");
    expect(body, "画布底色须由 html 承担（body 背景不再向画布传播）").not.toMatch(/background/);
  });

  it("深浅底色不倒置：浅色档背景亮度 > 0.9、深色档 < 0.2", () => {
    const lightness = (block: string): number => {
      const value = declarations(block).get("--background");
      const match = value?.match(/^oklch\(([\d.]+)\s/);
      expect(match, `--background 须为 oklch(L …) 形态：${value}`).toBeTruthy();
      return Number(match![1]);
    };
    expect(lightness(blockAfter(css, ":root {"))).toBeGreaterThan(0.9);
    expect(lightness(blockAfter(css, ".dark {"))).toBeLessThan(0.2);
  });

  it("打印面把 color-scheme 压回 light（深色主题不进纸面）", () => {
    const paper = blockAfter(printCss, "html,");
    expect(paper).toContain("color-scheme: light !important;");
    expect(paper).toContain("background: #ffffff !important;");
  });
});

describe("applyDocumentTheme", () => {
  it(".dark 类按生效主题强制落/撤（幂等）", () => {
    const classList = fakeClassList();
    applyDocumentTheme({ classList }, "dark");
    expect(classList.tokens.has("dark")).toBe(true);
    applyDocumentTheme({ classList }, "dark");
    expect(classList.tokens.has("dark")).toBe(true);
    applyDocumentTheme({ classList }, "light");
    expect(classList.tokens.has("dark")).toBe(false);
  });
});

/** sampleDocumentBackdrop 的文档替身：只实现被消费的面。 */
function fakeDocument(input: {
  declared?: string;
  hasView?: boolean;
  context?: "ok" | "none";
  /** 引擎解析不了该颜色串（模拟非法 CSS 颜色被静默拒绝）。 */
  unparsableColor?: boolean;
  pixel?: [number, number, number, number];
  throwsOnCreate?: boolean;
}): { doc: Document; createCalls: string[] } {
  const state = { createCalls: [] as string[] };
  const documentElement = { name: "documentElement" };
  const doc = {
    documentElement,
    defaultView:
      input.hasView === false
        ? null
        : {
            getComputedStyle: (element: unknown) => {
              expect(element).toBe(documentElement);
              return {
                getPropertyValue: (name: string) => {
                  expect(name).toBe(BACKDROP_CSS_VARIABLE);
                  return input.declared ?? "";
                },
              };
            },
          },
    createElement: (tag: string) => {
      state.createCalls.push(tag);
      if (input.throwsOnCreate) throw new Error("createElement failed");
      let fillStyle = "#000000";
      const context =
        input.context === "none"
          ? null
          : {
              get fillStyle(): string {
                return fillStyle;
              },
              set fillStyle(value: string) {
                // 引擎语义：合法颜色串（此处以 `#` 形态为替身）被采纳，非法串
                // 静默保留旧值——哨兵赋值不受「声明值不可解析」影响。
                if (input.unparsableColor !== true || value.startsWith("#")) fillStyle = value;
              },
              fillRect: () => undefined,
              getImageData: () => ({ data: Uint8ClampedArray.from(input.pixel ?? [0, 0, 0, 255]) }),
            };
      return { width: 0, height: 0, getContext: () => context };
    },
  };
  return { doc: doc as unknown as Document, createCalls: state.createCalls };
}

describe("③ 底色采样 sampleDocumentBackdrop", () => {
  it("从文档根现行 --background 取 8 位 sRGB，返回小写 #rrggbb", () => {
    const { doc } = fakeDocument({ declared: "oklch(0.12 0.01 250)", pixel: [11, 14, 24, 255] });
    expect(sampleDocumentBackdrop(doc)).toBe("#0b0e18");
    // 个位分量补零。
    const padded = fakeDocument({ declared: "oklch(0.985 0.005 80)", pixel: [10, 11, 12, 255] });
    expect(sampleDocumentBackdrop(padded.doc)).toBe("#0a0b0c");
  });

  it("变量未定义 / 无视图 / 无 canvas / 颜色串解析失败 → null 且不抛", () => {
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "" }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "   " }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ hasView: false }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "oklch(0.1 0 0)", context: "none" }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "not-a-color", unparsableColor: true }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "oklch(0.1 0 0)", throwsOnCreate: true }).doc)).toBeNull();
  });

  it("变量为空时根本不建 canvas（CSS 未加载期零开销）", () => {
    const { doc, createCalls } = fakeDocument({ declared: "" });
    expect(sampleDocumentBackdrop(doc)).toBeNull();
    expect(createCalls).toEqual([]);
  });

  it("采样结果带透明度 → null（底板必须不透明）", () => {
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "transparent", pixel: [0, 0, 0, 0] }).doc)).toBeNull();
    expect(sampleDocumentBackdrop(fakeDocument({ declared: "oklch(0.5 0 0 / 0.5)", pixel: [99, 99, 99, 128] }).doc)).toBeNull();
  });
});

describe("③ 底色上报 notifyShellBackdrop", () => {
  it("非 Tauri 环境为空操作", async () => {
    await notifyShellBackdrop("#0b0e18", {});
    await notifyShellBackdrop("#0b0e18", null);
    await notifyShellBackdrop("#0b0e18", { __TAURI__: {} });
  });

  it("壳内经 __TAURI__.invoke 上报 { color }，命令名同 SHELL_BACKDROP_COMMAND", async () => {
    const calls: Array<[string, unknown]> = [];
    await notifyShellBackdrop("#0b0e18", {
      __TAURI__: {
        invoke: (command: string, args: unknown) => {
          calls.push([command, args]);
          return Promise.resolve(null);
        },
      },
    });
    expect(calls).toEqual([[SHELL_BACKDROP_COMMAND, { color: "#0b0e18" }]]);
  });

  it("上报失败静默消化（不产生未处理拒绝）", async () => {
    await expect(
      notifyShellBackdrop("#0b0e18", {
        __TAURI__: { invoke: () => Promise.reject(new Error("window gone")) },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("App.tsx 主题 effect 接线（源码钉）", () => {
  const source = read("packages/studio/src/App.tsx");

  it("主题变化 → 落 .dark + 采样底色 + 上报壳窗口，依赖数组恰为 [theme]", () => {
    expect(source).toMatch(
      /useEffect\(\(\) => \{\s*applyDocumentTheme\(document\.documentElement, theme\);\s*const backdrop = sampleDocumentBackdrop\(document\);\s*if \(backdrop\) void notifyShellBackdrop\(backdrop\);\s*\}, \[theme\]\);/,
    );
  });

  it("旧的直接 toggle 写法已退役（单一落点 applyDocumentTheme）", () => {
    expect(source).not.toContain('classList.toggle("dark", isDark)');
  });
});

// ── ④ 壳内静态页（picker / settings）──────────────────────────────
const SHELL_PAGES: ReadonlyArray<[label: string, path: string]> = [
  ["picker", "src-tauri/picker/index.html"],
  ["settings", "src-tauri/picker/settings.html"],
];

/** 浅色半表逐值保持原样的回归钉（改浅色值 = 改既有视觉，须显式决定）。 */
const LEGACY_LIGHT_PINS: Record<string, Record<string, string>> = {
  picker: {
    "--page-bg": "#fafafa",
    "--page-fg": "#1a1a1a",
    "--panel-bg": "#fff",
    "--panel-hover": "#f0f0f0",
    "--border": "#d0d0d0",
    "--border-soft": "#e0e0e0",
    "--text-muted": "#666",
    "--text-dim": "#595959",
    "--primary": "#1d4ed8",
    "--primary-hover": "#1e3a8a",
    "--on-primary": "#fff",
    "--link": "#1d4ed8",
    "--link-hover-bg": "#eff6ff",
    "--recents-hover-bg": "#f0f6ff",
    "--recents-hover-border": "#93c5fd",
    "--badge-bg": "#eef2ff",
    "--badge-fg": "#4338ca",
    "--badge-border": "#c7d2fe",
    "--fav-idle": "#d4d4d4",
    "--fav-hover-bg": "#e5e7eb",
    "--fav-on": "#d97706",
    "--danger": "#b91c1c",
    "--danger-bg": "#fef2f2",
    "--danger-border": "#fecaca",
  },
  settings: {
    "--page-bg": "#fafafa",
    "--page-fg": "#1a1a1a",
    "--panel-bg": "#fff",
    "--panel-hover": "#f0f0f0",
    "--border": "#d0d0d0",
    "--border-soft": "#e0e0e0",
    "--text-muted": "#666",
    "--text-dim": "#595959",
    "--text-metrics": "#4b5563",
    "--primary": "#1d4ed8",
    "--primary-hover": "#1e3a8a",
    "--on-primary": "#fff",
    "--danger": "#b91c1c",
    "--danger-bg": "#fef2f2",
    "--danger-border": "#fecaca",
    "--success": "#166534",
    "--success-bg": "#dcfce7",
    "--success-border": "#bbf7d0",
    "--off-bg": "#f3f4f6",
    "--off-fg": "#4b5563",
    "--off-border": "#e5e7eb",
    "--code-bg": "#f3f4f6",
  },
};

/** 深色半表可读性下限：文字色 / 承载面 的 WCAG 对比度 ≥ 4.5。 */
const DARK_CONTRAST_PAIRS: Record<string, Record<string, [foreground: string, background: string]>> = {
  picker: {
    "正文": ["--page-fg", "--page-bg"],
    "按钮文字": ["--page-fg", "--panel-bg"],
    "次要文字": ["--text-muted", "--page-bg"],
    "路径/弱化文字": ["--text-dim", "--page-bg"],
    "悬停行弱化文字": ["--text-dim", "--recents-hover-bg"],
    "主按钮文字": ["--on-primary", "--primary"],
    "链接": ["--link", "--page-bg"],
    "错误文字": ["--danger", "--page-bg"],
    "错误横幅标题": ["--danger", "--danger-bg"],
    "错误横幅正文": ["--text-muted", "--danger-bg"],
    "错误横幅细节": ["--text-dim", "--danger-bg"],
    "类型徽章": ["--badge-fg", "--badge-bg"],
  },
  settings: {
    "正文": ["--page-fg", "--page-bg"],
    "面板正文": ["--page-fg", "--panel-bg"],
    "次要文字": ["--text-muted", "--page-bg"],
    "元信息": ["--text-dim", "--panel-bg"],
    "指标": ["--text-metrics", "--page-bg"],
    "主按钮文字": ["--on-primary", "--primary"],
    "危险按钮悬停": ["--danger", "--danger-bg"],
    "启用徽章": ["--success", "--success-bg"],
    "停用徽章": ["--off-fg", "--off-bg"],
  },
};

/** sRGB 相对亮度（WCAG）；接受 3 位或 6 位十六进制。 */
function luminance(hex: string): number {
  const full = hex.length === 4 ? `#${[...hex.slice(1)].map((digit) => digit + digit).join("")}` : hex;
  const channel = (value: number): number => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((offset) => Number.parseInt(full.slice(offset, offset + 2), 16));
  return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
}

function contrast(foreground: string, background: string): number {
  const [hi, lo] = [luminance(foreground), luminance(background)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** 页面里的 syncBackdrop 自执行块（两页须同一形态）。 */
function syncBackdropBlock(html: string): string {
  const blocks = html.match(/\(function syncBackdrop\(\) \{[\s\S]*?\n[ \t]+\}\)\(\);/g);
  expect(blocks, "syncBackdrop 自执行块须恰有一个").toHaveLength(1);
  return blocks![0]!;
}

describe.each(SHELL_PAGES)("④ 壳内静态页 %s 的深浅适配", (label, path) => {
  const html = read(path);
  const light = declarations(blockAfter(html, ":root {"));
  const darkBlock = blockAfter(html, "@media (prefers-color-scheme: dark)");
  const dark = declarations(blockAfter(darkBlock, ":root {"));

  it("声明深浅双 scheme 且页面底色取 --page-bg", () => {
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(light.get("color-scheme")).toBe("light dark");
    const rootRule = blockAfter(html, "html, body");
    expect(rootRule).toContain("background: var(--page-bg)");
    expect(rootRule).toContain("color: var(--page-fg)");
  });

  it("深浅两半键集全等，且页面用到的每个变量两半都有定义", () => {
    const used = new Set([...html.matchAll(/var\(--([a-z-]+)\)/g)].map((match) => `--${match[1]}`));
    expect(used.size).toBeGreaterThan(10);
    const colorKeys = (map: Map<string, string>): Set<string> =>
      new Set([...map].filter(([, value]) => value.startsWith("#")).map(([key]) => key));
    expect(colorKeys(light)).toEqual(colorKeys(dark));
    for (const name of used) {
      expect(light.has(name), `${name} 须有浅色值`).toBe(true);
      expect(dark.has(name), `${name} 须有深色值`).toBe(true);
    }
  });

  it("无残留硬编码色：十六进制只出现在变量声明与 syncBackdrop 两常量里", () => {
    const stray = html
      .split("\n")
      .filter((line) => /#[0-9a-fA-F]{3,8}\b/.test(line))
      .filter((line) => !/^\s+--[a-z-]+: #[0-9a-f]{3,6};$/.test(line))
      .filter((line) => !/const (LIGHT|DARK)_BG = "#[0-9a-f]{6}";$/.test(line));
    expect(stray, "残留硬编码色所在行").toEqual([]);
  });

  it("syncBackdrop：启动即上报、随系统外观重报，两常量与 --page-bg 浅/深值逐字同值", () => {
    const block = syncBackdropBlock(html);
    expect(html.match(/const LIGHT_BG = "(#[0-9a-f]{6})";/)?.[1]).toBe(light.get("--page-bg"));
    expect(html.match(/const DARK_BG = "(#[0-9a-f]{6})";/)?.[1]).toBe(dark.get("--page-bg"));
    expect(block).toContain('matchMedia("(prefers-color-scheme: dark)")');
    expect(block).toContain(
      'invoke("cmd_set_shell_backdrop", { color: query && query.matches ? DARK_BG : LIGHT_BG })',
    );
    expect(block).toContain("report();");
    expect(block).toContain('addEventListener("change", report)');
    expect(block).toContain(".catch(() => {})");
    // 无 matchMedia 环境回落浅色（matches 判定以 query 存在为前提）。
    expect(block).toContain("query && query.matches");
  });

  it("浅色半表逐值保持原样（零回归钉）", () => {
    const pins = LEGACY_LIGHT_PINS[label]!;
    for (const [name, value] of Object.entries(pins)) {
      expect(light.get(name), `${path} 浅色 ${name}`).toBe(value);
    }
  });

  it("深色半表可读性：文字/承载面对比度 ≥ 4.5", () => {
    const pairs = DARK_CONTRAST_PAIRS[label]!;
    for (const [name, [foreground, background]] of Object.entries(pairs)) {
      const ratio = contrast(dark.get(foreground)!, dark.get(background)!);
      expect(ratio, `${path} 深色「${name}」(${foreground} on ${background})`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("④ 两壳页的 syncBackdrop 块逐字同形（同一份协议）", () => {
  it("picker 与 settings 的上报块字节级一致", () => {
    const [picker, settings] = SHELL_PAGES.map(([, path]) => syncBackdropBlock(read(path)));
    expect(picker).toBe(settings);
  });
});
