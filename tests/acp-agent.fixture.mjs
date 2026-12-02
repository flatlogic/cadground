// A deterministic ACP peer for transport, persistence and cancellation tests.
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

if (process.argv.includes('--cli')) {
  const args = process.argv.slice(2);
  if (JSON.stringify(args) !== JSON.stringify(['--cli', 'auth', 'login'])) {
    throw new Error(`Unexpected login arguments: ${JSON.stringify(args)}`);
  }
  console.log('External ACP login launched.');
  process.exit(0);
}

const path = join(process.cwd(), 'native-session.json');
let saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
let pending;
const output = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => output({ id, result });
const update = update => output({ method: 'session/update', params: { sessionId: saved.sessionId, update } });
const config = () => [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: saved.model ?? 'local-qwen', options: [{ value: 'local-qwen', name: 'Local Qwen' }] }];
const persist = () => writeFileSync(path, JSON.stringify(saved));

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    if (pending?.permissionId === id) {
      saved.permission = result;
      persist();
      reply(pending.promptId, { stopReason: result.outcome.outcome === 'selected' ? 'end_turn' : 'cancelled' });
      pending = undefined;
    }
    return;
  }
  switch (method) {
    case 'initialize': reply(id, { protocolVersion: 1, agentInfo: { name: 'fixture', version: '1' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] }); break;
    case 'session/new':
      saved = { sessionId: randomUUID(), ...params, model: 'local-qwen' };
      persist();
      reply(id, { sessionId: saved.sessionId, configOptions: config() });
      break;
    case 'session/load':
      if (saved.sessionId !== params.sessionId || saved.cwd !== params.cwd) {
        output({ id, error: { code: -32002, message: 'Session not found in this project' } });
        break;
      }
      saved.loads = (saved.loads ?? 0) + 1;
      persist();
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Native history replay' } });
      reply(id, { configOptions: config() });
      break;
    case 'session/set_config_option':
      if (params.value !== 'local-qwen') {
        output({ id, error: { code: -32602, message: 'Unknown model: ' + params.value } });
        break;
      }
      saved.model = params.value;
      persist();
      reply(id, { configOptions: config() });
      break;
    case 'session/prompt':
      saved.prompt = params.prompt;
      saved.prompts = [...(saved.prompts ?? []), params.prompt];
      persist();
      if (params.prompt.some(item => item.text === 'question-demo')) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I can keep inspecting while you answer.' } });
        setTimeout(() => reply(id, { stopReason: 'end_turn' }), 350);
        break;
      }
      if (params.prompt.some(item => item.text === 'empty')) {
        reply(id, { stopReason: 'end_turn' });
        break;
      }
      if (params.prompt.some(item => item.text === 'permission')) {
        pending = { promptId: id, permissionId: randomUUID() };
        update({ sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'Write report', kind: 'edit', status: 'pending',
          content: [{ type: 'content', content: { type: 'text', text: 'Write outputs/report.pdf' } }] });
        output({ id: pending.permissionId, method: 'session/request_permission', params: { sessionId: saved.sessionId,
          toolCall: { toolCallId: 'write-1', title: 'Write report' },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } });
        break;
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Scene ' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'inspected.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'scene', title: 'get_scene_state', kind: 'read', status: 'in_progress', rawInput: {} });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'scene', status: 'completed', rawOutput: { pointCount: 18000 } });
      reply(id, { stopReason: 'end_turn' });
      break;
    case 'session/cancel':
      if (pending) { reply(pending.promptId, { stopReason: 'cancelled' }); pending = undefined; }
      break;
    default: output({ id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
});
process.stdin.on('end', () => process.exit(0));
