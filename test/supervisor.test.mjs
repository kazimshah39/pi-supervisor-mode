import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import supervisor, { registerSupervisor } from '../src/index.ts';

const coordination = ['Agent', 'get_subagent_result', 'steer_subagent'];
const normal = ['read', 'edit', 'bash', ...coordination];
const config = { leads: { alpha: 'provider/lead/one', beta: 'provider/lead-two' }, defaultLead: 'alpha', roles: ['Builder', 'Reviewer', 'Expert'], excludeByLead: { alpha: ['Reviewer'] }, blockedRoles: ['planner'], resumePins: { Builder: { model: 'provider/worker', thinking: 'high' } }, escalation: { role: 'Expert', categories: ['risk', 'blocker'], blockerCategory: 'blocker', priorRoles: ['Builder'] } };
function fixture(profile = config, branch = [], id = 'other', tools = normal, register = registerSupervisor) {
  const events = {}, commands = {}, notices = [], toolWrites = [], thinkingWrites = [];
  const builtins = ['read', 'bash', 'edit', 'write'];
  const registered = [...new Set([...normal, ...tools])].map(name => ({ name, exposure: 'direct', sourceInfo: { path: builtins.includes(name) ? `builtin:${name}` : name } }));
  const ctx = { model: { provider: 'provider', id }, modelRegistry: { find: (provider, id) => ({ provider, id }) }, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getBranch: () => branch, getLeafId: () => branch.length ? String(branch.length - 1) : null, getEntry: id => branch[Number(id)] && { ...branch[Number(id)], parentId: Number(id) ? String(Number(id) - 1) : null } }, tools: [...tools], thinking: 'medium', ui: { notify: (...args) => notices.push(args), setStatus: (_, value) => ctx.status = value }, abort: () => { ctx.aborted = true; } };
  register({ on: (name, fn) => events[name] = event => fn(event, ctx), registerCommand: (name, spec) => commands[name] = args => spec.handler(args, ctx), setModel: async model => { ctx.model = model; ctx.thinking = 'high'; return true; }, getActiveTools: () => ctx.tools, getAllTools: () => registered, getSettings: () => ctx.settings ?? {}, setActiveTools: tools => { toolWrites.push([...tools]); ctx.tools = [...tools]; }, getThinkingLevel: () => ctx.thinking, setThinkingLevel: level => { thinkingWrites.push(level); ctx.thinking = level; }, appendEntry: (customType, data) => branch.push({ type: 'custom', customType, data }), sendUserMessage: prompt => ctx.prompt = prompt }, profile);
  return { ctx, events, commands, notices, branch, toolWrites, thinkingWrites, registered };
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

