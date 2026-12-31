import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../config";
import { Prompts } from "./api";
import { PromptsHttpClient } from "./client";
import { PROMPT_CACHE_TTL_SECONDS } from "./models";

describe("Prompts.getPrompt caching", () => {
  let prompts: Prompts;
  let getPromptVersion: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const config = new Config();
    prompts = new Prompts(config);
    getPromptVersion = vi.fn();
    (prompts as unknown as { client: PromptsHttpClient }).client = {
      getPromptVersion,
    } as unknown as PromptsHttpClient;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls HTTP on every request when useCache is omitted", async () => {
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    await prompts.getPrompt({ name: "my-prompt" });
    await prompts.getPrompt({ name: "my-prompt" });

    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("serves from cache on second call with same name and label when useCache is true", async () => {
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    const first = await prompts.getPrompt({ name: "my-prompt", useCache: true });
    const second = await prompts.getPrompt({ name: "my-prompt", useCache: true });

    expect(getPromptVersion).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ template: "v1" });
    expect(second).toEqual({ template: "v1" });
  });

  it("does not let callers mutate the cached prompt", async () => {
    getPromptVersion.mockResolvedValue({
      data: { messages: [{ role: "system", content: "base" }] },
    });

    const first = await prompts.getPrompt({ name: "my-prompt", useCache: true });
    first!.messages.push({ role: "user", content: "request A" });

    const second = await prompts.getPrompt({ name: "my-prompt", useCache: true });
    second!.messages[0].content = "changed";

    const third = await prompts.getPrompt({ name: "my-prompt", useCache: true });
    expect(getPromptVersion).toHaveBeenCalledTimes(1);
    expect(third).toEqual({ messages: [{ role: "system", content: "base" }] });
  });

  it("keeps separate cache entries per label when useCache is true", async () => {
    getPromptVersion
      .mockResolvedValueOnce({ data: { template: "prod" } })
      .mockResolvedValueOnce({ data: { template: "staging" } });

    const prod = await prompts.getPrompt({
      name: "my-prompt",
      label: "production",
      useCache: true,
    });
    const staging = await prompts.getPrompt({
      name: "my-prompt",
      label: "staging",
      useCache: true,
    });

    expect(getPromptVersion).toHaveBeenCalledTimes(2);
    expect(prod).toEqual({ template: "prod" });
    expect(staging).toEqual({ template: "staging" });
  });

  it("does not cache null API responses", async () => {
    getPromptVersion.mockResolvedValue(null);

    await prompts.getPrompt({ name: "my-prompt", useCache: true });
    await prompts.getPrompt({ name: "my-prompt", useCache: true });

    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("ignores cache when useCache is false even if cacheTtl is set", async () => {
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    await prompts.getPrompt({
      name: "my-prompt",
      useCache: false,
      cacheTtl: 30,
    });
    await prompts.getPrompt({
      name: "my-prompt",
      useCache: false,
      cacheTtl: 30,
    });

    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("expires per-call cacheTtl before the module default TTL", async () => {
    vi.useFakeTimers();
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    await prompts.getPrompt({
      name: "my-prompt",
      useCache: true,
      cacheTtl: 1,
    });
    expect(getPromptVersion).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1001);

    await prompts.getPrompt({
      name: "my-prompt",
      useCache: true,
      cacheTtl: 1,
    });
    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("expires cached prompts after PROMPT_CACHE_TTL_SECONDS when cacheTtl is omitted", async () => {
    vi.useFakeTimers();
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    await prompts.getPrompt({ name: "my-prompt", useCache: true });
    expect(getPromptVersion).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PROMPT_CACHE_TTL_SECONDS * 1000 - 1);
    await prompts.getPrompt({ name: "my-prompt", useCache: true });
    expect(getPromptVersion).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    await prompts.getPrompt({ name: "my-prompt", useCache: true });
    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("hits HTTP again after clearCache when useCache is true", async () => {
    getPromptVersion.mockResolvedValue({ data: { template: "v1" } });

    await prompts.getPrompt({ name: "my-prompt", useCache: true });
    prompts.clearCache();
    await prompts.getPrompt({ name: "my-prompt", useCache: true });

    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("keeps names and labels that contain ':' apart", async () => {
    getPromptVersion.mockImplementation(async (name: string, label: string) => ({ data: { name, label } }));

    const first = await prompts.getPrompt({ name: "a:b", label: "c", useCache: true });
    const second = await prompts.getPrompt({ name: "a", label: "b:c", useCache: true });

    expect(first).toEqual({ name: "a:b", label: "c" });
    expect(second).toEqual({ name: "a", label: "b:c" });
  });

  it("shares one request between 10 concurrent misses and gives each its own copy", async () => {
    getPromptVersion.mockResolvedValue({ data: { messages: [] } });

    const results = await Promise.all(
      Array.from({ length: 10 }, () => prompts.getPrompt({ name: "my-prompt", useCache: true })),
    );

    expect(getPromptVersion).toHaveBeenCalledTimes(1);
    results.forEach((result, i) => result!.messages.push(i));
    results.forEach((result, i) => expect(result).toEqual({ messages: [i] }));
    expect(await prompts.getPrompt({ name: "my-prompt", useCache: true })).toEqual({ messages: [] });
  });

  it("gives each waiting caller its own copy, even if one changes it at once", async () => {
    getPromptVersion.mockResolvedValue({ data: { messages: [] } });
    const change = async (i: number) => {
      const prompt = await prompts.getPrompt({ name: "my-prompt", useCache: true });
      prompt!.messages.push(i);
      return prompt;
    };

    expect(await Promise.all([0, 1, 2].map(change))).toEqual([0, 1, 2].map((i) => ({ messages: [i] })));
  });

  it("asks again after a shared request failed", async () => {
    getPromptVersion.mockResolvedValueOnce(null).mockResolvedValueOnce({ data: { template: "v1" } });

    const failed = await Promise.all([1, 2].map(() => prompts.getPrompt({ name: "my-prompt", useCache: true })));

    expect(failed).toEqual([null, null]);
    expect(await prompts.getPrompt({ name: "my-prompt", useCache: true })).toEqual({ template: "v1" });
    expect(getPromptVersion).toHaveBeenCalledTimes(2);
  });

  it("does not cache a response that arrives after clearCache", async () => {
    let respond: (value: unknown) => void = () => {};
    getPromptVersion
      .mockReturnValueOnce(new Promise((resolve) => (respond = resolve)))
      .mockResolvedValueOnce({ data: { template: "v2" } });

    const beforeClear = prompts.getPrompt({ name: "my-prompt", useCache: true });
    prompts.clearCache();
    respond({ data: { template: "v1" } });

    expect(await beforeClear).toEqual({ template: "v1" });
    expect(await prompts.getPrompt({ name: "my-prompt", useCache: true })).toEqual({ template: "v2" });
  });
});
