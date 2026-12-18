import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSupervisor } from '../src/index.ts';

const coordination = ['Agent', 'get_subagent_result', 'steer_subagent'];
const normal = ['read', 'edit', 'bash', ...coordination];
const config = { leads: { alpha: 'provider/lead/one', beta: 'provider/lead-two' }, defaultLead: 'alpha', roles: ['Builder', 'Reviewer', 'Expert'], excludeByLead: { alpha: ['Reviewer'] }, blockedRoles: ['planner'], resumePins: { Builder: { model: 'provider/worker', thinking: 'high' } }, escalation: { role: 'Expert', categories: ['risk', 'blocker'], blockerCategory: 'blocker', priorRoles: ['Builder'] } };
function fixture(profile = config, branch = [], id = 'other') {
  const events = {}, commands = {}, notices = [];
  const ctx = { model: { provider: 'provider', id }, modelRegistry: { find: (provider, id) => ({ provider, id }) }, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getBranch: () => branch }, tools: [...normal], thinking: 'medium', ui: { notify: (...args) => notices.push(args), setStatus: (_, value) => ctx.status = value }, abort: () => { ctx.aborted = true; } };
  registerSupervisor({ on: (name, fn) => events[name] = event => fn(event, ctx), registerCommand: (name, spec) => commands[name] = args => spec.handler(args, ctx), setModel: async model => { ctx.model = model; ctx.thinking = 'high'; return true; }, getActiveTools: () => ctx.tools, setActiveTools: tools => ctx.tools = tools, getThinkingLevel: () => ctx.thinking, setThinkingLevel: level => ctx.thinking = level, appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }), sendUserMessage: prompt => ctx.prompt = prompt }, profile);
  return { ctx, events, commands, notices, branch };
}
function attempt(id, type, modelName, result = 'Blocked: task stalled', level = 'high') { return [{ type: 'message', message: { role: 'toolResult', toolName: 'Agent', details: { agentId: id, modelName, tags: ['thinking: ' + level] } } }, { type: 'custom', customType: 'subagents:record', data: { id, type, status: 'completed', result } }]; }

test('defaults preserve normal mode and use current model', async () => {
  const { ctx, events, commands } = fixture({});
  assert.equal(events.tool_call({ toolName: 'Agent', input: { subagent_type: 'planner' } }), undefined);
  await commands.supervisor('on');
  assert.equal(ctx.model.id, 'other'); assert.match(ctx.status, /provider\/other/);
  assert.ok(events.tool_call({ toolName: 'read', input: {} }).block);
  const input = { subagent_type: 'Custom', run_in_background: false };
  assert.equal(events.tool_call({ toolName: 'Agent', input }), undefined); assert.equal(input.run_in_background, true);
  await commands.supervisor('off'); assert.deepEqual(ctx.tools, normal); assert.equal(ctx.thinking, 'medium');
});

test('aliases, filtered schema, overrides and lead switching', async () => {
  const { ctx, events, commands, notices } = fixture();
  await commands.supervisor('on missing'); assert.match(notices.at(-1)[0], /Unknown/); assert.deepEqual(ctx.tools, normal);
  await commands.supervisor('on'); assert.equal(ctx.model.id, 'lead/one');
  const call = input => events.tool_call({ toolName: 'Agent', input });
  assert.ok(call({ subagent_type: 'Reviewer' }).block);
  assert.ok(call({ subagent_type: 'Builder', model: 'x' }).block);
  const tool = { name: 'Agent', description: 'Types:\n- Builder: build\n- Reviewer: review\n- planner: plan\nNotes: x', parameters: { properties: { subagent_type: { type: 'string' }, run_in_background: {}, model: {} } } };
  const shown = events.context_with_system({ messages: [{ role: 'system', toolsAdded: [tool] }] }).messages[0].toolsAdded[0];
  assert.deepEqual(shown.parameters.properties.subagent_type.enum, ['Builder', 'Expert']); assert.doesNotMatch(shown.description, /Reviewer|planner/); assert.equal('model' in shown.parameters.properties, false);
  await commands.supervisor('on beta'); assert.equal(ctx.model.id, 'lead-two'); assert.equal(call({ subagent_type: 'Reviewer' }), undefined);
  await commands.supervisor('off'); assert.equal(ctx.model.id, 'other'); assert.deepEqual(ctx.tools, normal); assert.equal(ctx.thinking, 'medium');
});

