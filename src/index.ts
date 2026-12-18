import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { loadConfig, parseConfig } from './config.ts';
import type { Config } from './config.ts';
import { allowedRole, escalation, routingError } from './routing.ts';

const KEY = 'personal-supervisor';
const TOOLS = ['Agent', 'get_subagent_result', 'steer_subagent'];
const BUILTIN = 'You are a coordination-only supervisor. Delegate all execution. Own the approach, decisions, planning and acceptance. Launch independent ready work in parallel using background agents; do not poll. Review evidence, then report results and gaps. Never use execution tools directly.';
type Snapshot = { mode: 'task' | 'session'; lead: string; outstanding?: [string, string][]; previous: { provider: string; id: string; thinking: ReturnType<ExtensionAPI['getThinkingLevel']>; tools: string[] } };
type Notification = { id: string; others?: Notification[] };
type Result = { agentId?: string; description?: string; status?: string };

export function registerSupervisor(pi: ExtensionAPI, supplied: Config) {
  initialize(pi, supplied);
}

function initialize(pi: ExtensionAPI, supplied: Config, loadError?: unknown) {
  let config: Config = {};
  let configError = loadError;
  if (!configError) {
    try { config = parseConfig(supplied); } catch (error) { configError = error; }
  }
  let state: Snapshot | undefined;
  let contract = '';
  let finalAnswer = false;
  const pending = new Map<string, string>();
  const modelFor = (lead: string) => config.leads?.[lead.toLowerCase()];
  function target(lead: string) {
    const value = modelFor(lead);
    if (!value) return;
    const slash = value.indexOf('/');
    return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
  }
  function status(ctx: ExtensionContext) {
    const model = state && (target(state.lead) ?? { provider: state.previous.provider, id: state.previous.id });
    ctx.ui.setStatus(KEY, state && model ? `${model.provider}/${model.id} · SUPERVISOR (${state.mode}) · ${pending.size} pending` : undefined);
  }
  function report(ctx: ExtensionContext) {
    ctx.ui.notify(state ? [`${target(state.lead) ? modelFor(state.lead) : state.previous.provider + '/' + state.previous.id} supervising ${state.mode} · ${pending.size} pending`, ...[...pending].map(([id, title]) => `${id}: ${title}`)].join('\n') : 'Supervisor off', 'info');
  }
  async function select(ctx: ExtensionContext, provider: string, id: string) {
    if (ctx.model?.provider === provider && ctx.model.id === id) return true;
    const model = ctx.modelRegistry.find(provider, id);
    if (model && await pi.setModel(model)) return true;
    ctx.ui.notify(`Cannot select ${provider}/${id}. Check the model configuration.`, 'error');
    return false;
  }
  function readContract() {
    const policy = config.escalation;
    return BUILTIN + (policy ? `\nFor ${policy.role}, every launch and resume requires first line Escalation: CATEGORY | PRIOR | ACTION -> RISK, followed by the brief. Categories: ${policy.categories.join(', ')}. PRIOR is none or an eligible earlier agent ID on this branch${policy.blockerCategory ? `; ${policy.blockerCategory} requires a prior blocker` : ''}.` : '') + (config.instructionsFile ? '\n' + readFileSync(config.instructionsFile, 'utf8') : '');
  }
  function planning(prompt: string) {
    if (!config.planning) return;
    const skillName = basename(dirname(config.planning.skillFile));
    if (!/\b(?:plan(?:ning)?|tasks\.md|implementation checklist)\b/i.test(prompt) && !prompt.includes(skillName)) return;
    const expanded = basename(config.planning.skillFile) === 'SKILL.md' && prompt.startsWith(`<skill name="${skillName}" `);
    const skill = expanded ? '' : readFileSync(config.planning.skillFile, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    return skill + (config.planning.templateFile ? '\n' + readFileSync(config.planning.templateFile, 'utf8') : '');
  }
  async function activate(ctx: ExtensionContext, mode: Snapshot['mode'], choice?: string) {
    if (!ctx.isIdle() || ctx.hasPendingMessages() || state || !ctx.model) { ctx.ui.notify('Start from an idle normal session.', 'warning'); return false; }
    const tools = pi.getActiveTools();
    if (!TOOLS.every(name => tools.includes(name))) { ctx.ui.notify('Enable the subagent coordination tools and /reload first.', 'error'); return false; }
    const active = `${ctx.model.provider}/${ctx.model.id}`;
    const alias = choice ?? Object.keys(config.leads ?? {}).find(key => config.leads?.[key] === active) ?? config.defaultLead;
    if (choice && !modelFor(choice)) { ctx.ui.notify(`Unknown supervisor alias: ${choice}`, 'error'); return false; }
    if (configError) { ctx.ui.notify(`Invalid supervisor configuration: ${String(configError)}. Fix it and reload; use /supervisor off to exit an active supervisor.`, 'error'); return false; }
    try { contract = readContract(); } catch (error) { ctx.ui.notify(`Cannot load supervisor instructions: ${String(error)}`, 'error'); return false; }
    const previous = { provider: ctx.model.provider, id: ctx.model.id, thinking: pi.getThinkingLevel(), tools: [...tools] };
    const selected = alias && target(alias);
    if (selected && !await select(ctx, selected.provider, selected.id)) return false;
    state = { mode, lead: alias ?? '', previous };
    pi.setActiveTools(TOOLS); pi.appendEntry(KEY, state); status(ctx); return true;
  }
  async function deactivate(ctx: ExtensionContext) {
    if (!state) return;
    const { previous } = state;
    if (!await select(ctx, previous.provider, previous.id)) return;
    pi.setThinkingLevel(previous.thinking); pi.setActiveTools([]); pi.setActiveTools(previous.tools);
    state = undefined; pending.clear(); pi.appendEntry(KEY, { restoredTools: previous.tools }); status(ctx);
  }
  function observe(tool: string, result?: Result) {
    if (!result?.agentId || !result.status) return;
    if (tool === 'Agent' && result.status === 'background') pending.set(result.agentId, result.description ?? 'agent');
    else if ((tool === 'Agent' || tool === 'get_subagent_result') && !['running', 'queued'].includes(result.status)) pending.delete(result.agentId);
  }
  function received(details?: Notification) { if (details) for (const notice of [details, ...(details.others ?? [])]) pending.delete(notice.id); }
  async function restore(ctx: ExtensionContext) {
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findLastIndex(e => e.type === 'custom' && e.customType === KEY);
    const entry = branch[index];
    if (state && entry?.type !== 'custom') pi.setActiveTools(state.previous.tools);
    pending.clear(); state = undefined;
    if (entry?.type === 'custom') {
      const saved = entry.data as Snapshot | { restoredTools: string[] };
      const tail = branch.slice(index + 1);
      if ('restoredTools' in saved) { if (!tail.some(e => e.type === 'message' && e.message.role === 'system')) pi.setActiveTools(saved.restoredTools); }
      else {
        state = saved;
        for (const [id, title] of saved.outstanding ?? []) pending.set(id, title);
        pi.setActiveTools(TOOLS);
        try { if (configError) throw configError; contract = readContract(); } catch (error) { contract = ''; ctx.ui.notify(`Supervisor configuration unavailable: ${String(error)}. Fix it and reload, or use /supervisor off to restore normal tools.`, 'error'); }
        const selected = saved.lead ? target(saved.lead) : { provider: saved.previous.provider, id: saved.previous.id };
        if (selected) await select(ctx, selected.provider, selected.id);
        else ctx.ui.notify(`Unknown saved supervisor alias: ${saved.lead}`, 'error');
        for (const e of tail) {
          if (e.type === 'message' && e.message.role === 'toolResult') observe(e.message.toolName, e.message.details as Result);
          if (e.type === 'custom_message' && e.customType === 'subagent-notification') received(e.details as Notification);
        }
      }
    }
    status(ctx);
  }
  pi.on('session_start', (_, ctx) => restore(ctx));
  pi.on('session_tree', (_, ctx) => restore(ctx));
  pi.on('before_agent_start', async (event, ctx) => {
    if (!state) return;
    finalAnswer = false;
    const selected = state.lead ? target(state.lead) : { provider: state.previous.provider, id: state.previous.id };
    if (!contract || !selected || !await select(ctx, selected.provider, selected.id)) { ctx.ui.notify('Supervisor configuration or model unavailable.', 'error'); ctx.abort(); return; }
    event.systemPromptOptions.sections.supervisor = contract;
    event.systemPromptOptions.selectedTools = [...TOOLS];
  });
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (!state) return;
    const user = messages.findLast(m => m.role === 'user');
    const prompt = typeof user?.content === 'string' ? user.content : user?.content.map(c => c.type === 'text' ? c.text : '').join(' ') ?? '';
    let reference: string | undefined;
    try { reference = planning(prompt); } catch (error) { ctx.ui.notify(`Cannot load planning reference: ${String(error)}`, 'error'); ctx.abort(); }
    const lastSystem = messages.findLastIndex(m => m.role === 'system');
    return { messages: messages.map((m, i) => {
      if (m.role !== 'system') return m;
      const { mcp_servers, codemode, ...sections } = m.sections ?? {};
      if (reference && i === lastSystem) sections.planning_reference = '<planning_reference>\nThe supervisor contract governs delegation.\n' + reference + '\n</planning_reference>';
      return { ...m, sections, toolsAdded: m.toolsAdded?.filter(t => TOOLS.includes(t.name)).map(tool => {
        if (tool.name !== 'Agent' && tool.name !== 'get_subagent_result') return tool;
        const schema = tool.parameters as { properties?: Record<string, unknown> };
        if (!schema?.properties) return tool;
        const properties = { ...schema.properties };
        if (tool.name === 'Agent') {
          for (const key of ['run_in_background', 'model', 'thinking', 'schedule', 'inherit_context', 'harness']) delete properties[key];
          const original = properties.subagent_type as { enum?: unknown[] } | undefined;
          const roles = config.roles ?? original?.enum?.filter((r): r is string => typeof r === 'string');
          if (original) properties.subagent_type = roles
            ? { type: 'string', enum: roles.filter(r => allowedRole(r, config, state?.lead.toLowerCase())) }
            : { type: 'string', description: 'Use an installed role allowed by the supervisor policy.' };
          if (properties.resume) properties.resume = { type: 'string', description: 'Resume an agent by exact ID in the background.' };
          const denied = new Set(['plan', 'planner', ...(config.blockedRoles ?? []), ...(config.excludeByLead?.[state?.lead.toLowerCase() ?? ''] ?? []), ...(original?.enum?.filter((r): r is string => typeof r === 'string' && !allowedRole(r, config, state?.lead.toLowerCase())) ?? [])]);
          const description = tool.description.split('\nNotes:')[0].split('\n').filter(line => {
            const match = /^\s*-\s+([^:]+):/.exec(line);
            if (match && !allowedRole(match[1].trim(), config, state?.lead.toLowerCase())) return false;
            return ![...denied].some(role => new RegExp(`(^|[^\\w-])${role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`, 'i').test(line));
          }).join('\n');
          return { ...tool, parameters: { ...schema, properties }, description: description + '\nLaunch independent jobs together; all launches and resumes run in background. Do not poll.' };
        }
        delete properties.wait;
        return { ...tool, parameters: { ...schema, properties }, description: 'Read a finished agent report when its notification lacks evidence. Do not poll.' };
      }), toolsRemoved: m.toolsRemoved?.filter(t => TOOLS.includes(t.name)) };
    }) };
  });
  pi.on('tool_call', (event, ctx) => {
    const args = event.input as Record<string, unknown>;
    if (event.toolName === 'Agent' && (state || config.enforceInNormalMode)) {
      const reason = routingError(args, ctx, config, state?.lead.toLowerCase());
      if (reason) return { block: true, reason };
      if (args.resume && (args.model || args.thinking || args.schedule || args.inherit_context || args.harness)) return { block: true, reason: 'Resume with the recorded role and settings only.' };
    }
    if (!state) return;
    if (!contract || (state.lead && !target(state.lead))) return { block: true, reason: 'Supervisor configuration is unavailable.' };
    if (!TOOLS.includes(event.toolName)) return { block: true, reason: 'Supervisor must delegate execution.' };
    if (event.toolName === 'get_subagent_result') { args.wait = false; return; }
    if (event.toolName !== 'Agent') return;
    if (args.model || args.thinking || args.schedule || args.inherit_context || args.harness) return { block: true, reason: 'Use an immediate role with pinned settings and a fresh brief.' };
    args.run_in_background = true;
  });
  pi.on('tool_result', event => {
    if ((!state && !config.enforceInNormalMode) || event.toolName !== 'Agent' || event.isError) return;
    const result = event.details as Result | undefined;
    const info = escalation(event.input.prompt, config.escalation);
    if (result?.agentId && info && String(event.input.subagent_type).toLowerCase() === config.escalation?.role.toLowerCase()) pi.appendEntry('personal-escalation', { agentId: result.agentId, toolCallId: event.toolCallId, ...info });
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (!state) return;
    if (message.role === 'assistant') finalAnswer = message.stopReason === 'stop';
    const count = pending.size;
    if (message.role === 'toolResult') observe(message.toolName, message.details as Result);
    if (message.role === 'custom' && message.customType === 'subagent-notification') received(message.details as Notification);
    if (count !== pending.size) status(ctx);
  });
  pi.on('agent_settled', async ({ aborted }, ctx) => { if (state?.mode === 'task' && !aborted && finalAnswer && !pending.size && !ctx.hasPendingMessages()) await deactivate(ctx); });
  pi.registerCommand('supervisor', { description: 'Coordinate only: /supervisor on [alias] | status | off', async handler(args, ctx) {
    const input = args.trim().toLowerCase();
    if (!input || input === 'status') return report(ctx);
    if (input === 'off') { if (!ctx.isIdle()) return ctx.ui.notify('Wait for the current turn or interrupt it first.', 'warning'); if (pending.size) ctx.ui.notify('Outstanding agents are not cancelled.', 'warning'); await deactivate(ctx); return report(ctx); }
    const match = /^on(?:\s+(\S+))?$/.exec(input);
    if (!match) return ctx.ui.notify('Use /supervisor on [alias], status or off.', 'warning');
    if (configError) return ctx.ui.notify(`Invalid supervisor configuration: ${String(configError)}. Fix it and reload; use /supervisor off to exit an active supervisor.`, 'error');
    if (match[1] && !modelFor(match[1])) return ctx.ui.notify(`Unknown supervisor alias: ${match[1]}`, 'error');
    if (!state) { if (await activate(ctx, 'session', match[1])) report(ctx); return; }
    if (match[1] && match[1] !== state.lead.toLowerCase()) {
      if (!ctx.isIdle()) return ctx.ui.notify('Wait for this turn or interrupt it before changing supervisors.', 'warning');
      const selected = target(match[1])!;
      if (!await select(ctx, selected.provider, selected.id)) return;
      state = { ...state, lead: match[1], outstanding: [...pending] }; pi.appendEntry(KEY, state); status(ctx);
    }
    report(ctx);
  } });
  pi.registerCommand('supervise', { description: 'Delegate one task: /supervise [--alias] <task>', async handler(args, ctx) {
    const match = /^(?:--(\S+)\s+)?(?!--)([\s\S]+)$/i.exec(args.trim());
    if (!match) return ctx.ui.notify('Use /supervise [--alias] <task>.', 'warning');
    if (await activate(ctx, 'task', match[1]?.toLowerCase())) pi.sendUserMessage(match[2]);
  } });
}

export default function supervisor(pi: ExtensionAPI) {
  let config: Config = {};
  let error: unknown;
  try { config = loadConfig(getAgentDir()); } catch (caught) { error = caught; }
  initialize(pi, config, error);
}
