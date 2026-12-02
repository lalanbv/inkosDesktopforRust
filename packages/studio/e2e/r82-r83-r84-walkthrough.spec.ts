import { test, expect, type Page } from "@playwright/test";

// R82 / R83 / R84 真 Chromium 模拟真人端到端验收：
// - R84：书详页展开 AI 参与度面板验数 + 开启合规元数据导出纯文本触发主文件与伴随 JSON 下载；
// - R82：导入页上传真实 GBK 编码 .txt 文件→自动探测 GB18030 无乱码预览→手动切换编码重解码→二进制拒收并清空残留文本；
// - R83：章节工作台比较 v1 切句读粒度并拒绝块 0→切换比较 v2 验证决策已自动重置不串用→合并保存携带 baseHash。

const GBK_SAMPLE_BASE64 =
  "tdrSu9XCILfnxvDH4Ma8CgrB1rav1fa/qsur0dujrLSwzeLS0crHxLrJq7PBs8GjrLXGu/DOtMP3oaPL+9W+xvDJ7cC0o6zX37W9w8XHsKOsv7TXxdS2tKa1xMm907CjrNDE1tC69si7w/ew18HL0O224MrCx+mhow==";

async function stubCommonRoutes(page: Page) {
  await page.route("**/api/v1/project", (route) =>
    route.fulfill({ json: { language: "zh", languageExplicit: true } }),
  );
  await page.route("**/api/v1/books", (route) =>
    route.fulfill({ json: { books: [{ id: "b1", title: "山河志" }] } }),
  );
  await page.route("**/api/v1/interactive-films", (route) =>
    route.fulfill({ json: { films: [] } }),
  );
  await page.route("**/api/v1/daemon", (route) =>
    route.fulfill({ json: { running: false } }),
  );
  await page.route("**/api/v1/books/b1", (route) =>
    route.fulfill({
      json: {
        book: { id: "b1", title: "山河志", status: "active", genre: "fantasy", platform: "other" },
        chapters: [{ number: 1, title: "启程", status: "approved", wordCount: 1200 }],
        nextChapter: 2,
      },
    }),
  );
  await page.route("**/api/v1/books/b1/versions/stats*", (route) =>
    route.fulfill({
      json: {
        bookId: "b1",
        params: { keepRecent: 10, keepPerDay: 1, maxAgeDays: 90 },
        summary: { totalVersions: 2, totalBytes: 512, keepCount: 2, pruneCount: 0, reclaimableBytes: 0 },
        chapters: [],
      },
    }),
  );
  await page.route("**/api/v1/books/b1/truth*", (route) =>
    route.fulfill({ json: { files: [] } }),
  );
  await page.route("**/api/v1/books/b1/roster-candidates", (route) =>
    route.fulfill({ json: { candidates: [] } }),
  );
  await page.route("**/api/v1/books/b1/quality-debts", (route) =>
    route.fulfill({ json: { debts: [] } }),
  );
  await page.route("**/api/v1/books/b1/promises", (route) =>
    route.fulfill({
      json: {
        timeline: [],
        pacingDebts: [],
        weakRuns: { runs: [], longestRun: 0 },
        currentChapter: 1,
      },
    }),
  );
  await page.route("**/api/v1/books/b1/style-binding", (route) =>
    route.fulfill({ json: { binding: null } }),
  );
}

