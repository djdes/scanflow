import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mappingRepo } from '../../src/database/repositories/mappingRepo';
import { itemNameKey } from '../../src/mapping/nameKey';

const db = vi.hoisted(() => ({ get: vi.fn(), all: vi.fn(), prepare: vi.fn() }));
vi.mock('../../src/database/db', () => ({ getDb: () => ({ prepare: db.prepare }) }));

beforeEach(() => {
  vi.resetAllMocks();
  db.prepare.mockReturnValue({ get: db.get, all: db.all });
  db.get.mockResolvedValue(undefined);
  db.all.mockResolvedValue([]);
});

describe('confirmed mappings across temperature spellings', () => {
  const scan = 'Карбонад свиной без кости охл 2,5кг';
  const rule = { id: 4675, onec_guid: 'chilled', confirmed_at: '2026-11-17', orphaned_at: null };

  it('finds an existing full-word rule for an abbreviated scan in the same company', async () => {
    db.all.mockResolvedValue([rule]);
    expect(await mappingRepo.getConfirmed(scan, 3)).toEqual(rule);
    const [owner, ...keys] = db.all.mock.calls[0];
    expect(owner).toBe(3);
    expect(keys).toContain(itemNameKey('Карбонад свиной без кости охлаждённый 2,5кг'));
    expect(keys).not.toContain(itemNameKey('Карбонад свиной без кости зам 2,5кг'));
    const query = db.prepare.mock.calls[1][0];
    expect(query).toContain('owner_user_id = ?');
    expect(query).toContain('confirmed_at IS NOT NULL');
    expect(query).toContain('orphaned_at IS NULL');
  });

  it('keeps an explicit exact-name confirmation ahead of equivalent spellings', async () => {
    db.get.mockResolvedValue(rule);
    expect(await mappingRepo.getConfirmed(scan, 1)).toEqual(rule);
    expect(db.all).not.toHaveBeenCalled();
  });

  it('does not choose between conflicting confirmed aliases', async () => {
    db.all.mockResolvedValue([rule, { ...rule, id: 9, onec_guid: 'another' }]);
    expect(await mappingRepo.getConfirmed(scan, 1)).toBeUndefined();
  });

  it('accepts multiple equivalent rules only when they agree on the catalog item', async () => {
    db.all.mockResolvedValue([rule, { ...rule, id: 9 }]);
    expect(await mappingRepo.getConfirmed(scan, 1)).toEqual(rule);
  });
});
