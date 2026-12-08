import test from 'node:test';
import assert from 'node:assert/strict';
import { showMediaUploadToast } from '../classic/apps/web/src/media/upload-toast.ts';

test('an upload finishes when the window receives no animation frames', async () => {
  const uploaded = { uploadedCount: 1, assetNames: ['clip.mp4'] };
  const result = await showMediaUploadToast({
    filesCount: 1,
    promise: async () => uploaded,
  });
  assert.deepEqual(result, uploaded);
});
