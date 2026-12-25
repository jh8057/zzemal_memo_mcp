import { expect, test } from 'vitest';
import { matchesAll, previewAround, searchWords } from '../src/search-text.js';

test('splits a query into words without case, repeats or decomposed Korean', () => {
  expect(searchWords('  Redis\n회의  redis '.normalize('NFD'))).toEqual(['redis', '회의']);
});

test('needs every word, in any of the texts', () => {
  const texts = ['Upstash 요금 정리', '업무'.normalize('NFD')];
  expect(matchesAll(searchWords('upstash 업무'), texts)).toBe(true);
  expect(matchesAll(searchWords('요금 STASH'), texts)).toBe(true);
  expect(matchesAll(searchWords('upstash 회의'), texts)).toBe(false);
});

test('shows the text around the first match', () => {
  const content = `${'가'.repeat(300)}🥛우유🥛${'나'.repeat(300)}`;
  expect(previewAround(content, ['나나', '우유'], 200)).toEqual({
    preview: `${'가'.repeat(49)}🥛우유🥛${'나'.repeat(147)}`,
    truncated: true,
  });
});

test('starts at the beginning when the match is near it or only in a tag', () => {
  const content = `메모 ${'가'.repeat(300)}`;
  const preview = `메모 ${'가'.repeat(197)}`;
  expect(previewAround(content, ['메모'], 200)).toEqual({ preview, truncated: true });
  expect(previewAround(content, ['없음'], 200)).toEqual({ preview, truncated: true });
  expect(previewAround('짧은 글', ['글'], 200)).toEqual({ preview: '짧은 글', truncated: false });
});

test('fills the preview when the match is near the end', () => {
  const content = `${'가'.repeat(300)}끝`;
  expect(previewAround(content, ['끝'], 200).preview).toBe(`${'가'.repeat(199)}끝`);
});

test('finds the right place after letters whose lower case is longer', () => {
  const content = `${'İ'.repeat(300)}milk${'-'.repeat(300)}`;
  expect(previewAround(content, ['milk'], 200).preview).toBe(
    `${'İ'.repeat(50)}milk${'-'.repeat(146)}`,
  );
});