test("R84 真 Chromium：AI 参与度报告展开展示 + 开启合规元数据纯文本导出双下载", async ({ page }) => {
  await stubCommonRoutes(page);
  await page.route("**/api/v1/books/b1/ai-provenance", (route) =>
    route.fulfill({
      json: {
        bookTitle: "山河志",
        methodology: "version-source-attribution-v1",
        disclaimer: "Estimated from chapter version source metadata; informational only and not legal advice.",
        disclosureLabel: "ai_assisted",
        summary: {
          totalChapters: 2,
          attributedChapters: 2,
          humanOnlyChapters: 1,
          aiAssistedChapters: 1,
          aiGeneratedChapters: 0,
          unknownChapters: 0,
          aiVersionEvents: 2,
          manualVersionEvents: 2,
          neutralVersionEvents: 0,
          estimatedAiRatio: 0.5,
          estimatedAiWordRatio: 0.25,
        },
        chapters: [
          { number: 1, title: "山门", wordCount: 3000, aiEvents: 0, manualEvents: 1, neutralEvents: 0, classification: "human_only", aiRatio: 0 },
          { number: 2, title: "渡口", wordCount: 1000, aiEvents: 2, manualEvents: 1, neutralEvents: 0, classification: "ai_assisted", aiRatio: 0.6667 },
        ],
      },
    }),
  );

  let exportRequestUrl = "";
  const companionJson = JSON.stringify(
    {
      label: "ai_assisted",
      contentProducer: "InkOS Desktop",
      produceId: "b1",
      estimatedAiRatio: 0.5,
      estimatedAiWordRatio: 0.25,
      chapterCount: 2,
      methodology: "version-source-attribution-v1",
    },
    null,
    2,
  );
  await page.route("**/api/v1/books/b1/export*", (route) => {
    exportRequestUrl = route.request().url();
    return route.fulfill({
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": 'attachment; filename="b1.txt"',
        "X-Inkos-Ai-Disclosure": Buffer.from(companionJson, "utf-8").toString("base64"),
        "Access-Control-Expose-Headers": "Content-Disposition, X-Inkos-Ai-Disclosure",
      },
      body: "山河志\n\n第一章 正文。",
    });
  });

  await page.goto("/#/book/b1/settings");
  // 1) AI 参与度报告面板：默认折叠，点击展开后渲染总账与分章明细
  const toggle = page.getByTestId("ai-provenance-toggle");
  await expect(toggle).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("provenance-word-ratio")).toHaveCount(0);
  await toggle.click();
  await expect(page.getByTestId("provenance-word-ratio")).toHaveText("25.0%");
  await expect(page.getByTestId("provenance-chapter-1")).toContainText("山门");
  await expect(page.getByTestId("provenance-chapter-2")).toContainText("66.7%");

  // 2) 导出合规开关：切纯文本、勾选开关并触发下载（捕获主文件与伴随 JSON 两个下载事件）
  await page.getByRole("radio", { name: /纯文本|Plain text/ }).click();
  await page.getByTestId("export-include-ai-disclosure").check();

  const downloadNames: string[] = [];
  page.on("download", (download) => {
    downloadNames.push(download.suggestedFilename());
  });
  await page.getByTestId("export-run").click();

  await expect.poll(() => downloadNames.length, { timeout: 10_000 }).toBe(2);
  expect(exportRequestUrl).toContain("format=txt");
  expect(exportRequestUrl).toContain("includeAiDisclosure=true");
  expect(downloadNames.sort()).toEqual(["b1.txt", "b1.txt.ai-disclosure.json"]);
});

test("R82 真 Chromium：GBK 文件自动探测无乱码预览、手动切编码重解码、二进制拒收清空旧正文", async ({ page }) => {
  await stubCommonRoutes(page);
  await page.goto("/#/import");

  const fileInput = page.getByTestId("import-chapters-file");
  await expect(fileInput).toBeAttached({ timeout: 15_000 });

  const gbkBytes = Buffer.from(GBK_SAMPLE_BASE64, "base64");
  await fileInput.setInputFiles({
    name: "legacy_gbk.txt",
    mimeType: "text/plain",
    buffer: gbkBytes,
  });

  await expect(page.getByTestId("import-encoding-summary")).toContainText("GB18030");
  await expect(page.getByTestId("import-encoding-preview")).toContainText("第一章 风起青萍");
  await expect(page.getByTestId("import-encoding-preview")).toContainText("林动睁开双眼");

  // 手动切换 UTF-8 应实时重解码（出现替换符），再切回 GB18030 恢复正常中文
  await page.getByTestId("import-encoding-select").selectOption("utf-8");
  await expect(page.getByTestId("import-encoding-preview")).not.toContainText("第一章 风起青萍");
  await page.getByTestId("import-encoding-select").selectOption("gb18030");
  await expect(page.getByTestId("import-encoding-preview")).toContainText("第一章 风起青萍");

  // 选择二进制文件后：报错且清空前次残留文本框内容
  await fileInput.setInputFiles({
    name: "binary.txt",
    mimeType: "text/plain",
    buffer: Buffer.from([0x00, 0xff, 0x01, 0x02]),
  });
  await expect(page.locator("text=/二进制字节|appears to be binary/")).toBeVisible();
  const textarea = page.locator("textarea").first();
  await expect(textarea).toHaveValue("");
});

