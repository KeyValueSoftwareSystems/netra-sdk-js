import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../config";
import { NetraLogger } from "../../netraLogger";
import { Dashboard } from "./api";
import { DashboardHttpClient } from "./client";

describe("Dashboard.iterSessionStats", () => {
  let dashboard: Dashboard;
  let getSessionStats: ReturnType<typeof vi.fn>;
  let notice: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notice = vi.spyOn(NetraLogger, "notice").mockImplementation(() => {}) as unknown as ReturnType<typeof vi.fn>;
    dashboard = new Dashboard(new Config());
    getSessionStats = vi.fn();
    (dashboard as unknown as { client: DashboardHttpClient }).client = {
      getSessionStats,
    } as unknown as DashboardHttpClient;
  });

  afterEach(() => vi.restoreAllMocks());

  const page = (cursors: string[], hasNextPage: boolean) => ({
    data: { sessions: cursors.map((cursor) => ({ cursor })), pageInfo: { hasNextPage } },
  });

  /** Read all sessions; gives up after 20, so that a loop fails instead of hanging. */
  async function readCursors(): Promise<unknown[]> {
    const cursors: unknown[] = [];
    for await (const session of dashboard.iterSessionStats("2026-01-01", "2026-01-02")) {
      cursors.push((session as unknown as { cursor: string }).cursor);
      if (cursors.length === 20) break;
    }
    return cursors;
  }

  it("reads every page while cursors are new", async () => {
    getSessionStats
      .mockResolvedValueOnce(page(["a"], true))
      .mockResolvedValueOnce(page(["b"], true))
      .mockResolvedValueOnce(page(["c"], false));
    expect(await readCursors()).toEqual(["a", "b", "c"]);
    expect(notice).not.toHaveBeenCalled();
  });

  it.each([
    { name: "repeats the cursor", pages: [["a"], ["a"]] },
    { name: "goes back to an earlier cursor", pages: [["a"], ["b"], ["a"]] },
  ])("stops with a warning when a page $name", async ({ pages }) => {
    pages.forEach((cursors) => getSessionStats.mockResolvedValueOnce(page(cursors, true)));
    getSessionStats.mockResolvedValue(page(["a"], true));
    expect(await readCursors()).toEqual(pages.flat());
    expect(getSessionStats).toHaveBeenCalledTimes(pages.length);
    expect(notice).toHaveBeenCalledWith("warn", expect.stringContaining("without a new cursor"));
  });

  it("stops with a warning when a page has no cursor", async () => {
    getSessionStats.mockResolvedValueOnce(page([], true)).mockResolvedValue(page([], false));
    expect(await readCursors()).toEqual([]);
    expect(getSessionStats).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith("warn", expect.stringContaining("without a new cursor"));
  });
});