test('provider role schema follows lead exclusions without stale role options', async () => {
  const profile = { leads: { opus: 'provider/first', fable: 'provider/second' }, roles: ['Explore', 'Worker'], excludeByLead: { opus: ['Explore'] } };
  const { events, commands } = fixture(profile);
  await commands.supervisor('on opus');
  const tool = { name: 'Agent', description: 'Roles include planner and Explore.\n- Explore: lookup\n- Worker: build\n- planner: plan', parameters: { properties: { subagent_type: { type: 'string', description: 'Choose planner or Explore', enum: ['planner', 'Explore', 'Worker'], default: 'planner', examples: ['planner'] } } } };
  const shown = () => events.context_with_system({ messages: [{ role: 'system', toolsAdded: [tool] }] }).messages[0].toolsAdded[0];
  assert.deepEqual(shown().parameters.properties.subagent_type, { type: 'string', enum: ['Worker'] });
  assert.doesNotMatch(JSON.stringify(shown()), /planner|Explore/i);
  assert.ok(events.tool_call({ toolName: 'Agent', input: { subagent_type: 'Explore' } }).block);
  await commands.supervisor('on fable');
  assert.deepEqual(shown().parameters.properties.subagent_type.enum, ['Explore', 'Worker']);
  assert.match(shown().description, /Explore: lookup/);
  assert.doesNotMatch(JSON.stringify(shown()), /planner/i);
  assert.equal(events.tool_call({ toolName: 'Agent', input: { subagent_type: 'Explore' } }), undefined);
  assert.equal(tool.parameters.properties.subagent_type.default, 'planner');
});

test('exact resume and escalation proof, normal policy opt in', async () => {
  const branch = [...attempt('good', 'Builder', 'worker'), ...attempt('old', 'Builder', 'other'), ...attempt('expert', 'Expert', 'expert')];
  const { events, commands } = fixture({ ...config, enforceInNormalMode: true }, branch);
  const call = input => events.tool_call({ toolName: 'Agent', input });
  assert.ok(call({ subagent_type: 'Builder', resume: 'old' }).block);
  assert.ok(call({ subagent_type: 'Reviewer', resume: 'good' }).block);
  assert.ok(call({ subagent_type: 'Builder', resume: 'good', model: 'override' }).block);
  const input = { subagent_type: 'Expert', prompt: 'Escalation: blocker | good | Investigate failed task -> Work remains stalled today\nCheck it.' };
  assert.equal(call(input), undefined);
  input.prompt = input.prompt.replace('good', 'old'); assert.ok(call(input).block);
  input.prompt = input.prompt.replace('old', 'good'); input.resume = 'expert'; assert.equal(call(input), undefined);
  events.tool_result({ toolName: 'Agent', input, toolCallId: 't', details: { agentId: 'e' } });
  assert.deepEqual(branch.at(-1).data, { agentId: 'e', toolCallId: 't', category: 'blocker', prior: 'good', reason: 'Investigate failed task -> Work remains stalled today' });
  await commands.supervisor('on beta'); input.prompt = 'Continue'; assert.ok(call(input).block);
});