test('configured lead thinking applies only while supervising and is restored', async () => {
  const profile = { toolMode: 'full', leads: { opus: 'provider/opus', other: 'provider/other-lead' }, leadThinkingLevels: { opus: 'high', other: 'low' }, defaultLead: 'opus' };
  const { ctx, events, commands, branch, thinkingWrites } = fixture(profile, [], 'opus');
  assert.equal(ctx.thinking, 'medium');
  await commands.supervisor('on');
  assert.equal(ctx.thinking, 'high');
  ctx.thinking = 'medium';
  await commands.supervisor('on');
  assert.equal(ctx.thinking, 'high');
  thinkingWrites.length = 0;
  await events.before_agent_start({ systemPromptOptions: { sections: {} } });
  assert.deepEqual(thinkingWrites, []);
  ctx.thinking = 'low';
  await events.before_agent_start({ systemPromptOptions: { sections: {} } });
  assert.equal(ctx.thinking, 'high');
  await commands.supervisor('on other');
  assert.equal(ctx.thinking, 'low');
  await commands.supervisor('on opus');
  assert.equal(ctx.thinking, 'high');
  const reloaded = fixture(profile, branch, 'opus');
  await reloaded.events.session_start({ reason: 'reload' });
  assert.equal(reloaded.ctx.thinking, 'high');
  reloaded.ctx.thinking = 'medium';
  await reloaded.events.session_tree({});
  assert.equal(reloaded.ctx.thinking, 'high');
  delete profile.leadThinkingLevels.opus;
  reloaded.ctx.thinking = 'low';
  await reloaded.events.session_start({ reason: 'reload' });
  assert.equal(reloaded.ctx.thinking, 'low');
  await reloaded.commands.supervisor('on');
  assert.equal(reloaded.ctx.thinking, 'low');
  await reloaded.commands.supervisor('off');
  assert.equal(reloaded.ctx.thinking, 'medium');
  profile.leadThinkingLevels.opus = 'high';
  const task = fixture(profile, [], 'opus');
  await task.commands.supervise('Do work');
  assert.equal(task.ctx.thinking, 'high');
  task.events.message_end({ message: { role: 'assistant', stopReason: 'stop' } });
  await task.events.agent_settled({ aborted: false });
  assert.equal(task.ctx.thinking, 'medium');
  const absent = fixture({ toolMode: 'full', leads: { opus: 'provider/opus' } }, [], 'opus');
  await absent.commands.supervisor('on opus');
  assert.equal(absent.ctx.thinking, 'medium');
  assert.deepEqual(absent.thinkingWrites, []);
  await absent.commands.supervisor('off');
  assert.deepEqual(absent.thinkingWrites, []);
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

const goalInputs = {
  goal_complete: { goal_id: 'test', summary: 'Verified' },
  goal_blocked: { goal_id: 'test', reason: 'External input', evidence: 'Three attempts', repeated_turns: 3 },
  goal_wait: { goal_id: 'test', reason: 'Awaiting event', resume_after_ms: 10000 },
};
const fullConfig = { ...config, toolMode: 'full', enforceInNormalMode: true };

test('full supervision leaves Pi tool selection, schema and arguments alone', async () => {
  const enabled = ['read', 'bash', 'codemode', 'Agent', 'get_subagent_result', ...Object.keys(goalInputs)];
  const { ctx, events, commands, branch, notices, toolWrites } = fixture(fullConfig, [], 'other', enabled);
  const launch = { subagent_type: 'planner', resume: 'other-id', model: 'custom', thinking: 'high', inherit_context: true, harness: 'custom', run_in_background: false };
  assert.ok(events.tool_call({ toolName: 'Agent', input: launch }).block, 'normal-mode routing still applies');
  await commands.supervisor('on'); // steer_subagent is explicitly not active.
  assert.match(ctx.status, /supervising session · FULL · 0 pending/);
  assert.deepEqual(ctx.tools, enabled);
  assert.equal(branch.at(-1).data.toolMode, 'full');
  assert.equal('tools' in branch.at(-1).data.previous, false);

  const calls = { ...goalInputs, read: { path: '/fixture' }, Agent: launch, get_subagent_result: { agent_id: 'other-id', wait: true } };
  for (const [toolName, input] of [...Object.entries(calls), ['Agent', { subagent_type: 'Expert', schedule: 'tomorrow', prompt: 'No required escalation header' }]]) {
    const saved = structuredClone(input);
    assert.equal(events.tool_call({ toolName, input: Object.freeze(input) }), undefined, toolName);
    assert.deepEqual(input, saved);
  }
  const escalationInput = { subagent_type: 'Expert', prompt: 'Escalation: risk | none | Check this exact assignment -> Existing policy could deny it\nDetails' };
  const activation = branch.at(-1);
  assert.equal(events.tool_result({ toolName: 'Agent', input: escalationInput, toolCallId: 'a', details: { agentId: 'result' } }), undefined);
  assert.equal(branch.at(-1), activation, 'optional escalation tracking still does not run routing policy');

  ctx.tools = [...ctx.tools.filter(t => t !== 'bash'), 'late_tool'];
  const systemPromptOptions = { sections: { goal: 'active goal' }, selectedTools: Object.freeze([...ctx.tools]), hiddenTools: ['codemode'] };
  await events.before_agent_start({ systemPromptOptions });
  assert.deepEqual(systemPromptOptions.selectedTools, ctx.tools);
  assert.deepEqual(systemPromptOptions.hiddenTools, ['codemode']);
  assert.equal(systemPromptOptions.sections.goal, 'active goal');
  assert.match(systemPromptOptions.sections.supervisor, /Prefer delegation.*work directly/);
  assert.doesNotMatch(systemPromptOptions.sections.supervisor, /coordination-only|delegate all|escalation:|never use|do not poll/i);
  const toolsAdded = Object.keys(calls).map(name => ({ name, description: `${name} example`, parameters: { properties: name === 'Agent' ? { subagent_type: { enum: ['planner', 'Expert'] }, run_in_background: {}, model: {}, schedule: {} } : { ...calls[name] } } }));
  const messages = [{ role: 'system', sections: { codemode: 'keep', mcp_servers: 'keep', goal: 'active' }, toolsAdded, toolsRemoved: [{ name: 'bash' }] }, { role: 'user', content: 'Do this' }];
  const original = structuredClone(messages);
  assert.equal(events.context_with_system({ messages }), undefined);
  assert.deepEqual(messages, original);
  const payload = { tools: toolsAdded, instructions: 'active goal' };
  const originalPayload = structuredClone(payload);
  assert.equal(events.before_provider_request?.({ payload }), undefined);
  assert.deepEqual(payload, originalPayload);

  await commands.supervisor('on beta'); assert.equal(ctx.model.id, 'lead-two');
  assert.equal(events.tool_call({ toolName: 'Agent', input: launch }), undefined);
  await commands.supervisor('status'); assert.match(notices.at(-1)[0], /supervising session · FULL · 0 pending/);
  await commands.supervisor('off');
  assert.deepEqual(branch.at(-1).data, { off: true });
  assert.equal(ctx.model.id, 'other'); assert.equal(ctx.thinking, 'medium');
  assert.deepEqual(ctx.tools, [...enabled.filter(t => t !== 'bash'), 'late_tool']);
  assert.deepEqual(toolWrites, []);
  assert.ok(events.tool_call({ toolName: 'Agent', input: launch }).block);
});

test('full instructions and planning are separate; absent full references do not enforce strict instructions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-full-'));
  try {
    const strict = join(dir, 'strict.md'), full = join(dir, 'full.md'), skill = join(dir, 'SKILL.md');
    writeFileSync(strict, 'Delegate all work. Never use execution tools.');
    writeFileSync(full, 'FULL WORKFLOW');
    writeFileSync(skill, '---\nname: test-planning\n---\nPLAN CONTENT');
    const profile = { ...fullConfig, instructionsFile: strict, fullInstructionsFile: full, planning: { skillFile: skill } };
    const { events, commands, ctx, notices } = fixture(profile);
    await commands.supervisor('on');
    const systemPromptOptions = { sections: {} };
    await events.before_agent_start({ systemPromptOptions });
    assert.match(systemPromptOptions.sections.supervisor, /FULL WORKFLOW/);
    assert.doesNotMatch(systemPromptOptions.sections.supervisor, /Delegate all|Never use/i);
    const system = { role: 'system', sections: { mcp_servers: 'MCP', codemode: 'Code Mode', goal: 'active' }, toolsAdded: [{ name: 'goal_wait' }], toolsRemoved: [{ name: 'disabled' }] };
    const messages = [system, { role: 'user', content: 'Plan it' }];
    const [shown] = events.context_with_system({ messages }).messages;
    assert.equal(shown.toolsAdded, system.toolsAdded);
    assert.equal(shown.toolsRemoved, system.toolsRemoved);
    assert.deepEqual(shown.sections, { ...system.sections, planning_reference: '<planning_reference>\nPLAN CONTENT\n</planning_reference>' });
    rmSync(skill);
    assert.equal(events.context_with_system({ messages }), undefined);
    assert.equal(ctx.aborted, undefined);
    assert.equal(notices.at(-1)[1], 'warning');

    rmSync(full);
    const restored = fixture(profile, ctx.sessionManager.getBranch());
    await restored.events.session_start({ reason: 'reload' });
    const fallback = { sections: {} };
    await restored.events.before_agent_start({ systemPromptOptions: fallback });
    assert.match(fallback.sections.supervisor, /work directly/);
    assert.doesNotMatch(fallback.sections.supervisor, /FULL WORKFLOW|Delegate all|Never use/i);
    assert.equal(restored.ctx.aborted, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('full task tracks observed work across reload and restores only model and thinking at settle', async () => {
  const enabled = ['read', ...Object.keys(goalInputs)];
  const { events, commands, ctx, branch, toolWrites } = fixture(fullConfig, [], 'other', enabled);
  await commands.supervise('--beta Check the goal');
  assert.equal(ctx.model.id, 'lead-two'); assert.equal(ctx.prompt, 'Check the goal');
  events.message_end({ message: { role: 'assistant', stopReason: 'toolUse' } });
  await events.agent_settled({ aborted: false });
  assert.match(ctx.status, /task · FULL · 0 pending/, 'a tool-only stop is not a final answer');
  for (const id of ['first', 'second']) {
    const details = { agentId: id, status: 'background' };
    const message = { role: 'toolResult', toolName: 'Agent', toolCallId: id, details };
    events.tool_execution_end({ toolName: 'Agent', toolCallId: id, result: { details } });
    branch.push({ type: 'message', message });
    events.message_end({ message });
  }
  events.message_end({ message: { role: 'assistant', stopReason: 'stop' } });
  await events.agent_settled({ aborted: false }); assert.match(ctx.status, /task · FULL · 2 pending/);
  const reloaded = fixture(fullConfig, branch, 'lead-two', [...enabled, 'dynamic_tool']);
  await reloaded.events.session_start({ reason: 'reload' });
  assert.match(reloaded.ctx.status, /task · FULL · 2 pending/);
  const nested = { parentToolCallId: 'root', toolCallId: 'root/1', toolName: 'Agent', result: { details: { agentId: 'nested', status: 'background' } } };
  assert.equal(reloaded.events.tool_execution_end(nested), undefined);
  assert.match(reloaded.ctx.status, /3 pending/);
  reloaded.events.message_end({ message: { role: 'custom', customType: 'subagent-notification', details: { id: 'first', others: [{ id: 'second' }, { id: 'nested' }] } } });
  reloaded.events.message_end({ message: { role: 'assistant', stopReason: 'stop' } });
  await reloaded.events.agent_settled({ aborted: true }); assert.match(reloaded.ctx.status, /0 pending/);
  reloaded.ctx.hasPendingMessages = () => true;
  await reloaded.events.agent_settled({ aborted: false }); assert.match(reloaded.ctx.status, /task · FULL/);
  reloaded.ctx.hasPendingMessages = () => false;
  await reloaded.events.agent_settled({ aborted: false });
  assert.equal(reloaded.ctx.status, undefined);
  assert.equal(reloaded.ctx.model.id, 'other'); assert.equal(reloaded.ctx.thinking, 'medium');
  assert.deepEqual(reloaded.ctx.tools, [...enabled, 'dynamic_tool']);
  assert.deepEqual([...toolWrites, ...reloaded.toolWrites], []);
  const off = fixture(fullConfig, branch, 'other', ['read']);
  await off.events.session_start({ reason: 'resume' });
  assert.equal(off.ctx.status, undefined); assert.deepEqual(off.toolWrites, []);
});

test('full mode replays nested and direct updates in execution order without reviving completed agents', async () => {
  const { events, commands, ctx, branch } = fixture(fullConfig);
  await commands.supervisor('on');
  const execution = (toolName, toolCallId, agentId, status, isError = false) => ({ toolName, toolCallId, parentToolCallId: toolCallId.includes('/') ? 'root' : undefined, isError, result: { details: { agentId, status, description: agentId } } });
  const finish = (event, target = events) => assert.equal(target.tool_execution_end(event), undefined);
  const restore = async () => {
    const reopened = fixture(fullConfig, structuredClone(branch));
    await reopened.events.session_start({ reason: 'reload' });
    return reopened;
  };
  const say = event => {
    const message = { role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName, details: event.result.details, isError: event.isError };
    events.message_end({ message });
    branch.push({ type: 'message', message });
  };
  finish(execution('Agent', 'root/1', 'keep', 'background'));
  finish(execution('Agent', 'root/2', 'nested-finished', 'background'));
  finish(execution('get_subagent_result', 'root/3', 'nested-finished', 'running'));
  finish(execution('get_subagent_result', 'root/4', 'nested-finished', 'completed'));
  finish(execution('get_subagent_result', 'root/5', 'keep', 'completed', true));
  finish(execution('Agent', 'root/6', 'never-started', 'background', true));
  const direct = execution('Agent', 'direct', 'direct-finished', 'background');
  finish(direct);
  finish(execution('get_subagent_result', 'root/7', 'direct-finished', 'completed'));
  say(direct); // Pi emits direct messages after parallel tool calls have all finished.
  finish(execution('Agent', 'root/8', 'notice-finished', 'background'));
  const notice = { role: 'custom', customType: 'subagent-notification', details: { id: 'notice-finished' } };
  events.message_end({ message: notice });
  branch.push({ type: 'custom_message', customType: notice.customType, details: notice.details });
  assert.match(ctx.status, /1 pending/);
  let reopened = await restore();
  await reopened.commands.supervisor('status');
  assert.match(reopened.notices.at(-1)[0], /1 pending\nkeep: keep$/);

  await commands.supervisor('on beta'); // A lead switch snapshots only what is still pending.
  reopened = await restore();
  assert.match(reopened.ctx.status, /lead-two.*1 pending/);
  const complete = execution('get_subagent_result', 'after-switch', 'keep', 'completed');
  finish(complete);
  say(complete);
  assert.match((await restore()).ctx.status, /0 pending/);
});

test('full mode honors persisted subagent settlement without suppressing a later resume', async () => {
  const { commands, events, ctx, branch } = fixture(fullConfig);
  await commands.supervisor('on');
  const launch = toolCallId => ({ toolName: 'Agent', parentToolCallId: 'root', toolCallId, result: { details: { agentId: 'same', status: 'background' } } });
  const record = status => branch.push({ type: 'custom', customType: 'subagents:record', data: { id: 'same', status } });
  const reopenCount = async count => {
    const reopened = fixture(fullConfig, structuredClone(branch));
    await reopened.events.session_start({ reason: 'reload' });
    assert.match(reopened.ctx.status, new RegExp(`${count} pending`));
  };
  const first = launch('root/1');
  events.tool_execution_start(first);
  record('completed'); // Agent can finish before its own background acknowledgment.
  events.tool_execution_end(first);
  assert.match(ctx.status, /0 pending/);
  await reopenCount(0);

  const resumed = launch('root/2');
  events.tool_execution_start(resumed);
  record('running');
  events.tool_execution_end(resumed);
  assert.match(ctx.status, /1 pending/);
  await reopenCount(1);
  record('stopped'); // No notification was delivered before reload or lead switch.
  await reopenCount(0);
  await commands.supervisor('on beta');
  assert.match(ctx.status, /lead-two.*0 pending/);
  await reopenCount(0);
});

test('strict mode neither journals execution results nor changes its transcript replay', async () => {
  const { commands, events, ctx, branch } = fixture({ ...config, toolMode: 'strict' });
  await commands.supervisor('on');
  const details = { agentId: 'strict-agent', status: 'background' };
  const event = { toolName: 'Agent', toolCallId: 'r/1', parentToolCallId: 'r', result: { details } };
  const size = branch.length;
  events.tool_execution_start(event);
  events.tool_execution_end(event);
  assert.equal(branch.length, size);
  assert.match(ctx.status, /0 pending/);
  const message = { role: 'toolResult', toolName: 'Agent', toolCallId: 'direct', details };
  events.message_end({ message });
  branch.push({ type: 'message', message });
  const reopened = fixture(config, branch);
  await reopened.events.session_start({ reason: 'reload' });
  assert.match(reopened.ctx.status, /1 pending/);
});

test('strict tree exit restores destination model and thinking, or the saved selection for an ancestor', async () => {
  const profile = { leads: { opus: 'provider/opus' }, defaultLead: 'opus', leadThinkingLevels: { opus: 'high' } };
  for (const recorded of [true, false]) {
    const branch = recorded ? [
      { type: 'model_change', provider: 'provider', modelId: 'destination' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      { type: 'custom', customType: 'personal-supervisor', data: { restoredTools: normal } },
    ] : [];
    const { ctx, events, commands } = fixture(profile, branch, 'original');
    await commands.supervisor('on');
    assert.equal(ctx.model.id, 'opus');
    assert.equal(ctx.thinking, 'high');
    assert.deepEqual(ctx.tools, coordination);
    branch.pop(); // Navigate back to the normal branch.
    await events.session_tree({});
    assert.equal(ctx.model.id, recorded ? 'destination' : 'original');
    assert.equal(ctx.thinking, 'medium');
    assert.deepEqual(ctx.tools, normal);
    assert.equal(ctx.status, undefined);
  }
});

test('tree switches between full and normal branches without restoring an old tool selection', async () => {
  const { ctx, events, commands, branch, toolWrites } = fixture(fullConfig);
  await commands.supervisor('on');
  const saved = branch.pop();
  ctx.tools = ['read', 'new_dynamic_tool']; // Pi has already replayed the destination loadout.
  await events.session_tree({});
  assert.equal(ctx.status, undefined);
  assert.equal(ctx.model.id, 'other'); assert.equal(ctx.thinking, 'medium');
  branch.push(saved);
  ctx.tools = ['bash', 'goal_complete'];
  await events.session_tree({});
  assert.match(ctx.status, /session · FULL/); assert.equal(ctx.model.id, 'lead/one');
  assert.deepEqual(ctx.tools, ['bash', 'goal_complete']);
  assert.deepEqual(toolWrites, []);
});

const legacy = (tools = normal) => ({ type: 'custom', customType: 'personal-supervisor', data: {
  mode: 'session', lead: 'fable', previous: { provider: 'ai', id: 'Opus', thinking: 'high', tools },
} });
const fableProfile = { ...fullConfig, leads: { ...config.leads, fable: 'ai/Fable' } };
const migratedNotice = /switched to FULL tool mode/;

test('legacy sessions adopt full on reload, resume and fork without replacing Pi’s normal loadout', async () => {
  for (const reason of ['reload', 'resume', 'fork']) {
    const enabled = ['read', ...Object.keys(goalInputs), 'new_dynamic_tool'];
    const branch = [legacy([...normal, 'stale_tool']), { type: 'message', message: { role: 'toolResult', toolName: 'Agent', toolCallId: 't', details: { agentId: 'keep', status: 'background' } } }];
    const { ctx, events, commands, toolWrites, notices } = fixture(fableProfile, branch, 'Opus', enabled);
    await events.session_start({ reason });
    assert.equal(ctx.model.id, 'Fable');
    assert.equal(ctx.status, 'ai/Fable supervising session · FULL · 1 pending');
    assert.deepEqual(branch.at(-1).data.previous, { provider: 'ai', id: 'Opus', thinking: 'high' });
    assert.deepEqual(branch.at(-1).data.outstanding, [['keep', 'agent']]);
    const migrated = branch.at(-1);
    await events.session_start({ reason });
    assert.equal(branch.at(-1), migrated);
    assert.equal(notices.filter(n => migratedNotice.test(n[0])).length, 1);
    await commands.supervisor('status');
    assert.equal(notices.at(-1)[0], `${ctx.status}\nkeep: agent`);
    for (const [toolName, input] of Object.entries(goalInputs)) assert.equal(events.tool_call({ toolName, input }), undefined);
    await commands.supervisor('off');
    assert.deepEqual(ctx.model, { provider: 'ai', id: 'Opus' });
    assert.equal(ctx.thinking, 'high');
    assert.deepEqual(ctx.tools, enabled);
    assert.deepEqual(toolWrites, []);
  }
});

test('markerless CLI upgrade restores only permitted saved default built-ins', async () => {
  const goalTools = Object.keys(goalInputs);
  const active = [...coordination, 'SubagentWorkflow', ...goalTools, 'new_extension'];
  const saved = [...normal, 'write', ...goalTools, 'inactive_extension', 'unregistered'];
  const oldArgv = process.argv;
  const dir = getPackageDir();
  const cli = join(dir, JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).bin.pi);
  const system = (added, removed = []) => ({ type: 'message', message: { role: 'system', toolsAdded: added.map(name => ({ name })), toolsRemoved: removed.map(name => ({ name })) } });
  const before = fixture({ ...fableProfile, toolMode: 'strict' }, [legacy(saved)]);
  await before.events.session_start({ reason: 'startup' });
  assert.deepEqual(before.ctx.tools, coordination);
  before.events.session_shutdown({ reason: 'reload' });
  const marked = structuredClone(before.branch);
  before.ctx.tools = active;
  before.events.session_shutdown({ reason: 'reload' });
  const strictTranscript = [system(normal), legacy(saved), system([], ['read', 'edit', 'bash'])];
  const checks = [
    { branch: [legacy(saved)], builtins: ['read', 'edit', 'bash', 'write'] },
    { branch: [{ ...legacy(saved), data: { ...legacy(saved).data, toolMode: 'strict' } }], settings: ['read', 'bash'], flags: ['--tools', '-bash'], builtins: ['read'] },
    { branch: strictTranscript, settings: ['-bash', '-write'], builtins: ['read', 'edit'] },
    { branch: marked, settings: ['read'], builtins: ['read'] },
    { flags: ['--exclude-tools', 'edit'], excluded: 'edit', hideWrite: true, builtins: ['read', 'bash'] },
    { flags: ['--no-builtin-tools'], builtins: [] },
    { flags: ['--no-tools'], builtins: [] },
    { flags: ['--tools', 'Agent,read'], builtins: [] },
    { settings: [], builtins: [] },
    { host: 'sdk.mjs', builtins: [] },
    { host: 'sdk.mjs', branch: marked, active: coordination, builtins: [] },
    { reason: 'resume', branch: marked, builtins: [] },
    { branch: before.branch, builtins: [] }, // A negative marker takes precedence.
    { branch: [...strictTranscript, system(['read'])], builtins: [] },
    { active: [...active, 'read'], builtins: [] }, // Pi already has a non-strict loadout.
  ];
  try {
    for (const check of checks) {
      process.argv = ['node', check.host ?? cli, ...(check.flags ?? [])];
      const tools = check.active ?? active;
      const reopened = fixture(fableProfile, structuredClone(check.branch ?? [legacy(saved)]), 'Fable', tools);
      reopened.ctx.settings = { defaultTools: check.settings };
      reopened.registered.push({ name: 'inactive_extension', exposure: 'direct', sourceInfo: { path: 'inactive_extension' } });
      reopened.registered.push({ name: 'write', exposure: check.hideWrite ? 'hidden' : 'direct', sourceInfo: { path: 'builtin:write' } });
      if (check.excluded) reopened.registered.splice(reopened.registered.findIndex(t => t.name === check.excluded), 1);
      await reopened.events.session_start({ reason: check.reason ?? 'reload' });
      assert.deepEqual(reopened.ctx.tools, [...tools, ...check.builtins], JSON.stringify(check));
      assert.match(reopened.ctx.status, / · FULL · /);
      const sdk = fixture(fableProfile, structuredClone(reopened.branch), 'Fable', coordination);
      process.argv = ['node', 'sdk.mjs'];
      await sdk.events.session_start({ reason: 'reload' });
      assert.deepEqual(sdk.toolWrites, [], 'a migrated snapshot is not SDK reload permission');
      await reopened.commands.supervisor('off');
      assert.deepEqual(reopened.ctx.tools, [...tools, ...check.builtins]);
      assert.equal(reopened.ctx.model.id, 'Opus');
      assert.equal(reopened.ctx.thinking, 'high');
    }
  } finally { process.argv = oldArgv; }
});

test('legacy tree migration repairs the strict loadout but never restores hidden or unavailable tools', async () => {
  const enabled = [...normal, ...Object.keys(goalInputs)];
  const state = legacy([...enabled, 'not_registered', 'hidden']);
  const { ctx, events, commands, branch, toolWrites, notices, registered } = fixture(fableProfile, [], 'Opus', coordination);
  registered.push(...Object.keys(goalInputs).map(name => ({ name, exposure: 'direct', sourceInfo: { path: name } })), { name: 'hidden', exposure: 'hidden', sourceInfo: { path: 'hidden' } });
  branch.push(state);
  await events.session_tree({});
  assert.equal(ctx.status, 'ai/Fable supervising session · FULL · 0 pending');
  assert.deepEqual(toolWrites, [enabled]);
  assert.equal(branch.at(-1).data.toolMode, 'full');
  ctx.tools = [...coordination]; // A tree revisit before Pi records the full tool delta.
  await events.session_tree({});
  assert.deepEqual(ctx.tools, enabled);
  assert.equal(notices.filter(n => migratedNotice.test(n[0])).length, 1);
  await commands.supervisor('off');
  assert.deepEqual(ctx.tools, enabled);
  assert.deepEqual(ctx.model, { provider: 'ai', id: 'Opus' });
  assert.equal(ctx.thinking, 'high');
  ctx.tools = [...coordination];
  await events.session_tree({});
  assert.equal(ctx.status, undefined);
  assert.deepEqual(ctx.tools, enabled, 'off remains off without leaving a stale strict set');
});

test('full sessions adopt the strict default and preserve nested pending work and the normal tools', async () => {
  const enabled = ['read', 'Agent', 'goal_wait'];
  const first = fixture(fullConfig, [], 'other', enabled);
  await first.commands.supervise('Finish the task');
  first.events.tool_execution_end({ toolName: 'Agent', toolCallId: 'root/1', parentToolCallId: 'root', result: { details: { agentId: 'keep', status: 'background' } } });
  const reopened = fixture(config, first.branch, 'lead/one', enabled);
  const { ctx, branch, events, commands, notices } = reopened;
  await events.session_start({ reason: 'reload' });
  assert.match(notices.at(-1)[0], /switched to STRICT tool mode/);
  assert.equal(ctx.status, 'provider/lead/one supervising task · STRICT · 1 pending');
  assert.equal(branch.at(-1).data.toolMode, 'strict');
  assert.deepEqual(branch.at(-1).data.previous.tools, enabled);
  assert.deepEqual(ctx.tools, ['Agent']);
  await commands.supervisor('status');
  assert.equal(notices.at(-1)[0], `${ctx.status}\nkeep: agent`);
  assert.ok(events.tool_call({ toolName: 'read', input: {} }).block);
  events.message_end({ message: { role: 'assistant', stopReason: 'stop' } });
  await events.agent_settled({ aborted: false });
  assert.match(ctx.status, /STRICT · 1 pending/);
  events.message_end({ message: { role: 'custom', customType: 'subagent-notification', details: { id: 'keep' } } });
  await events.agent_settled({ aborted: false });
  assert.equal(ctx.status, undefined);
  assert.deepEqual(ctx.tools, enabled);
  assert.equal(ctx.model.id, 'other');
  assert.equal(ctx.thinking, 'medium');
});

test('on while active switches to current config, with or without a different lead', async () => {
  const profile = { ...config, toolMode: 'strict' };
  const { ctx, branch, commands } = fixture(profile);
  await commands.supervisor('on');
  profile.toolMode = 'full';
  await commands.supervisor('on');
  assert.equal(ctx.status, 'provider/lead/one supervising session · FULL · 0 pending');
  assert.deepEqual(ctx.tools, normal);
  profile.toolMode = 'strict';
  await commands.supervisor('on beta');
  assert.equal(ctx.status, 'provider/lead-two supervising session · STRICT · 0 pending');
  assert.equal(branch.at(-1).data.toolMode, 'strict');
  assert.deepEqual(ctx.tools, coordination);
  await commands.supervisor('off');
  assert.deepEqual(ctx.tools, normal);
  assert.equal(ctx.model.id, 'other');
  assert.equal(ctx.thinking, 'medium');
});

test('missing, invalid or corrupt config cannot restore full access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-corrupt-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const { branch, commands } = fixture({ toolMode: 'full' });
    await commands.supervisor('on');
    function assertGuarded(reopened) {
      assert.deepEqual(reopened.ctx.tools, ['Agent']);
      assert.match(reopened.ctx.status, / · STRICT · /);
      assert.ok(reopened.events.tool_call({ toolName: 'goal_wait', input: goalInputs.goal_wait }).block);
      assert.ok(reopened.events.tool_call({ toolName: 'get_subagent_result', input: { wait: true } }).block);
    }
    for (const file of [undefined, '{broken', '{"toolMode":"yolo"}', '{"toolMode":"full","leads":{"alpha":null}}']) {
      if (file) writeFileSync(join(dir, 'supervisor-mode.json'), file);
      const reopened = fixture({}, [...branch], 'other', ['read', 'goal_wait', 'Agent'], supervisor);
      await reopened.events.session_start({ reason: 'reload' });
      assertGuarded(reopened);
      const systemPromptOptions = { sections: {}, selectedTools: reopened.ctx.tools };
      await reopened.events.before_agent_start({ systemPromptOptions });
      assert.deepEqual(systemPromptOptions.selectedTools, ['Agent']);
      assert.equal(!!reopened.ctx.aborted, !!file);
      const strict = fixture({}, [legacy()], 'Opus', coordination, supervisor);
      await strict.events.session_start({ reason: 'reload' });
      assert.match(strict.ctx.status, / · STRICT · /);
      assert.deepEqual(strict.ctx.tools, coordination);
      assert.equal(strict.branch.length, 1);
      const optInAgain = fixture(fullConfig, structuredClone(reopened.branch), 'other', ['Agent']);
      optInAgain.registered.push({ name: 'goal_wait', exposure: 'direct', sourceInfo: { path: 'goal_wait' } });
      await optInAgain.events.session_start({ reason: 'reload' });
      assert.match(optInAgain.ctx.status, / · FULL · /);
      assert.deepEqual(optInAgain.ctx.tools, ['Agent'], 'SDK reload cannot verify that the old tools are still permitted');
      await reopened.commands.supervisor('off');
      assert.deepEqual(reopened.ctx.tools, ['read', 'goal_wait', 'Agent']);
    }
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
