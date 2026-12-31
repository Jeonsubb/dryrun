import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryJournal } from '../src/runtime/journal.js';
import { LlmRouter } from '../src/runtime/llm/router.js';
import { offlinePlanner } from '../src/runtime/offline.js';
import { checkRecord } from '../src/runtime/record.js';
import { MCP_TOOLS, mountMcp } from '../src/server/mcp.js';
import { SessionManager, type Session } from '../src/server/sessions.js';
import { advance } from '../src/world/world.js';

const V = '2026-07-28';
let sessions: SessionManager;
afterEach(() => sessions.closeAll());

function client() {
  const journal = new MemoryJournal();
  sessions = new SessionManager(journal, new LlmRouter({ providers: [], offline: offlinePlanner }), {
    maxSessions: 5, sessionIdleMs: 60_000, maxRunsPerSession: 25, approvalTimeoutMs: 60_000, runCalls: 30, runTokens: 1000,
  });
  const app = new Hono();
  mountMcp(app, sessions, { allowNew: () => true, approvalWaitMs: 30 });
  let id = 0;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request('/mcp', { method: 'POST', headers: { host: 'dryrun.test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await post(
      { jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientInfo': { name: 'test-agent' } } } },
      { 'mcp-protocol-version': V, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}) },
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => (await rpc('tools/call', { name, arguments: args })).body.result;
  /** Opens a store with one fault and lets it run until the pager has gone off. */
  const open = async (fault: string) => {
    const { storefront } = (await tool('open_storefront', { break: fault })).structuredContent;
    const s = sessions.get(storefront)!;
    advance(s.world, 90);
    return { storefront: storefront as string, s };
  };
  const check = (s: Session) => checkRecord({ run: s.runs[0]!, events: journal.read(s.runs[0]!.id) });
  return { post, rpc, tool, open, check };
}

const rollback = [{ name: 'rollback_deploy', args: { service: 'checkout' } }];

describe('MCP endpoint', () => {
  it('describes itself in the current revision and to clients that still open with a handshake', async () => {
    const { rpc, post } = client();
    const d = await rpc('server/discover');
    expect(d.body.result).toMatchObject({ resultType: 'complete', capabilities: { tools: {} }, cacheScope: 'public' });
    expect(d.body.result.supportedVersions).toContain(V);
    const old = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } } })).json() as any;
    expect(old.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'dryrun' } });
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' })).json() as any;
    expect(list.result.tools).toHaveLength(MCP_TOOLS.length);
    expect(list.result.resultType).toBeUndefined();
  });

  it('rejects unknown versions, mismatching headers, unknown methods and foreign origins the way the spec asks', async () => {
    const { rpc, post } = client();
    const body = (version: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': version } } });
    const v = await post(body('1900-01-01'), { 'mcp-protocol-version': '1900-01-01', 'mcp-method': 'tools/list' });
    expect([v.status, ((await v.json()) as any).error.code]).toEqual([400, -32022]);
    const h = await post(body(V), { 'mcp-protocol-version': V, 'mcp-method': 'tools/call' });
    expect([h.status, ((await h.json()) as any).error.code]).toEqual([400, -32020]);
    const m = await rpc('resources/list');
    expect([m.status, m.body.error.code]).toEqual([404, -32601]);
    expect((await post(body(V), { origin: 'https://evil.example', 'mcp-protocol-version': V, 'mcp-method': 'tools/list' })).status).toBe(403);
  });

  it('lets an outside agent fix an incident and records it like any other', async () => {
    const { tool, open, check } = client();
    const { storefront, s } = await open('bad_deploy');
    const logs = await tool('log_patterns', { storefront });
    expect(JSON.stringify(logs.structuredContent)).toContain('NullPointerException');
    const r = (await tool('rehearse', { storefront, plans: [{ actions: rollback }, { actions: [{ name: 'restart_service', args: { service: 'checkout' } }] }] })).structuredContent;
    expect(r.best).toEqual(rollback);
    const a = (await tool('apply_plan', { storefront, actions: rollback, cause: 'checkout 2.14.0 is broken' })).structuredContent;
    expect(a).toMatchObject({ applied: true });
    advance(s.world, 30);
    expect((await tool('recovery_status', { storefront })).structuredContent.recovered).toBe(false);
    advance(s.world, 90);
    expect((await tool('recovery_status', { storefront })).structuredContent).toMatchObject({ recovered: true, what_was_really_broken: ['checkout 2.14.0 throws NullPointerException in PriceCalculator.applyCoupon'] });
    expect(s.world.changes.at(-1)!.actor).toBe('dryrun for test-agent');
    expect(s.runs[0]).toMatchObject({ status: 'resolved', outcome: { rootCause: 'checkout 2.14.0 is broken' } });
    expect(check(s)).toMatchObject({ ok: true, changes: [{ allowedBy: 'policy' }] });
  });

  it('refuses to destroy data and refuses what does not help, even when the agent never rehearsed', async () => {
    const { tool, open } = client();
    const { storefront, s } = await open('poison_message');
    const lost = await tool('apply_plan', { storefront, actions: [{ name: 'truncate_queue', args: { queue: 'orders' } }], cause: 'x' });
    expect(lost.structuredContent).toMatchObject({ applied: false, rehearsal: { result: 'unsafe' } });
    const useless = await tool('apply_plan', { storefront, actions: [{ name: 'restart_service', args: { service: 'catalog' } }], cause: 'x' });
    expect(useless.structuredContent.applied).toBe(false);
    expect(s.world.counters.ordersLost).toBe(0);
  });

  it('makes a risky plan wait for a person in the console', async () => {
    const { tool, open, check } = client();
    const { storefront, s } = await open('psp_key_expired');
    const actions = [{ name: 'rotate_secret', args: { name: 'psp_api_key' } }];
    const first = (await tool('apply_plan', { storefront, actions, cause: 'key expired' })).structuredContent;
    expect(first).toMatchObject({ applied: false });
    expect(first.waiting_for).toContain('a person has to approve');
    expect(s.world.psp.primary.credentialValid).toBe(false);
    expect(s.answer(s.pending!.id, true, 'the operator')).toBe(true);
    expect((await tool('apply_plan', { storefront, actions, cause: 'key expired' })).structuredContent).toMatchObject({ applied: true, approved_by: 'the operator' });
    expect(s.world.psp.primary.credentialValid).toBe(true);
    expect(check(s)).toMatchObject({ ok: true, changes: [{ allowedBy: 'person', by: 'the operator' }] });
  });

  it('waits for a person in a part of the store that person reserved, although the change is small', async () => {
    const { tool, open, check } = client();
    const { storefront, s } = await open('bad_deploy');
    s.ask = ['checkout'];
    expect((await tool('rehearse', { storefront, plans: [{ actions: rollback }] })).structuredContent.your_plans[0].if_you_apply_it).toContain('waits for a person: it touches checkout');
    const first = (await tool('apply_plan', { storefront, actions: rollback, cause: 'x' })).structuredContent;
    expect(first).toMatchObject({ applied: false });
    s.answer(s.pending!.id, true, 'the operator');
    expect((await tool('apply_plan', { storefront, actions: rollback, cause: 'x' })).structuredContent.applied).toBe(true);
    expect(check(s)).toMatchObject({ ok: true, changes: [{ allowedBy: 'person', by: 'the operator' }] });
  });

  it('takes a change back when the store does something no copy showed', async () => {
    const { tool, open } = client();
    const { storefront, s } = await open('bad_deploy');
    s.setChaos('model_gap');
    await tool('apply_plan', { storefront, actions: rollback, cause: 'x' });
    advance(s.world, 60);
    const st = (await tool('recovery_status', { storefront })).structuredContent;
    expect(st).toMatchObject({ recovered: false });
    expect(st.diverged).toBeTruthy();
    expect(s.world.services.checkout.version).toBe('2.13.2');
    expect((await tool('undo_change', { storefront })).structuredContent).toMatchObject({ undone: true });
    advance(s.world, 5);
    expect((await tool('recovery_status', { storefront })).structuredContent.note).toContain('taken back 5s ago');
    expect(s.world.services.checkout.version).toBe('2.14.0');
    expect(s.world.services.gateway.readyShare).toBe(1);
    // What failed in the real store is not offered again.
    const again = (await tool('rehearse', { storefront, plans: [{ actions: rollback }] })).structuredContent;
    expect(again.your_plans[0]).toMatchObject({ result: 'invalid' });
  });

  it('refuses to take back a change the store needs', async () => {
    const { tool, open } = client();
    const { storefront, s } = await open('bad_deploy');
    expect((await tool('undo_change', { storefront })).structuredContent.undone).toBe(false);
    await tool('apply_plan', { storefront, actions: rollback, cause: 'x' });
    advance(s.world, 40);
    expect((await tool('undo_change', { storefront })).structuredContent.undone).toBe(false);
    expect(s.world.services.checkout.version).toBe('2.13.2');
  });

  it('keeps the answer to a rehearsal short and says which plans were asked for', async () => {
    const { tool, open } = client();
    const { storefront } = await open('traffic_surge');
    const scale = (replicas: number, ...ids: string[]) => ids.map((service) => ({ name: 'scale_service', args: { service, replicas } }));
    const plans = [scale(5, 'gateway'), scale(4, 'gateway', 'catalog', 'checkout', 'payments', 'fulfillment'), [{ name: 'set_flag', args: { flag: 'checkout_degraded_mode', value: true } }]];
    const r = (await tool('rehearse', { storefront, plans: plans.map((actions) => ({ actions })) })).structuredContent;
    expect(r.your_plans.map((p: any) => p.actions)).toEqual(plans);
    for (const p of [...r.your_plans, ...(r.variations ?? [])]) if (p.result === 'fixes') expect(p.held_on).toBeTruthy();
    for (const p of r.variations ?? []) expect(p.result).toBe('fixes');
    expect(r.your_plans[2].if_you_apply_it).toMatch(/refused|waits for a person/);
    expect(JSON.stringify(r).length).toBeLessThan(6000);
  });

  it('answers bad input as a tool error instead of failing', async () => {
    const { tool } = client();
    expect(await tool('rehearse', { storefront: 'nope', plans: [] })).toMatchObject({ isError: true });
    expect(await tool('open_storefront', { break: 'the internet' })).toMatchObject({ isError: true });
    expect(JSON.stringify(MCP_TOOLS.find((t) => t.name === 'open_storefront'))).not.toContain('bad_deploy');
  });
});
