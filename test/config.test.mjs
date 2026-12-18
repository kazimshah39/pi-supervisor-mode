import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, parseConfig } from '../src/config.ts';

const full = {
  leads: { main: 'provider/model/variant', backup: 'other/model' },
  defaultLead: 'main',
  roles: ['Developer'],
  excludeByLead: { main: ['Worker'], backup: [] },
  blockedRoles: ['Specialist'],
  enforceInNormalMode: false,
  resumePins: { Developer: { model: 'model-name', thinking: 'high' }, Worker: { model: 'provider/model' } },
  escalation: { role: 'Specialist', categories: ['sensitive-change', 'issue2'], blockerCategory: 'issue2', priorRoles: ['Developer'] },
  instructionsFile: 'instructions.md',
  planning: { skillFile: '~/skills/plan.md', templateFile: 'template.md' },
};
assert.deepEqual(parseConfig(full), full);
assert.deepEqual(parseConfig({}), {});
assert.deepEqual(parseConfig({ escalation: { role: 'R', categories: [], priorRoles: ['R'] } }).escalation.categories, []);

for (const invalid of [
  null, [], 'text',
  { leads: [] }, { leads: { Main: 'provider/model' } }, { leads: { main: 'model' } },
  { leads: { main: 'provider//model' } }, { defaultLead: 'missing' },
  { leads: { main: 'p/m' }, defaultLead: 'other' },
  { roles: [] }, { roles: [''] }, { roles: 'Developer' },
  { excludeByLead: { missing: [] } }, { leads: { main: 'p/m' }, excludeByLead: { main: 'Worker' } },
  { blockedRoles: [4] }, { enforceInNormalMode: 'false' },
  { resumePins: { Developer: {} } }, { resumePins: { Developer: { model: 'm', thinking: 1 } } },
  { escalation: { role: 'R', categories: ['bad_category'], priorRoles: ['R'] } },
  { escalation: { role: 'R', categories: ['valid'], blockerCategory: 'other', priorRoles: ['R'] } },
  { escalation: { role: 'R', categories: ['valid'], priorRoles: [] } },
  { instructionsFile: '' }, { planning: {} }, { planning: { skillFile: 'skill', templateFile: null } },
]) assert.throws(() => parseConfig(invalid), undefined, `accepted ${JSON.stringify(invalid)}`);

const root = mkdtempSync(join(tmpdir(), 'supervisor-config-'));
try {
  const agentDir = join(root, 'agent');
  mkdirSync(agentDir);
  assert.deepEqual(loadConfig(agentDir), {});
  // These referenced files intentionally do not exist: loadConfig must not read them.
  writeFileSync(join(agentDir, 'supervisor-mode.json'), JSON.stringify(full));
  const loaded = loadConfig(agentDir);
  assert.deepEqual(loaded, {
    ...full,
    instructionsFile: resolve(agentDir, 'instructions.md'),
    planning: { skillFile: join(homedir(), 'skills/plan.md'), templateFile: resolve(agentDir, 'template.md') },
  });
  writeFileSync(join(agentDir, 'supervisor-mode.json'), JSON.stringify({ instructionsFile: '/absolute/file', planning: { skillFile: '~' } }));
  assert.deepEqual(loadConfig(agentDir), { instructionsFile: '/absolute/file', planning: { skillFile: homedir() } });
  writeFileSync(join(agentDir, 'supervisor-mode.json'), '{');
  assert.throws(() => loadConfig(agentDir), SyntaxError);
  writeFileSync(join(agentDir, 'supervisor-mode.json'), JSON.stringify({ roles: [] }));
  assert.throws(() => loadConfig(agentDir));
} finally {
  rmSync(root, { recursive: true, force: true });
}
