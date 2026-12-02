// @vitest-environment jsdom
//! 911 号：ImportManager 写面交互——章节导入主路径（POST body+success/error
//! 三态呈现）与番外 init 全链（postApi→waitForStudioBookReady 全局 fetch
//! stub→invalidate+nav.toBook 导航）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ImportManager } from "./ImportManager";

const { fetchJsonMock, postApiMock, invalidateMock, toBookMock } = vi.hoisted(() => ({
  fetchJsonMock: vi.fn(),
  postApiMock: vi.fn(),
  invalidateMock: vi.fn(),
  toBookMock: vi.fn(),
}));

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string, init?: RequestInit) => fetchJsonMock(path, init),
  postApi: (path: string, body?: unknown) => postApiMock(path, body),
  invalidateApiPaths: (paths: ReadonlyArray<string>) => invalidateMock(paths),
  useApi: (url: string) => {
    if (url === "/books") {
      return {
        data: { books: [{ id: "b1", title: "镜花水月" }] },
        loading: false,
        error: null,
        refetch: vi.fn(),
      };
    }
    return { data: undefined, loading: false, error: null, refetch: vi.fn() };
  },
}));

vi.mock("../hooks/use-colors", () => ({ useColors: () => ({ link: "", btnPrimary: "", btnSecondary: "", btnDanger: "", cardStatic: "" }) }));
vi.mock("../hooks/use-i18n", () => ({ useI18n: () => ({ lang: "zh" }) }));

const t = (key: string) => key;

