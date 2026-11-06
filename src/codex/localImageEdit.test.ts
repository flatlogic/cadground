import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CodexStreamEvent } from './types';
const fake = vi.hoisted(() => ({ events: [] as CodexStreamEvent[], stop: vi.fn(), request: vi.fn() }));
vi.mock('./CodexAppServerClient', () => ({ CodexAppServerClient: class {
  constructor(private options: { onEvent: (event: CodexStreamEvent) => void }) {}
  async request(method: string, params: unknown) {
    fake.request(method, params);
    if (method === 'thread/start') return { thread: { id: 'image-thread' } };
    for (const event of fake.events) this.options.onEvent(event);
    return {};
  }
  stop = fake.stop;
} }));
import { localImageEdit } from './localImageEdit';
let directory: string;
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); vi.clearAllMocks(); });

it('reads the image tool artifact without asking Codex to copy it using a shell', async () => {
  directory = await mkdtemp(join(tmpdir(), 'cadground-image-protocol-'));
  const savedPath = join(directory, 'generated.png');
  await writeFile(savedPath, 'image bytes');
  fake.events = [{ kind: 'notification', method: 'item/completed', params: {
    item: { type: 'imageGeneration', status: 'completed', savedPath },
  } }];
  expect(await localImageEdit(directory, savedPath, 'edit')).toEqual(Buffer.from('image bytes'));
  expect(fake.request).toHaveBeenCalledWith('thread/start', expect.objectContaining({ sandbox: 'read-only', approvalPolicy: 'never' }));
  expect(fake.stop).toHaveBeenCalledWith(true);
});

it('reports a provider failure and closes the process', async () => {
  directory = await mkdtemp(join(tmpdir(), 'cadground-image-protocol-'));
  const input = join(directory, 'input.png'); await writeFile(input, 'input');
  fake.events = [{ kind: 'notification', method: 'item/completed', params: {
    item: { type: 'imageGeneration', status: 'failed', failure: { type: 'usageLimitExceeded' } },
  } }];
  await expect(localImageEdit(directory, input, 'edit')).rejects.toThrow('usageLimitExceeded');
  expect(fake.stop).toHaveBeenCalledWith(true);
});

it('reports missing images instead of treating an ordinary text response as success', async () => {
  directory = await mkdtemp(join(tmpdir(), 'cadground-image-protocol-'));
  const input = join(directory, 'input.png'); await writeFile(input, 'input');
  fake.events = [
    { kind: 'notification', method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Image generation is unavailable.' } } },
    { kind: 'notification', method: 'turn/completed', params: { turn: { status: 'completed', error: null } } },
  ];
  await expect(localImageEdit(directory, input, 'edit')).rejects.toThrow('Image generation is unavailable.');
  expect(fake.stop).toHaveBeenCalledWith(true);
});

it('does not start a canceled image request', async () => {
  const controller = new AbortController(); controller.abort(new Error('Canceled by user'));
  await expect(localImageEdit('.', 'input.png', 'edit', controller.signal)).rejects.toThrow('Canceled by user');
  expect(fake.request).not.toHaveBeenCalled();
});
