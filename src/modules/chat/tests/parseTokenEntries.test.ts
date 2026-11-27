import { expect, test } from 'vitest';
import { parseTokenEntries } from '@/modules/chat/utils/parseTokenEntries';

test('JSON flattens nested arrays and objects, preserves string values and skips null', () => {
  expect(parseTokenEntries(JSON.stringify([null, { gcp: { client_email: " a\n'b$ " }, FLAG: true }, [0, '']]))).toEqual([
    { name: 'TOKEN_2_gcp_client_email', value: " a\n'b$ " },
    { name: 'TOKEN_2_FLAG', value: 'true' },
    { name: 'TOKEN_3_1', value: '0' },
    { name: 'TOKEN_3_2', value: '' },
  ]);
  expect(parseTokenEntries('{"list":[1,null,3]}').map(entry => entry.name)).toEqual(['list_1', 'list_3']);
  expect(parseTokenEntries('{}')).toEqual([]);
});

test('normalizes identifiers and disambiguates generated, nested and reserved names', () => {
  const json = '{"9-A":1,"9_A":2,"x_2":3,"x":{"y":4},"x_y":5,"":6,"MiXeD🙂":7}';
  expect(parseTokenEntries(json, ['_9_A_2']).map(entry => entry.name))
    .toEqual(['_9_A', '_9_A_3', 'x_2', 'x_y', 'x_y_2', '_', 'MiXeD_']);
});

test('assignment mode requires all nonempty lines and strips only paired outer quotes', () => {
  expect(parseTokenEntries("export KEY=' a,; b ' \r\n\nother: \"x=y:z\"\rKEY=unmatched'")).toEqual([
    { name: 'KEY', value: ' a,; b ' },
    { name: 'other', value: 'x=y:z' },
    { name: 'KEY_2', value: "unmatched'" },
  ]);
  expect(parseTokenEntries('A=one\nloose').map(entry => entry.value)).toEqual(['A=one', 'loose']);
});

test('fallback splits all delimiters and gives a single token the unnumbered name', () => {
  expect(parseTokenEntries(' ;a, b;\nc\td,, ')).toEqual(
    ['a', 'b', 'c', 'd'].map((value, i) => ({ name: `TOKEN_${i + 1}`, value })),
  );
  expect(parseTokenEntries('  single;')).toEqual([{ name: 'TOKEN', value: 'single' }]);
  expect(parseTokenEntries(' , ; ')).toEqual([]);
});
