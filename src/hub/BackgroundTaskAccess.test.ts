import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundTaskAccess } from './BackgroundTaskAccess';

const token = 'a'.repeat(64);
const id = '11111111-1111-4111-8111-111111111111';
const binding = () => ({ allowed: true, organizationId: id, projectId: id, userId: id, vmId: id, expiresAt: Date.now() + 60_000 });
const guards: BackgroundTaskAccess[] = [];
afterEach(async () => { for (const guard of guards.splice(0)) await guard.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
function fixture() {
  const body = binding();
  const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Response(JSON.stringify(init?.method === 'DELETE' ? {ok:true} : body), {status:200}));
  const busy = vi.fn(() => true);
  const revoked = vi.fn(async () => {});
  const guard = new BackgroundTaskAccess({ origin:'http://127.0.0.1:5101', isBusy:busy, onRevoke:revoked, fetchRequest:request as typeof fetch, checkMs:1000 });
  guards.push(guard);
  return {guard,request,busy,revoked,body};
}
describe('Pro background task authorization', () => {
  it.each(['https://127.0.0.1:5101','http://localhost:5101','http://example.com','http://127.0.0.1:5101/tasks','http://user:pass@127.0.0.1:5101'])('rejects noncanonical or untrusted gateway %s', origin => {
    expect(() => new BackgroundTaskAccess({origin,isBusy:()=>true,onRevoke:async()=>{}})).toThrow('direct HTTP');
  });
  it('requires a fresh gateway capability before any work', async () => {
    const {guard,request} = fixture();
    expect(() => guard.assertActive()).toThrow('missing or expired');
    await expect(guard.begin(undefined, false)).rejects.toThrow('through CADground Cloud');
    expect(request).not.toHaveBeenCalled();
    await guard.begin(token, false);
    expect(guard.assertActive()).toBeDefined();
    expect(request).toHaveBeenCalledWith(expect.stringContaining('/_cadground/tasks/'), expect.objectContaining({redirect:'error'}));
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty('headers');
  });
  it('cannot replace an active task with a different owner', async () => {
    const {guard,request} = fixture(); await guard.begin(token, false);
    await expect(guard.begin('b'.repeat(64))).rejects.toThrow('current Pro AI task');
    expect(request).toHaveBeenCalledTimes(1); expect(guard.assertActive()).toBeDefined();
  });
  it('cannot start a new owner while an old background callback is still finishing', async () => {
    const {guard,request}=fixture();
    await expect(guard.begin(token, true)).rejects.toThrow('current Pro AI task');
    expect(request).not.toHaveBeenCalled();
  });
  it('reserves initial checking against concurrent starts', async () => {
    const {guard,request} = fixture(); let finish!:(r:Response)=>void;
    request.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
    const first = guard.begin(token, false); await vi.waitFor(()=>expect(request).toHaveBeenCalledOnce());
    await expect(guard.begin('b'.repeat(64))).rejects.toThrow('already being authorized');
    finish(new Response(JSON.stringify(binding()))); await first;
  });
  it.each([false,undefined,'yes'])('rejects malformed or denied allowed=%s', async allowed => {
    const {guard,body} = fixture(); Object.assign(body,{allowed});
    await expect(guard.begin(token, false)).rejects.toThrow('did not authorize');
    expect(()=>guard.assertActive()).toThrow('missing or expired');
  });
  it('rechecks independently of browser presence and kills work on access loss', async () => {
    vi.useFakeTimers(); vi.spyOn(console,'error').mockImplementation(()=>{});
    const {guard,request,revoked} = fixture(); await guard.begin(token, false);
    request.mockImplementation(async (_url,init) => new Response('{}',{status:init?.method==='DELETE'?200:403}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoked).toHaveBeenCalledOnce(); expect(()=>guard.assertActive()).toThrow('missing or expired');
    await vi.advanceTimersByTimeAsync(5000); expect(revoked).toHaveBeenCalledOnce();
  });
  it('fails closed on a SaaS/gateway outage', async () => {
    vi.useFakeTimers(); vi.spyOn(console,'error').mockImplementation(()=>{});
    const {guard,request,revoked} = fixture(); await guard.begin(token, false);
    request.mockImplementation(async (_url,init) => {if(init?.method==='DELETE') return new Response('{}'); throw new Error('local simulated outage');});
    await vi.advanceTimersByTimeAsync(1000); expect(revoked).toHaveBeenCalledOnce(); expect(()=>guard.assertActive()).toThrow();
  });
  it.each([503, 502, 504, 'timeout', 'reset'])('preserves a running task through a temporary %s failure and recovers', async failure => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovery = vi.spyOn(console, 'info').mockImplementation(() => {});
    const {guard, request, revoked} = fixture();
    await guard.begin(token, false);
    request.mockImplementationOnce(async () => {
      if (failure === 'timeout') throw new Error('aborted', {cause: new DOMException('deadline', 'TimeoutError')});
      if (failure === 'reset') throw Object.assign(new Error('reset'), {code:'ECONNRESET'});
      return new Response('{}', {status:Number(failure)});
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoked).not.toHaveBeenCalled();
    expect(guard.assertActive()).toBeDefined();
    expect(warning).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(recovery).toHaveBeenCalledOnce();
    expect(revoked).not.toHaveBeenCalled();
    expect(guard.assertActive()).toBeDefined();
  });
  it('requires fresh authorization to start even during a temporary outage', async () => {
    const {guard,request}=fixture();
    request.mockResolvedValueOnce(new Response('{}', {status:503}));
    await expect(guard.begin(token,false)).rejects.toThrow('HTTP 503');
    expect(()=>guard.assertActive()).toThrow();
  });
  it.each([60_000, 3_600_000])('bounds retries by grant expiry and two minutes since the last allow (%s)', async lifetime => {
    vi.useFakeTimers();
    vi.spyOn(console,'warn').mockImplementation(()=>{});
    vi.spyOn(console,'error').mockImplementation(()=>{});
    const {guard,request,revoked,body}=fixture();
    body.expiresAt=Date.now()+lifetime;
    await guard.begin(token,false);
    request.mockImplementation(async (_url, init)=>new Response('{}',{status:init?.method==='DELETE'?200:503}));
    const limit=Math.min(lifetime,120_000);
    await vi.advanceTimersByTimeAsync(limit-1000);
    expect(revoked).not.toHaveBeenCalled();
    expect(guard.assertActive()).toBeDefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoked).toHaveBeenCalledOnce();
    expect(()=>guard.assertActive()).toThrow();
  });
  it('renews a long task only with fresh authorization for the same owner', async () => {
    vi.useFakeTimers(); vi.spyOn(console,'error').mockImplementation(()=>{});
    const {guard,request,revoked,body}=fixture();
    await guard.begin(token,false);
    request.mockImplementation(async (_url,init)=>Response.json(init?.method==='DELETE'?{}:{...body,expiresAt:Date.now()+60_000}));
    await vi.advanceTimersByTimeAsync(3_601_000);
    expect(revoked).not.toHaveBeenCalled();
    expect(guard.assertActive()).toBeDefined();
    body.userId='22222222-2222-4222-8222-222222222222';
    await vi.advanceTimersByTimeAsync(1000);
    expect(revoked).toHaveBeenCalledOnce();
  });
  it('releases completed grants rather than retaining a reusable capability', async () => {
    vi.useFakeTimers(); const {guard,request,busy,revoked}=fixture(); await guard.begin(token, false); busy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(1000); expect(request).toHaveBeenLastCalledWith(expect.any(String),expect.objectContaining({method:'DELETE'})); expect(revoked).not.toHaveBeenCalled(); expect(()=>guard.assertActive()).toThrow();
  });
  it('does not let an in-flight refresh resurrect a released grant', async () => {
    vi.useFakeTimers(); const {guard,request,revoked}=fixture(); await guard.begin(token, false);
    let finish!:(r:Response)=>void; request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    await vi.advanceTimersByTimeAsync(1000); await guard.release(); finish(new Response(JSON.stringify(binding()))); await vi.advanceTimersByTimeAsync(0);
    expect(()=>guard.assertActive()).toThrow(); expect(revoked).not.toHaveBeenCalled();
  });
  it('does not restart after shutdown during an initial check', async () => {
    const {guard,request}=fixture(); let finish!:(r:Response)=>void;
    request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})); const start=guard.begin(token, false); const failure=expect(start).rejects.toThrow('cancelled');
    await vi.waitFor(()=>expect(request).toHaveBeenCalledOnce()); await guard.stop(); finish(new Response(JSON.stringify(binding()))); await failure;
    await expect(guard.begin(token)).rejects.toThrow('stopping');
  });
});
