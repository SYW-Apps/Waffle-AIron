import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { compare } from '../../src/server/member-reach.js';
import { CAPABILITIES } from '../../src/server/permission-rules.js';
import { CAPABILITIES as WEB_CAPABILITIES } from '../../web/src/types.js';
import type { PermissionAssignment, PermissionWorld } from '../../src/server/types.js';
import { resolvePermission } from '../../src/server/permission-rules.js';
import { listEffectiveRoles } from '../../src/server/roles.js';

// Every hard-coded list of the RBAC capability set is the whole set: a
// capability missing from one cannot be granted, compared or shown there.
const WHOLE_SET = ['project:read', 'project:create', 'project:write', 'project:admin', 'approval:decide', 'share:create', 'stage:promote'];

const EMPTY: PermissionWorld = { assignments: [], roles: [], units: [], placements: [], parents: [] };

describe('the capability lists', () => {
  it('the server, the web app and the reach comparison list every capability, stage:promote included', () => {
    expect([...CAPABILITIES].sort()).toEqual([...WHOLE_SET].sort());
    expect([...WEB_CAPABILITIES].sort()).toEqual([...WHOLE_SET].sort());
    const compared = new Set(compare([], EMPTY, 'p', EMPTY, 'p').map((r) => r.capability));
    expect([...compared].sort()).toEqual([...WHOLE_SET].sort());
  });

  it('a membership change that widens stage:promote is reported by the comparison', () => {
    const grant: PermissionAssignment = {
      id: 'a1', subjectKind: 'user', subjectId: 'u-1', scopeKind: 'project', scopeId: 'after', capability: 'stage:promote', value: 'yes', createdAt: '',
    };
    const after: PermissionWorld = { ...EMPTY, assignments: [grant] };
    const users = [{ id: 'u-1', subject: { userId: 'u-1', kind: 'human' }, status: 'active', createdAt: '', roleBindings: [] }];
    const rows = compare(users as never, EMPTY, 'before', after, 'after');
    expect(rows.find((r) => r.subjectId === 'u-1' && r.capability === 'stage:promote')).toMatchObject({ equal: false, after: { value: 'yes' } });
  });

  it('project:admin does not imply stage:promote, and no built-in role grants it', () => {
    const admin: PermissionAssignment = {
      id: 'a1', subjectKind: 'user', subjectId: 'u-1', scopeKind: 'project', scopeId: 'p', capability: 'project:admin', value: 'yes', createdAt: '',
    };
    const world: PermissionWorld = { ...EMPTY, assignments: [admin] };
    const subject = { subjectId: 'u-1', roleBindings: [], instanceAdmin: false };
    expect(resolvePermission(subject, 'project:admin', 'project', 'p', world).value).toBe('yes');
    expect(resolvePermission(subject, 'stage:promote', 'project', 'p', world).value).toBe('no');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-caps-'));
    try {
      const builtIn = listEffectiveRoles(dataDir);
      expect(builtIn.length).toBeGreaterThan(0);
      expect(builtIn.flatMap((r) => r.permissions.map((p) => p.capability))).not.toContain('stage:promote');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