beforeEach(() => {
  fetchJsonMock.mockReset();
  postApiMock.mockReset();
  invalidateMock.mockReset();
  toBookMock.mockReset();
  // waitForStudioBookReady 默认 fetchImpl 的就绪轮询（返回即就绪形态）。
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ book: { id: "nb1" }, chapters: [], nextChapter: 1 }),
  }) as unknown as Response));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ImportManager 写面交互（911 号）", () => {
  it("章节导入：POST body {text,splitRegex} + success 回执（Imported N chapters）", async () => {
    fetchJsonMock.mockResolvedValue({ importedCount: 3 });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} />);
    fireEvent.change(screen.getByLabelText(/import\.selectTarget/), { target: { value: "b1" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.pasteChapters/), { target: { value: "第一章 开端\n第二章 转折" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.chapters/ }).at(-1)!);
    await waitFor(() => expect(screen.getByText(/Imported 3 chapters/)).toBeTruthy());
    const post = fetchJsonMock.mock.calls.find(([path]) => String(path).includes("/import/chapters"));
    expect(post).toBeTruthy();
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({
      text: "第一章 开端\n第二章 转折",
      splitRegex: undefined,
    });
  });

  it("章节导入失败 → error 三态呈现（destructive 形态+消息透传）", async () => {
    fetchJsonMock.mockRejectedValue(new Error("chapter split failed"));
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} />);
    fireEvent.change(screen.getByLabelText(/import\.selectTarget/), { target: { value: "b1" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.pasteChapters/), { target: { value: "正文" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.chapters/ }).at(-1)!);
    await waitFor(() => expect(screen.getByText(/chapter split failed/)).toBeTruthy());
    const banner = screen.getByText(/chapter split failed/);
    expect(banner.className).toContain("text-destructive");
  });

  it("番外 init 全链：postApi body → 就绪轮询 → invalidate + nav.toBook 导航", async () => {
    postApiMock.mockResolvedValue({ bookId: "nb1" });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} initialTab="spinoff" />);
    fireEvent.change(screen.getByPlaceholderText(/import\.spinoffTitle/), { target: { value: "番外：坊市旧事" } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "b1" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.spinoffDirection/), { target: { value: "配角视角" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.spinoff/ }).at(-1)!);
    await waitFor(() => expect(toBookMock).toHaveBeenCalledWith("nb1"));
    expect(postApiMock.mock.calls.some(([path, body]) => path === "/spinoff/init" && JSON.stringify(body).includes("坊市旧事"))).toBe(true);
    expect(invalidateMock).toHaveBeenCalled();
    // 成功回执（spinoffDone: nb1）。
    expect(screen.getByText(/import\.spinoffDone/).textContent).toContain("nb1");
  });

  it("同人 init 全链：POST /fanfic/init body 五字段 → fanficDone 导航", async () => {
    fetchJsonMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/fanfic/init" && init?.method === "POST") return Promise.resolve({ bookId: "nb2" });
      return Promise.reject(new Error(`unrouted: ${init?.method ?? "GET"} ${path}`));
    });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} initialTab="fanfic" />);
    fireEvent.change(screen.getByPlaceholderText(/import\.fanficTitle/), { target: { value: "同人：坊市之女" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.pasteMaterial/), { target: { value: "同人正文素材" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.fanfic/ }).at(-1)!);
    await waitFor(() => expect(toBookMock).toHaveBeenCalledWith("nb2"));
    const fanfic = fetchJsonMock.mock.calls.find(([path, init]) => path === "/fanfic/init");
    expect(fanfic).toBeTruthy();
    // body 五字段契约：title/sourceText/mode/genre/language（mode/genre 取默认首项）。
    expect(JSON.parse(String((fanfic![1] as RequestInit).body))).toEqual({
      title: "同人：坊市之女",
      sourceText: "同人正文素材",
      mode: "canon",
      genre: "other",
      language: "zh",
    });
    expect(screen.getByText(/import\.fanficDone/).textContent).toContain("nb2");
    expect(invalidateMock).toHaveBeenCalled();
  });

  it("仿写 init 全链：postApi /imitation/init body 四字段 → imitationDone 导航", async () => {
    postApiMock.mockResolvedValue({ bookId: "nb3" });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} initialTab="imitation" />);
    fireEvent.change(screen.getByPlaceholderText(/import\.imitationTitle/), { target: { value: "仿写：市井长卷" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.imitationIdea/), { target: { value: "保留双线结构" } });
    fireEvent.change(screen.getByPlaceholderText(/import\.imitationRef/), { target: { value: "参考文本全文" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.imitation/ }).at(-1)!);
    await waitFor(() => expect(toBookMock).toHaveBeenCalledWith("nb3"));
    const imitation = postApiMock.mock.calls.find(([path]) => path === "/imitation/init");
    expect(imitation![1]).toEqual({
      title: "仿写：市井长卷",
      referenceText: "参考文本全文",
      storyIdea: "保留双线结构",
      genre: "other",
      language: "zh",
    });
    expect(screen.getByText(/import\.imitationDone/).textContent).toContain("nb3");
  });

  it("母本导入（book 来源）：postApi /books/:id/import/canon body {fromBookId} + 成功回执", async () => {
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} initialTab="canon" />);
    // canon 段两个 combobox：第一个=canonFrom（来源书），第二个=canonTarget（衍生目标书）。
    const selects = screen.getAllByRole("combobox");
    fireEvent.change(selects[0]!, { target: { value: "b1" } });
    fireEvent.change(selects[1]!, { target: { value: "b1" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.canon/ }).at(-1)!);
    await waitFor(() => expect(postApiMock.mock.calls.some(([path, body]) => path === "/books/b1/import/canon" && JSON.stringify(body) === JSON.stringify({ fromBookId: "b1" }))).toBe(true));
    // tr 真双语：zh 环境回执为中文文案。
    expect(screen.getByText(/母本导入成功|Canon imported successfully/)).toBeTruthy();
  });

  it("R82 活体：选择 GBK 老稿 .txt 自动探测 GB18030 无乱码预览并提交导入", async () => {
    fetchJsonMock.mockResolvedValue({ importedCount: 1 });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} />);
    fireEvent.change(screen.getByLabelText(/import\.selectTarget/), { target: { value: "b1" } });

    const gbkBytes = new Uint8Array(
      Buffer.from(
        "tdrSu9XCILfnxvDH4Ma8CgrB1rav1fa/qsur0dujrLSwzeLS0crHxLrJq7PBs8GjrLXGu/DOtMP3oaPL+9W+xvDJ7cC0o6zX37W9w8XHsKOsv7TXxdS2tKa1xMm907CjrNDE1tC69si7w/ew18HL0O224MrCx+mhow==",
        "base64",
      ),
    );
    const file = new File([gbkBytes], "legacy_gbk.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("import-chapters-file"), { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("import-encoding-summary").textContent).toContain("GB18030");
    });
    expect(screen.getByTestId("import-encoding-preview").textContent).toContain("第一章 风起青萍");
    expect(screen.getByTestId("import-encoding-preview").textContent).toContain("林动睁开双眼");
    expect(screen.queryByTestId("import-encoding-low-warning")).toBeNull();

    // 手动切换到 Big5 再切回 GB18030：预览即时重解码更新
    fireEvent.change(screen.getByTestId("import-encoding-select"), { target: { value: "big5" } });
    expect(screen.getByTestId("import-encoding-preview").textContent).not.toContain("林动睁开双眼");
    fireEvent.change(screen.getByTestId("import-encoding-select"), { target: { value: "gb18030" } });
    expect(screen.getByTestId("import-encoding-preview").textContent).toContain("林动睁开双眼");

    // 确认导入：走既有 POST /books/b1/import/chapters，标题与正文无乱码
    fireEvent.click(screen.getAllByRole("button", { name: /import\.chapters/ }).at(-1)!);
    await waitFor(() => expect(screen.getByText(/Imported 1 chapters/)).toBeTruthy());
    const post = fetchJsonMock.mock.calls.find(([path]) => String(path).includes("/import/chapters"));
    const submitted = JSON.parse(String((post![1] as RequestInit).body)) as { text: string };
    expect(submitted.text).toContain("第一章 风起青萍");
    expect(submitted.text).toContain("林动睁开双眼");
  });

  it("R82：短样本低置信度警告提示 + 二进制文件拒收清空旧文本防误提交 + 导入后释放缓存", async () => {
    fetchJsonMock.mockResolvedValue({ importedCount: 1 });
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} />);
    const shortGbk = new Uint8Array(Buffer.from("tdrSu9XC", "base64"));
    const shortFile = new File([shortGbk], "short.txt", { type: "text/plain" });
    const fileInput = screen.getByTestId("import-chapters-file") as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [shortFile] } });
    await waitFor(() => {
      expect(screen.getByTestId("import-encoding-low-warning")).toBeTruthy();
    });
    const textarea = screen.getByPlaceholderText(/import\.pasteChapters/) as HTMLTextAreaElement;
    expect(textarea.value.length).toBeGreaterThan(0);

    // 选中二进制文件必须清空前次残留正文，避免误将旧文件文本提交导入
    const binFile = new File([new Uint8Array([0x00, 0xff, 0x01, 0x02])], "evil.txt", {
      type: "text/plain",
    });
    fireEvent.change(fileInput, { target: { files: [binFile] } });
    await waitFor(() => {
      expect(screen.getByText(/二进制字节|appears to be binary/)).toBeTruthy();
    });
    expect(textarea.value).toBe("");

    // 重新选择有效文件并导入成功后，释放原始字节缓冲（预览区收起）
    const okFile = new File(["第一章 重启\n\n正文。"], "ok.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [okFile] } });
    await waitFor(() => {
      expect(screen.getByTestId("import-encoding-preview")).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText(/import\.selectTarget/), { target: { value: "b1" } });
    fireEvent.click(screen.getAllByRole("button", { name: /import\.chapters/ }).at(-1)!);
    await waitFor(() => expect(screen.getByText(/Imported 1 chapters/)).toBeTruthy());
    expect(screen.queryByTestId("import-encoding-preview")).toBeNull();
  });

  it("R82：并发连续选文件（慢文件先选、快文件后选）慢文件晚到不覆盖快文件", async () => {
    render(<ImportManager nav={{ toDashboard: () => {}, toBook: toBookMock }} theme="dark" t={t} />);
    let resolveSlow!: (buf: ArrayBuffer) => void;
    const slowFile = new File(["慢文件"], "slow.txt", { type: "text/plain" });
    Object.defineProperty(slowFile, "arrayBuffer", {
      value: () => new Promise<ArrayBuffer>((resolve) => { resolveSlow = resolve; }),
    });
    const fastFile = new File(["快文件最新内容"], "fast.txt", { type: "text/plain" });
    const fileInput = screen.getByTestId("import-chapters-file") as HTMLInputElement;

    fireEvent.change(fileInput, { target: { files: [slowFile] } });
    fireEvent.change(fileInput, { target: { files: [fastFile] } });

    const textarea = screen.getByPlaceholderText(/import\.pasteChapters/) as HTMLTextAreaElement;
    await waitFor(() => expect(textarea.value).toBe("快文件最新内容"));

    // 慢文件随后到达：序号已过期，不得覆写快文件
    const slowBytes = new TextEncoder().encode("过期慢文件内容");
    resolveSlow(slowBytes.buffer.slice(slowBytes.byteOffset, slowBytes.byteOffset + slowBytes.byteLength));
    await new Promise((r) => setTimeout(r, 20));
    expect(textarea.value).toBe("快文件最新内容");
  });
});
