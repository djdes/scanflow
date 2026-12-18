import { describe, expect, it } from 'vitest';

const patchMag: (source: string) => string = require('../../1c/tools/patch-mag');

// Контракт с отдельной обработкой MAG. Реальный файл содержит настройки
// подключения, поэтому достаточно опорных фрагментов версии 1.0.
const legacy = [
  'ПараметрыРегистрации.Вставить("Версия", "1.0");',
  'ОтладкаЛог(Лев(КОНСТ_КлючAPI(), 12));',
  'Запрос = Новый HTTPЗапрос("/api/invoices/pending");',
  'Запрос.Заголовки.Вставить("X-API-Key", КОНСТ_КлючAPI());',
  'СозданныйДокумент = СоздатьПриходнуюНакладную(ДанныеНакладной);',
  'КолФото = ПрикрепитьФотоНакладной(ДанныеНакладной.id, СозданныйДокумент);',
  'ПодтвердитьЗагрузку(ДанныеНакладной.id);',
  'Функция СоздатьПриходнуюНакладную(ДанныеНакладной)',
  'СуществующийДок = НайтиСуществующийДокументНакладной(ДанныеНакладной.id);',
  'Возврат СуществующийДок;',
  'НовыйДокумент = Документы.ПриходнаяНакладная.СоздатьДокумент();',
  '\t// Комментарий с ID накладной',
  '\t// Направление деятельности',
  '\t// 2.7 Запись и проведение документа',
  'НовыйДокумент.Записать(РежимЗаписиДокумента.Проведение);',
  '// ПОИСК / СОЗДАНИЕ КОНТРАГЕНТА',
].join('\r\n');

describe('MAG 1.1', () => {
  it('uses the locked write for both modes and keeps confirmation on replay', () => {
    const updated = patchMag(legacy);
    expect(updated).toContain('"X-ScanFlow-Idempotency", "sfid-v1"');
    expect(updated).toContain('"X-API-Key", КОНСТ_КлючAPI()');
    expect(updated).not.toContain('ОтладкаЛог');
    expect(updated).toContain('?(Повтор, 0, ПрикрепитьФотоНакладной');
    expect(updated).toContain('ПодтвердитьЗагрузку(ДанныеНакладной.id);');
    expect(updated.match(/Возврат ЗаписатьПриходScanFlow\(/g)).toHaveLength(2);
    expect(updated.match(/НовыйДокумент\.Записать\(/g)).toHaveLength(1);
    expect(updated).toMatch(/Блокировка\.Заблокировать\(\);[^]*Ссылка = НайтиСуществующийДокументНакладной\(Ид\);[^]*Если Не Повтор Тогда[^]*НовыйДокумент\.Записать\(Режим\);[^]*ЗафиксироватьТранзакцию\(\);/);
    expect(() => patchMag(updated)).toThrow();
  });

  it('refuses another handler or an extra unguarded write', () => {
    expect(() => patchMag(legacy.replace('/api/invoices/', '/api/onec/exchange/invoices/'))).toThrow();
    expect(() => patchMag(legacy + '\nНовыйДокумент.Записать(РежимЗаписиДокумента.Запись);')).toThrow();
  });
});
