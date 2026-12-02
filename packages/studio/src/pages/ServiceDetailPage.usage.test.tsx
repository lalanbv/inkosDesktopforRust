// @vitest-environment jsdom
//! R80/1755 号：ServiceDetailPage「用量与缓存」节（账本面板）交互测——
//! budget-status `?includeUnbudgeted=true` 投影按 serviceKey 匹配本服务，
//! 命中率/token 面展示、无账本行整节隐藏、引擎不可达零打扰。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ServiceDetailPage } from "./ServiceDetailPage";

const fetchJsonMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/use-api", () => ({
  fetchJson: (path: string) => fetchJsonMock(path),
  postApi: vi.fn(),
  useApi: vi.fn(),
}));

// service store 最小桩（页面 mount 会 fetchServices；modelsByService 面按需取键）。
vi.mock("../store/service", () => ({
  useServiceStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      services: [],
      servicesLoading: false,
      modelsByService: {} as Record<string, unknown>,
      fetchServices: vi.fn(),
      refreshServices: vi.fn(),
      fetchBankModels: vi.fn(),
      setLiveModels: vi.fn(),
      clearModels: vi.fn(),
    }),
}));

vi.mock("../components/ServiceQuickLinks", () => ({ ServiceQuickLinks: () => null }));
vi.mock("../components/ConfirmDialog", () => ({ ConfirmDialog: () => null }));

const baseNav = { toServices: () => {} };

const statusRow = (overrides: Record<string, unknown>) => ({
  serviceKey: "custom:Local",
  daily: 850,
  monthly: 850,
  ratio: 0.85,
  level: "ok",
  confirmRequired: false,
  promptTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheHitRatio: 0,
  ...overrides,
});

describe("ServiceDetailPage 用量与缓存节（R80/1755 号）", () => {
  beforeEach(() => {
    fetchJsonMock.mockReset();
    // 服务配置读面（页面既有 fetch）默认空。
    fetchJsonMock.mockImplementation((path: string) => {
      if (String(path).startsWith("/services/config")) return Promise.resolve({ services: [] });
      return Promise.resolve({ statuses: [] });
    });
  });
  afterEach(() => cleanup());

  it("账本有行（promptTokens>0）→ 展开显示命中率与 token 面", async () => {
    fetchJsonMock.mockImplementation((path: string) => {
      if (String(path).startsWith("/services/config")) return Promise.resolve({ services: [] });
      expect(String(path)).toBe("/usage/budget-status?includeUnbudgeted=true");
      return Promise.resolve({
        statuses: [statusRow({ promptTokens: 600, cacheReadTokens: 250, cacheHitRatio: 0.42, daily: 850, monthly: 1500 })],
      });
    });
    render(<ServiceDetailPage serviceId="custom:Local" nav={baseNav} />);
    await waitFor(() => {
      expect(screen.getByTestId("usage-cache-hit-ratio").textContent).toBe("42%");
    });
    expect(screen.getByTestId("usage-daily").textContent).toBe("850");
    expect(screen.getByTestId("usage-monthly").textContent).toBe("1,500");
    // 命中/总量分式与缓存写（0 不显示缓存写段）。
    expect(screen.getByTestId("service-usage-section").textContent).toContain("250 / 600");
    expect(screen.getByTestId("service-usage-section").textContent).not.toContain("缓存写入");
  });

  it("无账本行（promptTokens=0）或 serviceKey 不匹配 → 整节隐藏", async () => {
    fetchJsonMock.mockImplementation((path: string) => {
      if (String(path).startsWith("/services/config")) return Promise.resolve({ services: [] });
      return Promise.resolve({
        statuses: [
          // 异服务有数据行在前——恒取首行的实现会错显别的服务用量（咬合位）。
          statusRow({ serviceKey: "other", promptTokens: 900, cacheHitRatio: 0.5, daily: 700 }),
          statusRow({ serviceKey: "custom:Local", promptTokens: 0, daily: 0 }),
        ],
      });
    });
    render(<ServiceDetailPage serviceId="custom:Local" nav={baseNav} />);
    await waitFor(() => {
      expect(fetchJsonMock).toHaveBeenCalledWith("/usage/budget-status?includeUnbudgeted=true");
    });
    // 等待微任务排空后再断言缺席（缺席断言给一段时间窗）。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId("service-usage-section")).toBeNull();
  });

  it("引擎不可达（fetchJson 拒绝）→ 整节隐藏零打扰", async () => {
    fetchJsonMock.mockImplementation((path: string) => {
      if (String(path).startsWith("/services/config")) return Promise.resolve({ services: [] });
      return Promise.reject(new Error("engine unreachable"));
    });
    render(<ServiceDetailPage serviceId="custom:Local" nav={baseNav} />);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId("service-usage-section")).toBeNull();
  });
});
