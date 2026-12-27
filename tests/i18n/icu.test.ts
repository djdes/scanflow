import { describe, expect, it } from 'vitest';
import { formatMessage, messageArguments, placeholderNames } from '../../src/i18n/icu';

describe('icu message helpers', () => {
  it('extracts sorted argument signatures including tags and plural/select', () => {
    expect(messageArguments('Привет, <b>{name}</b>: {count, plural, one {# файл} few {# файла} other {# файлов}}'))
      .toEqual(['b:tag', 'count:cardinal', 'name:argument']);
    expect(placeholderNames('Лимит {limit} для {name}')).toEqual(['limit', 'name']);
  });

  it('rejects malformed placeholders and mismatched tags', () => {
    expect(() => messageArguments('{unclosed')).toThrow();
    expect(() => messageArguments('<b>text</i>')).toThrow();
    expect(() => messageArguments('{n, plural, one {one}}')).toThrow();
  });

  it('formats simple, plural and select messages per locale', () => {
    const tpl = '{count, plural, one {# file} other {# files}} for {name}';
    expect(formatMessage(tpl, { count: 1, name: 'Ana' }, 'en')).toBe('1 file for Ana');
    expect(formatMessage(tpl, { count: 5, name: 'Ana' }, 'en')).toBe('5 files for Ana');
    expect(formatMessage('{k, select, a {Alpha} other {Other}}', { k: 'a' }, 'en')).toBe('Alpha');
  });
});
