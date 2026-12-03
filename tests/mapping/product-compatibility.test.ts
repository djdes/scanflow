import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';
import { checkLlmPick } from '../../src/services/llmPickGuard';
import { mappingRepo } from '../../src/database/repositories/mappingRepo';
import { onecNomenclatureRepo } from '../../src/database/repositories/onecNomenclatureRepo';
import { supplierMappingRepo } from '../../src/database/repositories/supplierMappingRepo';

vi.mock('../../src/database/repositories/mappingRepo', () => ({ mappingRepo: {
  getConfirmed: vi.fn(), getByScannedName: vi.fn(), getByNameKey: vi.fn(),
  getAll: vi.fn(async () => []), touchUsage: vi.fn(async () => {}), create: vi.fn(),
} }));
vi.mock('../../src/database/repositories/onecNomenclatureRepo', () => ({ onecNomenclatureRepo: { listItems: vi.fn(), getByGuid: vi.fn() } }));
vi.mock('../../src/database/repositories/supplierMappingRepo', () => ({ makeSupplierKey: () => 'supplier', supplierMappingRepo: { get: vi.fn(), getByNameKey: vi.fn() } }));
vi.mock('../../src/database/repositories/rejectionRepo', () => ({ rejectionRepo: { guidsFor: async () => new Set() } }));
vi.mock('../../src/services/engineFlags', () => ({ getEngineFlags: async () => ({ mapping_v2: true }) }));
vi.mock('../../src/integration/onecUsage', () => ({ usageSource: () => null }));
vi.mock('../../src/utils/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/database/db', () => ({ getDb: () => { throw new Error('No database access in unit tests'); } }));

const scan = 'Карбонад Свиной Мираторг без Кости Охл 2,5кг';
const chilled = { guid: 'chilled', name: 'Свиной Карбонад охл', full_name: null, unit: 'кг' };
const frozen = { guid: 'frozen', name: 'Свиной Карбонад зам', full_name: null, unit: 'кг' };
const loin = { guid: 'loin', name: 'Корейка свиная ОХЛ', full_name: null, unit: 'кг' };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(mappingRepo.getConfirmed).mockResolvedValue(undefined);
  vi.mocked(supplierMappingRepo.getByNameKey).mockResolvedValue(null);
  vi.mocked(mappingRepo.getAll).mockResolvedValue([]);
  vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([frozen, loin, chilled] as never);
  vi.mocked(onecNomenclatureRepo.getByGuid).mockImplementation(async guid => [chilled, frozen, loin].find(r => r.guid === guid) as never);
});

describe('automatic product compatibility', () => {
  it.each([frozen, loin])('ignores a stale exact learned mapping to $name', async wrong => {
    vi.mocked(mappingRepo.getByScannedName).mockResolvedValue({ id: 1, onec_guid: wrong.guid, confirmed_at: null } as never);
    expect((await new NomenclatureMapper().map(scan, 1)).onec_guid).toBe(chilled.guid);
  });

  it.each([frozen, loin])('ignores an incompatible supplier override to $name', async wrong => {
    vi.mocked(supplierMappingRepo.get).mockResolvedValue({ onec_guid: wrong.guid } as never);
    expect((await new NomenclatureMapper().map(scan, 1, { supplierName: 'Supplier' })).onec_guid).toBe(chilled.guid);
  });

  it.each([frozen, loin])('rejects an AI choice of $name', async wrong => {
    expect(await checkLlmPick(scan, wrong, 1)).toMatchObject({ kind: 'conflict' });
  });

  it('leaves the product unresolved when only incompatible catalog items exist', async () => {
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([frozen, loin] as never);
    expect((await new NomenclatureMapper().map(scan, 1)).onec_guid).toBeNull();
  });

  it('prefers the explicitly chilled item over a generic semi-finished card', async () => {
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([
      { guid: 'semi', name: 'Свиной Карбонад пф', full_name: null, unit: 'кг' }, frozen, loin, chilled,
    ] as never);
    expect((await new NomenclatureMapper().map(scan, 1)).onec_guid).toBe(chilled.guid);
  });

  it('preserves an explicit human choice even when it overrides automatic guards', async () => {
    vi.mocked(mappingRepo.getConfirmed).mockResolvedValue({ id: 9, onec_guid: loin.guid } as never);
    expect(await checkLlmPick(scan, frozen, 1)).toMatchObject({ kind: 'confirmed', guid: loin.guid });
    expect((await new NomenclatureMapper().map(scan, 1)).onec_guid).toBe(loin.guid);
  });
});
