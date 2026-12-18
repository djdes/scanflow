import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NomenclatureMapper } from '../../src/mapping/nomenclatureMapper';
import { checkLlmPick } from '../../src/services/llmPickGuard';
import { mappingRepo } from '../../src/database/repositories/mappingRepo';
import { onecNomenclatureRepo } from '../../src/database/repositories/onecNomenclatureRepo';
import { supplierMappingRepo } from '../../src/database/repositories/supplierMappingRepo';
import { getOnecUsage, usageSource } from '../../src/integration/onecUsage';

vi.mock('../../src/database/repositories/mappingRepo', () => ({ mappingRepo: {
  getConfirmed: vi.fn(), getByScannedName: vi.fn(), getByNameKey: vi.fn(),
  getAll: vi.fn(async () => []), touchUsage: vi.fn(async () => {}), create: vi.fn(),
} }));
vi.mock('../../src/database/repositories/onecNomenclatureRepo', () => ({ onecNomenclatureRepo: { listItems: vi.fn(), getByGuid: vi.fn() } }));
vi.mock('../../src/database/repositories/supplierMappingRepo', () => ({ makeSupplierKey: () => 'supplier', supplierMappingRepo: { get: vi.fn(), getByNameKey: vi.fn() } }));
vi.mock('../../src/database/repositories/rejectionRepo', () => ({ rejectionRepo: { guidsFor: async () => new Set() } }));
vi.mock('../../src/services/engineFlags', () => ({ getEngineFlags: async () => ({ mapping_v2: true }) }));
vi.mock('../../src/integration/onecUsage', () => ({ usageSource: vi.fn(), getOnecUsage: vi.fn() }));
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

describe('MAG purchase matching', () => {
  it('resolves a unique pack size even when an old rule points to a different size', async () => {
    const wrong = { guid: 'small', name: 'Фасовка 25/40', unit: 'шт' };
    const right = { guid: 'large', name: 'Фасовка 32/40', unit: 'шт' };
    const cards = [wrong, right, { guid: 'kg', name: 'Фасовка 32/40', unit: 'кг' }];
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue(cards as never);
    vi.mocked(onecNomenclatureRepo.getByGuid).mockImplementation(async guid => cards.find(r => r.guid === guid) as never);
    vi.mocked(mappingRepo.getConfirmed).mockResolvedValue({ onec_guid: wrong.guid } as never);
    vi.mocked(supplierMappingRepo.get).mockResolvedValue({ onec_guid: wrong.guid } as never);
    const result = await new NomenclatureMapper().map('Фасовка 32*40 1400гр 10пач/упак (1,4кг)', 1);
    expect(result.onec_guid).toBe(right.guid);
  });

  const raw = { guid: 'raw', name: 'Огурцы свежие', unit: 'кг' };
  const salted = { guid: 'salt', name: 'Огурцы Соленые', unit: 'кг' };
  const pf = { guid: 'pf', name: 'Огурцы Соленые пф*', unit: 'кг' };
  const ai = { original_name: 'Огурцы', mapped_name: pf.name, onec_guid: pf.guid, confidence: 1,
    source: 'learned' as const, mapping_id: 7, pack_size: 12, pack_unit: 'шт' };

  it.each([
    ['Лимон', 'Сок лимона', 'Лимоны свежие'],
    ['Грибы шампиньоны', 'Грибы шампиньоны консервированные', 'Грибы шампиньоны'],
  ])('does not replace %s with a processed product', async (scanned, prepared, fresh) => {
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([
      { guid: 'raw', name: fresh }, { guid: 'processed', name: prepared },
    ] as never);
    const mapper = new NomenclatureMapper();
    const pick = { ...ai, original_name: scanned, mapped_name: prepared, onec_guid: 'processed' };
    expect(await mapper.refineWithUsage(scanned, pick, 1)).toMatchObject({ onec_guid: 'raw', pack_size: null });
  });

  it('keeps fresh and salted cucumbers separate despite a popular recipe and an incorrect AI pick', async () => {
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([pf, salted, raw, { name: 'Огурцы', guid: 'generic' }] as never);
    vi.mocked(usageSource).mockReturnValue({ url: 'http://test', token: 'test' });
    vi.mocked(getOnecUsage).mockResolvedValue({ available: true, checkedAt: null, rows: new Map([
      ['pf', { specifications: 30, receipts: 8 }], ['salt', { specifications: 12, receipts: 123 }],
      ['raw', { specifications: 2, receipts: 283 }], ['generic', { specifications: 0, receipts: 14 }],
    ]) });
    const mapper = new NomenclatureMapper();
    expect(await mapper.refineWithUsage('Огурцы', ai, 1)).toMatchObject({ onec_guid: 'raw', pack_size: null, pack_unit: null });
    expect(getOnecUsage).toHaveBeenCalledWith(1, ['raw', 'generic']);
    expect((await mapper.map('Огурцы соленые', 1)).onec_guid).toBe('salt');
    expect((await mapper.refineWithUsage('Огурцы', ai, 3)).onec_guid).toBe('pf');
  });

  it.each(['пф*', 'П/Ф', 'П.Ф.', 'полуфабрикат'])('ignores a saved %s when selecting automatically, keeping it searchable', async suffix => {
    const prepared = { guid: 'prepared', name: 'Морковь ' + suffix };
    const carrot = { guid: 'carrot', name: 'Морковь' };
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([prepared, carrot] as never);
    vi.mocked(onecNomenclatureRepo.getByGuid).mockResolvedValue(prepared as never);
    vi.mocked(mappingRepo.getByScannedName).mockResolvedValue({ onec_guid: prepared.guid } as never);
    vi.mocked(supplierMappingRepo.get).mockResolvedValue({ onec_guid: prepared.guid } as never);
    const mapper = new NomenclatureMapper();
    expect((await mapper.map('Морковь', 1, { supplierName: 'Supplier' })).onec_guid).toBe('carrot');
    expect(await mapper.getCandidates(prepared.name, 1)).toContainEqual(expect.objectContaining({ guid: prepared.guid }));
  });

  it('leaves a folder-only semi-finished item for manual review when no raw item exists', async () => {
    const group = { guid: 'folder', name: 'Полуфабрикаты', is_folder: 1 };
    const item = { guid: 'pastry', name: 'Тесто', parent_guid: group.guid };
    vi.mocked(onecNomenclatureRepo.listItems).mockResolvedValue([group, item] as never);
    vi.mocked(mappingRepo.getConfirmed).mockResolvedValue({ onec_guid: item.guid } as never);
    vi.mocked(onecNomenclatureRepo.getByGuid).mockImplementation(async guid => (guid === group.guid ? group : item) as never);
    const mapper = new NomenclatureMapper();
    expect((await mapper.map(item.name, 1)).onec_guid).toBeNull();
    expect(await mapper.refineWithUsage(item.name, { ...ai, onec_guid: item.guid, mapped_name: item.name }, 1))
      .toMatchObject({ onec_guid: null, source: 'none', pack_size: null });
    expect((await mapper.map(item.name, 3)).onec_guid).toBe('pastry');
  });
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
