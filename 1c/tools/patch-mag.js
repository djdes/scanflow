// MAG 1.0 uses the original /api/invoices protocol and its own UNF fields.
// Patch the module from the private backup in memory. Never print its contents.
const fs = require('node:fs');
const path = require('node:path');

module.exports = function patchMag(original) {
  let source = original.replace(/\r\n/g, '\n');
  const replaceOnce = (anchor, replacement) => {
    if (source.split(anchor).length !== 2) throw new Error('неожиданная версия модуля MAG: ' + anchor);
    source = source.replace(anchor, () => replacement);
  };
  const replaceSection = (start, end, replacement) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    if (from < 0 || to < 0 || source.lastIndexOf(start) !== from) throw new Error('нет секции MAG: ' + start);
    source = source.slice(0, from) + replacement + source.slice(to);
  };

  replaceOnce('Вставить("Версия", "1.0")', 'Вставить("Версия", "1.1")');
  const pending = 'Запрос = Новый HTTPЗапрос("/api/invoices/pending");';
  replaceOnce(pending, pending + '\n\tЗапрос.Заголовки.Вставить("X-ScanFlow-Idempotency", "sfid-v1");');
  // Remove legacy diagnostics containing the API key or its prefix.
  source = source.replace(/^.*(?:ОтладкаЛог|Отчёт\.Добавить).*КОНСТ_КлючAPI\(\).*\n/gm, '');

  replaceOnce('СозданныйДокумент = СоздатьПриходнуюНакладную(ДанныеНакладной);',
    'Повтор = Ложь;\n\t\t\tСозданныйДокумент = СоздатьПриходнуюНакладную(ДанныеНакладной, Повтор);');
  replaceOnce('Функция СоздатьПриходнуюНакладную(ДанныеНакладной)',
    'Функция СоздатьПриходнуюНакладную(ДанныеНакладной, Повтор)');
  replaceOnce('Возврат СуществующийДок;', 'Повтор = Истина;\n\t\tВозврат СуществующийДок;');
  replaceOnce('КолФото = ПрикрепитьФотоНакладной(ДанныеНакладной.id, СозданныйДокумент);',
    'КолФото = ?(Повтор, 0, ПрикрепитьФотоНакладной(ДанныеНакладной.id, СозданныйДокумент));');

  const create = 'НовыйДокумент = Документы.ПриходнаяНакладная.СоздатьДокумент();';
  replaceOnce(create, create + '\n\tНовыйДокумент.УстановитьСсылкуНового(СсылкаПриходаScanFlow(ДанныеНакладной.id));');
  replaceSection('\t// Комментарий с ID накладной', '\t// Направление деятельности',
    '\tНовыйДокумент.Комментарий = "Загружено из scanflow.ru #sfid:" + Формат(ДанныеНакладной.id, "ЧГ=0") + "#";\n\n');
  const guard = fs.readFileSync(path.join(__dirname, 'mag-import.bsl'), 'utf8');
  replaceSection('\t// 2.7 Запись и проведение документа', '// ПОИСК / СОЗДАНИЕ КОНТРАГЕНТА', [
    '\tПопытка',
    '\t\tВозврат ЗаписатьПриходScanFlow(НовыйДокумент, ДанныеНакладной.id, РежимЗаписиДокумента.Проведение, Повтор);',
    '\tИсключение',
    '\t\tВозврат ЗаписатьПриходScanFlow(НовыйДокумент, ДанныеНакладной.id, РежимЗаписиДокумента.Запись, Повтор);',
    '\tКонецПопытки;',
    'КонецФункции', '', guard, '',
  ].join('\n'));
  if (source.includes('НовыйДокумент.Записать(РежимЗаписиДокумента.')
      || !source.includes('СуществующийДок = НайтиСуществующийДокументНакладной(ДанныеНакладной.id);')) {
    throw new Error('неожиданный путь записи MAG');
  }
  return source;
};
