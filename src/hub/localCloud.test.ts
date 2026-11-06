import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceHub } from './WorkspaceHub';

let hub: WorkspaceHub | undefined;
let root: string | undefined;
afterEach(async () => {
  await hub?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('local management requires its credential and preserves independent project folders across pause and resume', async () => {
  vi.stubEnv('CADGROUND_LOCAL_MODE', '1');
  vi.stubEnv('CADGROUND_LOCAL_MANAGEMENT_TOKEN', 'local-test-token');
  root = await mkdtemp(join(tmpdir(), 'cadground-local-cloud-'));
  hub = new WorkspaceHub('127.0.0.1', 0, undefined, root);
  await hub.start();
  const first = randomUUID(), second = randomUUID();
  async function manage(id: string, action: string, headers: Record<string, string> = { Authorization: 'Bearer local-test-token' }) {
    return fetch(`${hub!.origin}/_local/workspaces/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ action, name: 'Local project '.padEnd(120, 'x') }) });
  }
  expect((await manage(first, 'create', {})).status).toBe(403);
  expect((await manage(first, 'create', { Authorization: 'Bearer local-test-token', Origin: hub.origin })).status).toBe(403);
  expect((await manage(first, 'create')).status).toBe(200);
  expect((await manage(second, 'create')).status).toBe(200);
  const metadata = JSON.parse(await readFile(join(root, first, 'workspace.json'), 'utf8'));
  expect(metadata.id).toBe(first);
  expect(metadata.name).toHaveLength(120);
  expect((await manage(first, 'pause')).status).toBe(200);
  expect((await fetch(`${hub.origin}/health?workspace=${first}`)).status).toBe(400);
  expect((await fetch(`${hub.origin}/health?workspace=${second}`)).status).toBe(200);
  expect((await manage(first, 'resume')).status).toBe(200);
  expect((await fetch(`${hub.origin}/health?workspace=${first}`)).status).toBe(200);
  expect((await manage(first, 'delete')).status).toBe(200);
  await expect(stat(join(root, first))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await stat(join(root, second))).isDirectory()).toBe(true);
  vi.stubEnv('CADGROUND_LOCAL_MODE', '');
  expect((await manage(second, 'delete')).status).toBe(403);
});