test("R83 真 Chromium：句读粒度逐块拒绝 + 切换对比版本自动重置决策 + 合并保存带 baseHash", async ({ page }) => {
  await stubCommonRoutes(page);
  const currentChapter = "她放下伞。雨停了。“你怎么才回来。”";
  const v1Content = "她收起伞。雨停了。“你回来了。”";
  const v2Content = "她放下伞。雪停了。“你怎么才回来。”";

  let putBody: { content?: string; baseHash?: string } | null = null;
  await page.route("**/api/v1/books/b1/chapters/1", (route) => {
    if (route.request().method() === "PUT") {
      putBody = route.request().postDataJSON() as { content?: string; baseHash?: string };
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: { chapterNumber: 1, filename: "0001_启程.md", content: currentChapter },
    });
  });
  await page.route("**/api/v1/books/b1/chapters/1/workspace", (route) =>
    route.fulfill({
      json: {
        chapterNumber: 1,
        brief: "提示词",
        plan: null,
        canDelete: false,
        versions: [
          { id: "v1", source: "agent", createdAt: "2026-12-01T00:00:00Z", characterCount: v1Content.length },
          { id: "v2", source: "revision", createdAt: "2026-12-01T01:00:00Z", characterCount: v2Content.length },
        ],
      },
    }),
  );
  await page.route("**/api/v1/books/b1/chapters/1/versions/v1", (route) =>
    route.fulfill({ json: { content: v1Content } }),
  );
  await page.route("**/api/v1/books/b1/chapters/1/versions/v2", (route) =>
    route.fulfill({ json: { content: v2Content } }),
  );

  await page.goto("/#/book/b1");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+p" : "Control+p");
  const input = page.locator('[data-slot="command-input"]');
  await expect(input).toBeVisible({ timeout: 10_000 });
  await page.keyboard.type("启程");
  await expect(page.getByRole("option", { name: /启程/ })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Enter");
  await expect(page.locator("article p").first()).toBeVisible({ timeout: 15_000 });

  // 点击第一个版本的「比较」（v1），切句读粒度并拒绝块 0
  const compareButtons = page.getByRole("button", { name: /比较|Compare/ });
  await expect(compareButtons.first()).toBeVisible({ timeout: 10_000 });
  await compareButtons.nth(0).click();
  await expect(page.getByTestId("selective-diff-review")).toBeVisible();
  await page.getByTestId("selective-diff-mode").selectOption("sentence");
  await expect(page.getByTestId("selective-diff-block-0")).toBeVisible();
  await expect(page.getByTestId("selective-diff-block-1")).toBeVisible();
  await page.getByTestId("selective-diff-reject-0").click();

  // 切换到第二个版本（v2）比较：v1 对块 0 的拒绝决策必须已重置，直接合并保存应提交当前新文（雨停了）而非 v2 旧文（雪停了）
  await compareButtons.nth(1).click();
  await expect(page.getByTestId("selective-diff-block-0")).toContainText("雪停了");
  await page.getByTestId("selective-diff-apply").click();

  await expect.poll(() => putBody, { timeout: 10_000 }).not.toBeNull();
  expect(putBody!.content).toBe(currentChapter);
  expect(typeof putBody!.baseHash).toBe("string");
  expect(putBody!.baseHash!.length).toBeGreaterThan(0);
});
