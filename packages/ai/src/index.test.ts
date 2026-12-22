import { beforeEach, describe, expect, test, vi } from 'vitest';

const mockGetConfig = vi.fn<(key: string) => unknown>();
const mockGenerateText = vi.fn<(options: unknown) => Promise<unknown>>();

const mockOpenAIModelFactory = vi.fn<(model: string) => unknown>();
const mockAnthropicModelFactory = vi.fn<(model: string) => unknown>();
const mockGoogleModelFactory = vi.fn<(model: string) => unknown>();

const mockCreateOpenAI = vi.fn<
  (options: { apiKey: string }) => typeof mockOpenAIModelFactory
>(() => mockOpenAIModelFactory);
const mockCreateAnthropic = vi.fn<
  (options: { apiKey: string }) => typeof mockAnthropicModelFactory
>(() => mockAnthropicModelFactory);
const mockCreateGoogleGenerativeAI = vi.fn<
  (options: { apiKey: string }) => typeof mockGoogleModelFactory
>(() => mockGoogleModelFactory);

vi.doMock('modelence/server', () => ({
  getConfig: mockGetConfig,
}));

vi.doMock('ai', () => ({
  generateText: mockGenerateText,
}));

vi.doMock('@ai-sdk/openai', () => ({
  createOpenAI: mockCreateOpenAI,
}));

vi.doMock('@ai-sdk/anthropic', () => ({
  createAnthropic: mockCreateAnthropic,
}));

vi.doMock('@ai-sdk/google', () => ({
  createGoogleGenerativeAI: mockCreateGoogleGenerativeAI,
}));

const { generateText } = await import('./index');

describe('@modelence/ai generateText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfig.mockImplementation((key: string) => {
      const values: Record<string, string> = {
        '_system.openai.apiKey': 'openai-key',
        '_system.anthropic.apiKey': 'anthropic-key',
        '_system.gemini.apiKey': 'google-key',
      };
      return values[key];
    });
  });

  test('uses the OpenAI provider and forwards the options', async () => {
    const modelInstance = { provider: 'openai', model: 'gpt-4o' };
    mockOpenAIModelFactory.mockReturnValue(modelInstance);
    const result = { text: 'hello', usage: { totalTokens: 18 } };
    mockGenerateText.mockResolvedValue(result as never);

    const response = await generateText({
      provider: 'openai',
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Say hello' }],
      temperature: 0.4,
    } as never);

    expect(mockGetConfig).toHaveBeenCalledWith('_system.openai.apiKey');
    expect(mockCreateOpenAI).toHaveBeenCalledWith({ apiKey: 'openai-key' });
    expect(mockOpenAIModelFactory).toHaveBeenCalledWith('gpt-4o');
    expect(mockGenerateText).toHaveBeenCalledWith({
      model: modelInstance,
      messages: [{ role: 'user', content: 'Say hello' }],
      temperature: 0.4,
    });
    expect(response).toBe(result);
  });

  test('uses the Anthropic provider', async () => {
    const modelInstance = { provider: 'anthropic', model: 'claude-3-haiku' };
    mockAnthropicModelFactory.mockReturnValue(modelInstance);
    mockGenerateText.mockResolvedValue({ text: 'ok' } as never);

    await generateText({
      provider: 'anthropic',
      model: 'claude-3-haiku',
      prompt: 'Hello',
    } as never);

    expect(mockGetConfig).toHaveBeenCalledWith('_system.anthropic.apiKey');
    expect(mockCreateAnthropic).toHaveBeenCalledWith({ apiKey: 'anthropic-key' });
    expect(mockAnthropicModelFactory).toHaveBeenCalledWith('claude-3-haiku');
    expect(mockGenerateText).toHaveBeenCalledWith({ model: modelInstance, prompt: 'Hello' });
  });

  test('rethrows provider/model errors', async () => {
    const modelInstance = { provider: 'google', model: 'gemini-1.5-pro' };
    mockGoogleModelFactory.mockReturnValue(modelInstance);
    mockGenerateText.mockRejectedValue(new Error('generation failed'));

    await expect(
      generateText({
        provider: 'google',
        model: 'gemini-1.5-pro',
        prompt: 'Hello',
      } as never)
    ).rejects.toThrow('generation failed');

    expect(mockGetConfig).toHaveBeenCalledWith('_system.gemini.apiKey');
    expect(mockCreateGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: 'google-key' });
    expect(mockGoogleModelFactory).toHaveBeenCalledWith('gemini-1.5-pro');
  });

  test.each([
    ['openai', '_system.openai.apiKey', undefined],
    ['anthropic', '_system.anthropic.apiKey', '   '],
    ['google', '_system.gemini.apiKey', ''],
    ['google', '_system.gemini.apiKey', false],
    ['openai', '_system.openai.apiKey', 42],
  ] as const)('rejects unusable %s credentials (%s, %s)', async (provider, key, value) => {
    mockGetConfig.mockReturnValueOnce(value);
    mockGenerateText.mockResolvedValue({ text: 'unexpected' });

    await expect(
      generateText({ provider, model: 'example', prompt: 'Hello' })
    ).rejects.toThrow(key);

    expect(mockCreateOpenAI).not.toHaveBeenCalled();
    expect(mockCreateAnthropic).not.toHaveBeenCalled();
    expect(mockCreateGoogleGenerativeAI).not.toHaveBeenCalled();
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  test('rethrows an unsupported provider without calling AI SDK', async () => {
    await expect(
      generateText({
        provider: 'invalid',
        model: 'some-model',
        prompt: 'Hello',
      } as never)
    ).rejects.toThrow('Unsupported provider: invalid');

    expect(mockGenerateText).not.toHaveBeenCalled();
  });
});