test('parallel jobs, grouped notification, interruption, reload and restore', async () => {
  const { ctx, events, commands, branch } = fixture();
  await commands.supervise('--beta Implement and verify'); assert.equal(ctx.prompt, 'Implement and verify');
  const result = { toolName: 'get_subagent_result', input: { wait: true } }; events.tool_call(result); assert.equal(result.input.wait, false);
  for (const agentId of ['one', 'two']) events.message_end({ message: { role: 'toolResult', toolName: 'Agent', details: { agentId, status: 'background' } } });
  events.message_end({ message: { role: 'assistant', stopReason: 'stop' } }); await events.agent_settled({ aborted: false }); assert.match(ctx.status, /2 pending/);
  await commands.supervisor('on alpha');
  const completed = { role: 'toolResult', toolName: 'get_subagent_result', details: { agentId: 'one', status: 'completed' } };
  branch.push({ type: 'message', message: completed });
  const reloaded = fixture(config, branch); await reloaded.events.session_start({}); assert.match(reloaded.ctx.status, /1 pending/);
  reloaded.events.message_end({ message: { role: 'custom', customType: 'subagent-notification', details: { id: 'two' } } });
  await reloaded.events.agent_settled({ aborted: true }); assert.deepEqual(reloaded.ctx.tools, coordination);
  reloaded.events.message_end({ message: { role: 'assistant', stopReason: 'stop' } }); await reloaded.events.agent_settled({ aborted: false }); assert.deepEqual(reloaded.ctx.tools, normal); assert.equal(reloaded.ctx.model.id, 'other');
});

test('planning references load on demand and failures abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-test-'));
  try {
    const skillDir = join(dir, 'planning-skill'); mkdirSync(skillDir);
    const skill = join(skillDir, 'SKILL.md'), template = join(dir, 'template.md');
    writeFileSync(skill, '---\nname: planning-skill\n---\nSKILL BODY'); writeFileSync(template, 'TEMPLATE BODY');
    const { events, commands, ctx } = fixture({ planning: { skillFile: skill, templateFile: template } });
    await commands.supervisor('on');
    const request = content => ({ messages: [{ role: 'system', sections: {} }, { role: 'user', content }] });
    let shown = events.context_with_system(request('Plan the work')).messages[0].sections.planning_reference;
    assert.match(shown, /SKILL BODY/); assert.match(shown, /TEMPLATE BODY/);
    shown = events.context_with_system(request('<skill name="planning-skill" location="x">expanded</skill>')).messages[0].sections.planning_reference;
    assert.doesNotMatch(shown, /SKILL BODY/); assert.match(shown, /TEMPLATE BODY/);
    assert.equal(events.context_with_system(request('Build it')).messages[0].sections.planning_reference, undefined);
    rmSync(template); events.context_with_system(request('Plan it')); assert.equal(ctx.aborted, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('invalid profile keeps restored supervision guarded until explicitly switched off', async () => {
  const branch = [{ type: 'custom', customType: 'personal-supervisor', data: { mode: 'session', lead: 'alpha', previous: { provider: 'provider', id: 'other', thinking: 'medium', tools: normal } } }];
  const { ctx, events, commands, notices } = fixture({ leads: { bad: 'invalid' } }, branch);
  await events.session_start({}); assert.deepEqual(ctx.tools, coordination);
  assert.ok(events.tool_call({ toolName: 'read', input: {} }).block);
  await events.before_agent_start({ systemPromptOptions: { sections: {} } }); assert.equal(ctx.aborted, true);
  assert.match(notices.map(n => n[0]).join(' '), /configuration/i);
  await commands.supervisor('off'); assert.deepEqual(ctx.tools, normal);
  await commands.supervisor('on'); assert.deepEqual(ctx.tools, normal); assert.match(notices.at(-1)[0], /invalid supervisor configuration/i);
});

test('malformed role strings and case-insensitive exclusions are rejected without an allowlist', async () => {
  const { events, commands } = fixture({ leads: { alpha: 'provider/first' }, excludeByLead: { alpha: ['Explore'] } });
  await commands.supervisor('on alpha');
  for (const role of ['Plan ', 'Specialist ', '', '  ', 'explore', 'EXPLORE']) assert.ok(events.tool_call({ toolName: 'Agent', input: { subagent_type: role } }).block, role);
  assert.equal(events.tool_call({ toolName: 'Agent', input: { subagent_type: 'Custom' } }), undefined);
});

test('legacy lead strings resolve through aliases', async () => {
  const branch = [{ type: 'custom', customType: 'personal-supervisor', data: { mode: 'session', lead: 'Alpha', previous: { provider: 'provider', id: 'other', thinking: 'medium', tools: normal } } }];
  const { ctx, events } = fixture(config, branch); await events.session_start({}); assert.equal(ctx.model.id, 'lead/one'); assert.match(ctx.status, /lead\/one/);
});
