import test from 'node:test';
import assert from 'node:assert/strict';
import { timedCaptions } from '../classic/apps/web/src/services/transcription/timed-captions.ts';

test('caption text and cue boundaries preserve Chinese punctuation, word timing and pauses', () => {
  const captions = timedCaptions({ text: '你好，世界。 再见！', words: [
    { text: '你好', startSeconds: 0.1, endSeconds: 0.5 },
    { text: '世界', startSeconds: 0.55, endSeconds: 1.1 },
    { text: '再见', startSeconds: 2, endSeconds: 3 },
  ] });
  assert.deepEqual(captions.map(cue => [cue.startTime, cue.duration]), [[0.1, 1], [2, 1]]);
  assert.deepEqual(captions.map(cue => cue.text), ['你好，世界。', '再见！']);
});
