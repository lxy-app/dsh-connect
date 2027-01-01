import assert from 'node:assert/strict';
import test from 'node:test';

import { markdownInlineToPlainText, markdownToPlainText, markdownToSpeechText, parseInline } from './markdown';

test('Markdown images remain image nodes with their destination and alt text', () => {
  assert.deepEqual(parseInline('![小猫图片](dsh-attachment://att_b7Qk2m9xT4pL0rVc8sN1)'), [{
    type: 'image',
    href: 'dsh-attachment://att_b7Qk2m9xT4pL0rVc8sN1',
    alt: '小猫图片',
  }]);
});

test('ordinary Markdown links keep their existing node shape', () => {
  assert.deepEqual(parseInline('[项目](https://example.com)'), [{
    type: 'link',
    href: 'https://example.com',
    children: [{ type: 'text', text: '项目' }],
  }]);
});

test('image alt text remains readable in collapsed text and TTS projections', () => {
  assert.equal(
    markdownToPlainText('已生成：\n\n![小猫图片](dsh-attachment://att_b7Qk2m9xT4pL0rVc8sN1)'),
    '已生成：\n\n🖼 小猫图片',
  );
});

test('table width estimates use visible inline text instead of Markdown destinations and markers', () => {
  assert.equal(
    markdownInlineToPlainText('**粗体** [短](https://example.com/very/long/path) `code` ![示意图](dsh-attachment://att_123)'),
    '粗体 短 code 🖼 示意图',
  );
});

test('speech text keeps prose and list items while skipping code blocks, tables, images and formulas', () => {
  const source = [
    '# 执行结论',
    '',
    '已确认 **GitHub 登录可用**，分支为 `fix/demo`，参考 [PR #159](https://github.com/lxy-app/dsh-connect/pull/159)。',
    '',
    '```bash',
    'git push origin secret-branch',
    '```',
    '',
    '- 标题：修复重启恢复',
    '- 状态：OPEN / MERGEABLE',
    '',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '![截图](dsh-attachment://att_123) ![alt](https://example.com/a.png)',
    '',
    '公式 $$E = mc^2$$ 与 $x+y$ 以及价格 $20 and $30 保留可读文字。',
  ].join('\n');
  const speech = markdownToSpeechText(source);
  assert.ok(speech.includes('执行结论'));
  assert.ok(speech.includes('已确认 GitHub 登录可用，分支为 fix/demo，参考 PR #159。'));
  assert.ok(speech.includes('标题：修复重启恢复\n状态：OPEN / MERGEABLE'));
  assert.ok(speech.includes('公式  与 x+y 以及价格 $20 and $30 保留可读文字。') || speech.includes('公式 与 x+y 以及价格 $20 and $30 保留可读文字。'));
  assert.equal(speech.includes('git push'), false);
  assert.equal(speech.includes('列 A'), false);
  assert.equal(speech.includes('截图'), false);
  assert.equal(speech.includes('example.com/a.png'), false);
  assert.equal(speech.includes('E = mc^2'), false);
});

test('speech text returns empty for code-only or image-only replies', () => {
  assert.equal(markdownToSpeechText('```ts\nconst a = 1;\n```'), '');
  assert.equal(markdownToSpeechText('![图](dsh-attachment://att_1)'), '');
});
