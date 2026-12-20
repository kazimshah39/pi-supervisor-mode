import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { getAgentDir, getPackageDir, parseArgs, VERSION } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { loadConfig, parseConfig } from './config.ts';
import type { Config } from './config.ts';
import { allowedRole, escalation, routingError } from './routing.ts';

const KEY = 'personal-supervisor';
const PENDING_KEY = `${KEY}:pending`;
const RELOAD_KEY = `${KEY}:reload`;
const TOOLS = ['Agent', 'get_subagent_result', 'steer_subagent'];
const DEFAULT_BUILTINS = ['read', 'bash', 'edit', 'write'];
const BUILTIN = 'You are a coordination-only supervisor. Delegate all execution. Own the approach, decisions, planning and acceptance. Launch independent ready work in parallel using background agents; do not poll. Review evidence, then report results and gaps. Never use execution tools directly.';
const FULL_BUILTIN = 'You are leading supervised work with the tools normally available in Pi. Own the approach, decisions, planning and acceptance. Prefer delegation for independent work when it helps, and work directly when appropriate. Review evidence, then report results and gaps.';
type Thinking = ReturnType<ExtensionAPI['getThinkingLevel']>;
type Selection = { provider: string; id: string; thinking: Thinking };
type ToolMode = NonNullable<Config['toolMode']>;
type ToolRecovery = { normal: string[]; coordination: string[] };
type Snapshot = { mode: 'task' | 'session'; lead: string; outstanding?: [string, string][] } & (
  { toolMode?: 'strict'; downgraded?: true; coordination?: string[]; previous: Selection & { tools: string[] } } |
  { toolMode: 'full'; previous: Selection; recovery?: ToolRecovery }
);
type Saved = Snapshot | { restoredTools: string[] } | { off: true; recovery?: ToolRecovery };
const modeOf = (snapshot: Snapshot): ToolMode => snapshot.toolMode ?? 'strict';
type Notification = { id: string; others?: Notification[] };
type Result = { agentId?: string; description?: string; status?: string };
type PendingChange = { id: string; title: string | null; toolCallId: string };

function settledAgent(entry: SessionEntry) {
  if (entry.type !== 'custom' || entry.customType !== 'subagents:record') return;
  const record = entry.data as { id?: string; status?: string } | undefined;
  if (record?.id && ['completed', 'steered', 'aborted', 'stopped', 'error'].includes(record.status ?? '')) return record.id;
}

function cliDefaultBuiltins(pi: ExtensionAPI): string[] {
  // An SDK host can disable tools without removing them from the registry.
  // Infer startup policy only for the CLI whose arguments and defaults we know.
  if (VERSION !== '1.10.0' || !process.argv[1]) return [];
  try {
    const dir = realpathSync(getPackageDir());
    const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
    if (manifest.name !== '@earendil-works/pi-coding-agent' || manifest.version !== VERSION || typeof manifest.bin?.pi !== 'string') return [];
    const entry = realpathSync(process.argv[1]);
    const bin = realpathSync(resolve(dir, manifest.bin.pi));
    if (entry !== bin) {
      // The managed launcher can retain its own name in argv[1]. Verify it
      // belongs to the install that actually supplied this CLI package.
      const root = process.env.PI_MANAGED_INSTALL_ROOT;
      if (!root || entry !== realpathSync(resolve(root, '../bin/pi')) ||
          bin !== realpathSync(resolve(root, 'releases', VERSION, 'node_modules/.bin/pi'))) return [];
    }
  } catch { return []; }
  const { noTools, noBuiltinTools, tools, diagnostics } = parseArgs(process.argv.slice(2));
  // With a plain --tools allowlist Pi activates the permitted tools itself.
  // --exclude-tools is enforced by the tool registry.
  if (noTools || noBuiltinTools || diagnostics.some(d => d.type === 'error') ||
      (tools && !tools.every(t => t.startsWith('+') || t.startsWith('-')))) return [];
  const settings = pi.getSettings().defaultTools;
  if (settings !== undefined && (!Array.isArray(settings) || settings.some(t => typeof t !== 'string'))) return [];
  const entries = settings ?? DEFAULT_BUILTINS;
  const isModifier = (name: string) => /^[+-]/.test(name);
  const names = entries.filter(name => !isModifier(name));
  const defaults = new Set(names.length || !entries.length ? names : DEFAULT_BUILTINS);
  for (const entry of entries.filter(isModifier)) {
    if (entry.startsWith('+')) defaults.add(entry.slice(1));
    else defaults.delete(entry.slice(1));
  }
  const modifiers = new Map(tools?.map(t => [t.slice(1), t[0]]));
  return DEFAULT_BUILTINS.filter(name => defaults.has(name) && modifiers.get(name) !== '-');
}

export function registerSupervisor(pi: ExtensionAPI, supplied: Config) {
  initialize(pi, () => parseConfig(supplied));
}

function initialize(pi: ExtensionAPI, readConfig: () => Config | undefined) {
  function readProfile(): { config: Config; fallback: boolean; error?: unknown } {
    try {
      const config = readConfig();
      return { config: config ?? {}, fallback: !config };
    } catch (error) { return { config: {}, fallback: true, error }; }
  }
  let profile = readProfile();
  let config = profile.config;
  let state: Snapshot | undefined;
  let contract = '';
  let finalAnswer = false;
  const pending = new Map<string, string>();
  const launchStarts = new Map<string, string | null>();
  function modelFor(lead: string, settings = config) {
    const alias = lead.toLowerCase();
    return settings.leads && Object.hasOwn(settings.leads, alias) ? settings.leads[alias] : undefined;
  }
  // A downgraded full session had no strict tool snapshot. Do not add
  // coordination tools that were unavailable when the downgrade took place.
  const strictTools = (saved: Extract<Snapshot, { toolMode?: 'strict' }>) => saved.coordination ?? (saved.downgraded
    ? TOOLS.filter(name => saved.previous.tools.includes(name)) : TOOLS);
  function registeredTools(names: string[], builtinsOnly = false) {
    // Pi already removes --tools allowlist and --exclude-tools exclusions from
    // its registry. Negative --tools modifiers only affect the active loadout.
    const { tools, noTools, noBuiltinTools } = parseArgs(process.argv.slice(2));
    const modifiers = new Map(tools?.filter(t => /^[+-]/.test(t)).map(t => [t.slice(1), t[0]]));
    const registered = new Set(pi.getAllTools().filter(t => {
      const builtin = t.sourceInfo.path === `builtin:${t.name}`;
      if (t.exposure === 'hidden' || (builtinsOnly && !builtin)) return false;
      if (builtin && noBuiltinTools && !noTools && (!tools || modifiers.size)) return modifiers.get(t.name) === '+';
      return true;
    }).map(t => t.name));
    return names.filter(name => registered.has(name) && modifiers.get(name) !== '-');
  }
  const sameTools = (a: string[], b: string[]) => a.length === b.length && a.every(name => b.includes(name));
  function recoveryTools(recovery: ToolRecovery, active = pi.getActiveTools()) {
    return active.length && sameTools(active, registeredTools(recovery.coordination)) ? registeredTools(recovery.normal) : active;
  }
  function recoverTools(recovery: ToolRecovery) {
    const active = pi.getActiveTools();
    const normal = recoveryTools(recovery, active);
    if (!sameTools(normal, active)) pi.setActiveTools(normal);
  }
  function recoverReloadTools(recovery: ToolRecovery, branch: SessionEntry[], tail: SessionEntry[]) {
    const active = pi.getActiveTools();
    const coordination = registeredTools(recovery.coordination);
    if (!coordination.length || !coordination.every(name => active.includes(name)) ||
        registeredTools(active, true).length) return;
    const marker = tail.findLast(e => e.type === 'custom' && e.customType === RELOAD_KEY);
    if (marker?.type === 'custom' && marker.data !== true) return;
    if (hasSystemMessage(tail)) {
      // Without a marker a newer transcript loadout can contradict the saved
      // strict state. Replay Pi's tool deltas before inferring lost built-ins.
      const declared = new Set<string>();
      for (const e of branch) {
        if (e.type !== 'message' || e.message.role !== 'system') continue;
        for (const tool of e.message.toolsRemoved ?? []) declared.delete(tool.name);
        for (const tool of e.message.toolsAdded ?? []) declared.add(tool.name);
      }
      if (!sameTools(registeredTools([...declared]), coordination)) return;
    }
    // Pi reload can reactivate default extension tools without rebuilding the
    // pre-strict built-ins. Do not restore any saved extension tools here.
    const allowed = new Set(cliDefaultBuiltins(pi));
    const missing = registeredTools(recovery.normal, true).filter(name => allowed.has(name) && !active.includes(name));
    if (missing.length) pi.setActiveTools([...active, ...missing]);
  }
  function switchMode(saved: Snapshot, mode: ToolMode, tail: SessionEntry[], reloadBranch?: SessionEntry[]): Snapshot {
    const { provider, id, thinking } = saved.previous;
    const common = { mode: saved.mode, lead: saved.lead, outstanding: [...pending] };
    if (mode === 'full' && saved.toolMode !== 'full') {
      const coordination = strictTools(saved);
      const recovery = { normal: saved.previous.tools, coordination };
      if (reloadBranch) recoverReloadTools(recovery, reloadBranch, tail);
      else recoverTools(recovery);
      // A tree jump may replay the old strict transcript before the next turn
      // has written a normal system loadout. Preserve this repair until then.
      return { ...common, toolMode: 'full', previous: { provider, id, thinking }, recovery: { normal: [...pi.getActiveTools()], coordination } };
    }
    const active = pi.getActiveTools();
    const tools = saved.toolMode === 'full' && saved.recovery && !hasSystemMessage(tail) ? recoveryTools(saved.recovery, active) : active;
    const coordination = registeredTools(TOOLS.filter(name => active.includes(name)));
    const next: Extract<Snapshot, { toolMode?: 'strict' }> = {
      ...common, toolMode: 'strict', coordination,
      previous: { provider, id, thinking, tools: [...tools] },
    };
    pi.setActiveTools(coordination);
    return next;
  }
  function notifyMode(ctx: ExtensionContext, next: Snapshot, fallback: boolean) {
    ctx.ui.notify(fallback
      ? 'Supervisor fell back to STRICT tool mode. Use /supervisor off to restore normal tools.'
      : `Supervisor switched to ${modeOf(next).toUpperCase()} tool mode (configured).`, fallback ? 'warning' : 'info');
  }
  function target(lead: string, settings = config) {
    const value = modelFor(lead, settings);
    if (!value) return;
    const slash = value.indexOf('/');
    return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
  }
  function applyThinking(lead: string, settings = config) {
    const level = settings.leadThinkingLevels?.[lead.toLowerCase()];
    if (level !== undefined && pi.getThinkingLevel() !== level) pi.setThinkingLevel(level);
  }
  function status(ctx: ExtensionContext) {
    const model = state && (target(state.lead) ?? { provider: state.previous.provider, id: state.previous.id });
    ctx.ui.setStatus(KEY, state && model ? `${model.provider}/${model.id} supervising ${state.mode} · ${modeOf(state).toUpperCase()} · ${pending.size} pending` : undefined);
  }
  function report(ctx: ExtensionContext) {
    ctx.ui.notify(state ? [`${target(state.lead) ? modelFor(state.lead) : state.previous.provider + '/' + state.previous.id} supervising ${state.mode} · ${modeOf(state).toUpperCase()} · ${pending.size} pending`, ...[...pending].map(([id, title]) => `${id}: ${title}`)].join('\n') : 'Supervisor off', 'info');
  }
  async function select(ctx: ExtensionContext, provider: string, id: string) {
    if (ctx.model?.provider === provider && ctx.model.id === id) return true;
    try {
      const model = ctx.modelRegistry.find(provider, id);
      if (model && await pi.setModel(model)) return true;
    } catch (error) {
      ctx.ui.notify(`Cannot select ${provider}/${id}: ${String(error)}`, 'error');
      return false;
    }
    ctx.ui.notify(`Cannot select ${provider}/${id}. Check the model configuration.`, 'error');
    return false;
  }
  function readContract(ctx: ExtensionContext, full: boolean, settings = config) {
    if (full) {
      if (settings.fullInstructionsFile) {
        try { return FULL_BUILTIN + '\n' + readFileSync(settings.fullInstructionsFile, 'utf8'); }
        catch (error) { ctx.ui.notify(`Cannot load full supervisor instructions; using built-in guidance: ${String(error)}`, 'warning'); }
      }
      return FULL_BUILTIN;
    }
    const policy = settings.escalation;
    return BUILTIN + (policy ? `\nFor ${policy.role}, every launch and resume requires first line Escalation: CATEGORY | PRIOR | ACTION -> RISK, followed by the brief. Categories: ${policy.categories.join(', ')}. PRIOR is none or an eligible earlier agent ID on this branch${policy.blockerCategory ? `; ${policy.blockerCategory} requires a prior blocker` : ''}.` : '') + (settings.instructionsFile ? '\n' + readFileSync(settings.instructionsFile, 'utf8') : '');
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
    const full = config.toolMode === 'full';
    const tools = full ? undefined : [...pi.getActiveTools()];
    if (tools && !TOOLS.every(name => tools.includes(name))) { ctx.ui.notify('Enable the subagent coordination tools and /reload first.', 'error'); return false; }
    const active = `${ctx.model.provider}/${ctx.model.id}`;
    const alias = choice ?? Object.keys(config.leads ?? {}).find(key => config.leads?.[key] === active) ?? config.defaultLead;
    if (choice && !modelFor(choice)) { ctx.ui.notify(`Unknown supervisor alias: ${choice}`, 'error'); return false; }
    if (profile.error) { ctx.ui.notify(`Invalid supervisor configuration: ${String(profile.error)}. Fix it and reload; use /supervisor off to exit an active supervisor.`, 'error'); return false; }
    try { contract = readContract(ctx, full); } catch (error) { ctx.ui.notify(`Cannot load supervisor instructions: ${String(error)}`, 'error'); return false; }
    const previous = { provider: ctx.model.provider, id: ctx.model.id, thinking: pi.getThinkingLevel() };
    const selected = alias && target(alias);
    if (selected && !await select(ctx, selected.provider, selected.id)) return false;
    if (alias) applyThinking(alias);
    state = tools ? { mode, lead: alias ?? '', toolMode: 'strict', previous: { ...previous, tools } } : { mode, lead: alias ?? '', toolMode: 'full', previous };
    if (state.toolMode !== 'full') pi.setActiveTools(registeredTools(TOOLS));
    finalAnswer = false;
    pi.appendEntry(KEY, state); status(ctx); return true;
  }
  async function deactivate(ctx: ExtensionContext) {
    if (!state) return;
    const { previous } = state;
    if (!await select(ctx, previous.provider, previous.id)) return;
    if (pi.getThinkingLevel() !== previous.thinking) pi.setThinkingLevel(previous.thinking);
    let saved: Saved = { off: true };
    if (state.toolMode !== 'full') {
      const tools = registeredTools(state.previous.tools);
      pi.setActiveTools([]); pi.setActiveTools(tools);
      saved = { restoredTools: tools };
    } else if (state.recovery && !hasSystemMessage(stateTail(ctx))) {
      saved = { off: true, recovery: { ...state.recovery, normal: [...pi.getActiveTools()] } };
    }
    state = undefined; pending.clear(); pi.appendEntry(KEY, saved); status(ctx);
  }
  function pendingChange(tool: string, toolCallId: string, result?: Result): PendingChange | undefined {
    if (!result?.agentId || !result.status) return;
    if (tool === 'Agent' && result.status === 'background') return { id: result.agentId, title: result.description ?? 'agent', toolCallId };
    if ((tool === 'Agent' || tool === 'get_subagent_result') && !['running', 'queued'].includes(result.status)) return { id: result.agentId, title: null, toolCallId };
  }
  function applyPending({ id, title }: PendingChange) {
    if (title === null) pending.delete(id);
    else pending.set(id, title);
  }
  function received(details?: Notification) { if (details) for (const notice of [details, ...(details.others ?? [])]) pending.delete(notice.id); }
  function snapshotIndex(branch: SessionEntry[]) { return branch.findLastIndex(e => e.type === 'custom' && e.customType === KEY); }
  function stateTail(ctx: ExtensionContext) {
    const branch = ctx.sessionManager.getBranch();
    return branch.slice(snapshotIndex(branch) + 1);
  }
  function hasSystemMessage(tail: SessionEntry[]) { return tail.some(e => e.type === 'message' && e.message.role === 'system'); }
  function restorePending(saved: Snapshot, tail: SessionEntry[], migratingToFull = false) {
    pending.clear();
    for (const [id, title] of saved.outstanding ?? []) pending.set(id, title);
    const full = saved.toolMode === 'full';
    // Direct results that are already journaled must not be replayed again
    // in message order. Older tool messages still restore from the transcript.
    const journaled = new Set(full ? tail.flatMap(e =>
      e.type === 'custom' && e.customType === PENDING_KEY ? [(e.data as PendingChange).toolCallId] : []) : []);
    for (const e of tail) {
      if (full && e.type === 'custom' && e.customType === PENDING_KEY) applyPending(e.data as PendingChange);
      if (e.type === 'message' && e.message.role === 'toolResult' && !journaled.has(e.message.toolCallId) && (!full || !e.message.isError)) {
        const change = pendingChange(e.message.toolName, e.message.toolCallId, e.message.details as Result);
        if (change) applyPending(change);
      }
      if (e.type === 'custom_message' && e.customType === 'subagent-notification') received(e.details as Notification);
      if (full || migratingToFull) {
        const settled = settledAgent(e);
        if (settled) pending.delete(settled);
      }
    }
  }
  async function restore(ctx: ExtensionContext, reloading = false) {
    profile = readProfile(); config = profile.config;
    const branch = ctx.sessionManager.getBranch();
    const index = snapshotIndex(branch);
    const entry = branch[index];
    const leaving = state;
    pending.clear(); launchStarts.clear(); state = undefined; contract = ''; finalAnswer = false;
    if (entry?.type === 'custom') {
      const saved = entry.data as Saved;
      const tail = branch.slice(index + 1);
      if ('restoredTools' in saved) {
        if (!hasSystemMessage(tail)) pi.setActiveTools(registeredTools(saved.restoredTools));
      } else if ('off' in saved) {
        if (!reloading && saved.recovery && !hasSystemMessage(tail)) recoverTools(saved.recovery);
      } else {
        const desired = config.toolMode ?? 'strict';
        restorePending(saved, tail, saved.toolMode !== 'full' && desired === 'full');
        if (modeOf(saved) !== desired) {
          state = switchMode(saved, desired, tail, reloading ? branch : undefined);
          pi.appendEntry(KEY, state);
          notifyMode(ctx, state, profile.fallback);
        } else {
          state = saved;
          if (state.toolMode !== 'full') pi.setActiveTools(registeredTools(strictTools(state)));
          // Reload carries Pi's current loadout. A recovery snapshot is for
          // replay of older branches, not permission to add tools on reload.
          else if (!reloading && state.recovery && !hasSystemMessage(tail)) recoverTools(state.recovery);
        }
        try {
          if (profile.error) throw profile.error;
          contract = readContract(ctx, state.toolMode === 'full');
        } catch (error) { ctx.ui.notify(`Supervisor configuration unavailable: ${String(error)}. Fix it and reload, or use /supervisor off to restore normal tools.`, 'error'); }
        const selected = state.lead ? target(state.lead) : { provider: state.previous.provider, id: state.previous.id };
        if (selected) {
          if (await select(ctx, selected.provider, selected.id)) applyThinking(state.lead);
        } else ctx.ui.notify(`Unknown saved supervisor alias: ${state.lead}`, 'error');
      }
    } else if (leaving && leaving.toolMode !== 'full') {
      pi.setActiveTools(registeredTools(leaving.previous.tools));
    }
    if (!state && leaving) {
      // The destination branch can have its own model and thinking selection.
      const model = branch.findLast(e => e.type === 'model_change');
      const thinking = branch.findLast(e => e.type === 'thinking_level_change');
      if (await select(ctx, model?.provider ?? leaving.previous.provider, model?.modelId ?? leaving.previous.id)) {
        pi.setThinkingLevel((thinking?.thinkingLevel as Thinking | undefined) ?? leaving.previous.thinking);
      }
    }
    status(ctx);
  }
  pi.on('session_shutdown', ({ reason }) => {
    if (reason !== 'reload' || !state || state.toolMode === 'full') return;
    const active = pi.getActiveTools();
    pi.appendEntry(RELOAD_KEY, active.length > 0 && sameTools(active, registeredTools(strictTools(state))));
  });
  pi.on('session_start', ({ reason }, ctx) => restore(ctx, reason === 'reload'));
  pi.on('session_tree', (_, ctx) => restore(ctx));
  pi.on('before_agent_start', async (event, ctx) => {
    if (!state) return;
    finalAnswer = false;
    const selected = state.lead ? target(state.lead) : { provider: state.previous.provider, id: state.previous.id };
    if (!contract || !selected || !await select(ctx, selected.provider, selected.id)) { ctx.ui.notify('Supervisor configuration or model unavailable.', 'error'); ctx.abort(); return; }
    applyThinking(state.lead);
    event.systemPromptOptions.sections.supervisor = contract;
    if (state.toolMode !== 'full') event.systemPromptOptions.selectedTools = registeredTools(strictTools(state));
  });
  pi.on('context_with_system', ({ messages }, ctx) => {
    if (!state) return;
    const user = messages.findLast(m => m.role === 'user');
    const prompt = typeof user?.content === 'string' ? user.content : user?.content.map(c => c.type === 'text' ? c.text : '').join(' ') ?? '';
    const full = state.toolMode === 'full';
    let reference: string | undefined;
    try { reference = planning(prompt); }
    catch (error) {
      ctx.ui.notify(`Cannot load planning reference: ${String(error)}`, full ? 'warning' : 'error');
      if (!full) ctx.abort();
    }
    const lastSystem = messages.findLastIndex(m => m.role === 'system');
    if (full) {
      if (!reference || lastSystem < 0) return;
      return { messages: messages.map((m, i) => m.role === 'system' && i === lastSystem
        ? { ...m, sections: { ...m.sections, planning_reference: `<planning_reference>\n${reference}\n</planning_reference>` } }
        : m) };
    }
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
    if (state?.toolMode === 'full') return;
    const args = event.input as Record<string, unknown>;
    if (event.toolName === 'Agent' && (state || config.enforceInNormalMode)) {
      const reason = routingError(args, ctx, config, state?.lead.toLowerCase());
      if (reason) return { block: true, reason };
      if (args.resume && (args.model || args.thinking || args.schedule || args.inherit_context || args.harness)) return { block: true, reason: 'Resume with the recorded role and settings only.' };
    }
    if (!state) return;
    if (!contract || (state.lead && !target(state.lead))) return { block: true, reason: 'Supervisor configuration is unavailable.' };
    if (!strictTools(state).includes(event.toolName)) return { block: true, reason: 'Supervisor must delegate execution.' };
    if (event.toolName === 'get_subagent_result') { args.wait = false; return; }
    if (event.toolName !== 'Agent') return;
    if (args.model || args.thinking || args.schedule || args.inherit_context || args.harness) return { block: true, reason: 'Use an immediate role with pinned settings and a fresh brief.' };
    args.run_in_background = true;
  });
  pi.on('tool_execution_start', (event, ctx) => {
    if (state?.toolMode === 'full' && event.toolName === 'Agent') launchStarts.set(event.toolCallId, ctx.sessionManager.getLeafId());
  });
  pi.on('tool_execution_end', (event, ctx) => {
    if (state?.toolMode !== 'full') return;
    const start = launchStarts.get(event.toolCallId);
    launchStarts.delete(event.toolCallId);
    if (event.isError) return;
    const change = pendingChange(event.toolName, event.toolCallId, event.result?.details as Result);
    if (!change) return;
    if (change.title !== null && start !== undefined) {
      // A short-lived agent can finish before the launch tool returns its
      // background acknowledgment. Ignore earlier runs of a resumed agent.
      for (let id = ctx.sessionManager.getLeafId(); id !== null && id !== start;) {
        const entry = ctx.sessionManager.getEntry(id);
        if (!entry) break;
        if (settledAgent(entry) === change.id) { change.title = null; break; }
        id = entry.parentId;
      }
    }
    // Nested results have no transcript message. Journal only their pending
    // update, and use the same event for direct calls (parallel messages can
    // arrive in a different order). Nothing here rewrites a tool result.
    const count = pending.size;
    applyPending(change);
    if (count !== pending.size) status(ctx);
    pi.appendEntry(PENDING_KEY, change);
  });
  pi.on('tool_result', event => {
    if (state?.toolMode === 'full' || (!state && !config.enforceInNormalMode) || event.toolName !== 'Agent' || event.isError) return;
    const result = event.details as Result | undefined;
    const info = escalation(event.input.prompt, config.escalation);
    if (result?.agentId && info && String(event.input.subagent_type).toLowerCase() === config.escalation?.role.toLowerCase()) pi.appendEntry('personal-escalation', { agentId: result.agentId, toolCallId: event.toolCallId, ...info });
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (!state) return;
    if (message.role === 'assistant') finalAnswer = message.stopReason === 'stop';
    const count = pending.size;
    if (state.toolMode !== 'full' && message.role === 'toolResult') {
      const change = pendingChange(message.toolName, message.toolCallId, message.details as Result);
      if (change) applyPending(change);
    }
    if (message.role === 'custom' && message.customType === 'subagent-notification') received(message.details as Notification);
    if (count !== pending.size) status(ctx);
  });
  pi.on('agent_settled', async ({ aborted }, ctx) => { if (state?.mode === 'task' && !aborted && finalAnswer && !pending.size && !ctx.hasPendingMessages()) await deactivate(ctx); });
  pi.registerCommand('supervisor', { description: 'Supervise the session: /supervisor on [alias] | status | off', async handler(args, ctx) {
    const input = args.trim().toLowerCase();
    if (!input || input === 'status') return report(ctx);
    if (input === 'off') { if (!ctx.isIdle()) return ctx.ui.notify('Wait for the current turn or interrupt it first.', 'warning'); if (pending.size) ctx.ui.notify('Outstanding agents are not cancelled.', 'warning'); await deactivate(ctx); return report(ctx); }
    const match = /^on(?:\s+(\S+))?$/.exec(input);
    if (!match) return ctx.ui.notify('Use /supervisor on [alias], status or off.', 'warning');
    const next = readProfile();
    if (next.error) return ctx.ui.notify(`Invalid supervisor configuration: ${String(next.error)}. Fix it and reload; use /supervisor off to exit an active supervisor.`, 'error');
    if (match[1] && !target(match[1], next.config)) return ctx.ui.notify(`Unknown supervisor alias: ${match[1]}`, 'error');
    if (!state) {
      profile = next; config = next.config;
      if (await activate(ctx, 'session', match[1])) report(ctx);
      return;
    }
    const desired = next.config.toolMode ?? 'strict';
    const modeChanged = desired !== modeOf(state);
    {
      if (!ctx.isIdle()) return ctx.ui.notify('Wait for this turn or interrupt it before changing supervisors.', 'warning');
      if (modeChanged && ctx.hasPendingMessages()) return ctx.ui.notify('Wait for pending messages before changing tool mode.', 'warning');
      const lead = match[1] ?? state.lead;
      const selected = lead ? target(lead, next.config) : state.previous;
      if (!selected && !modeChanged) return ctx.ui.notify(`Unknown saved supervisor alias: ${lead}`, 'error');
      let instructions = '';
      try { instructions = readContract(ctx, desired === 'full', next.config); }
      catch (error) {
        ctx.ui.notify(`Cannot load supervisor instructions: ${String(error)}`, 'error');
        if (!modeChanged) return;
      }
      const selectedOk = selected && await select(ctx, selected.provider, selected.id);
      if (selected && !selectedOk && !modeChanged) return;
      if (selectedOk) applyThinking(lead, next.config);
      profile = next; config = next.config; contract = instructions;
      const tail = stateTail(ctx);
      if (state.toolMode === 'full') restorePending(state, tail);
      if (modeChanged) {
        state = switchMode(state, desired, tail);
        notifyMode(ctx, state, next.fallback);
      } else if (state.toolMode === 'full' && hasSystemMessage(tail)) {
        state = { ...state, recovery: undefined };
      }
      state = { ...state, lead, outstanding: [...pending] }; pi.appendEntry(KEY, state); status(ctx);
    }
    report(ctx);
  } });
  pi.registerCommand('supervise', { description: 'Supervise one task: /supervise [--alias] <task>', async handler(args, ctx) {
    const match = /^(?:--(\S+)\s+)?(?!--)([\s\S]+)$/i.exec(args.trim());
    if (!match) return ctx.ui.notify('Use /supervise [--alias] <task>.', 'warning');
    if (await activate(ctx, 'task', match[1]?.toLowerCase())) pi.sendUserMessage(match[2]);
  } });
}

export default function supervisor(pi: ExtensionAPI) {
  initialize(pi, () => loadConfig(getAgentDir()));
}
