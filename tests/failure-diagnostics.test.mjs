import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
const start = source.indexOf('function recordingFailureDiagnostic(');
const end = source.indexOf('\n\nasync function saveTranscriptRow', start);
assert.ok(start >= 0 && end > start, 'Recording failure helper is present');
const helper = vm.runInNewContext(source.slice(start, end) + '\nrecordingFailureDiagnostic');
const result = helper(new Error('download timed out https://files.example/opaque?token=secret'), 'row-save', {
  key: 'opaque-recording-row-7', meta: { title: 'private meeting title' },
}, 2, 4);
assert.deepEqual(JSON.parse(JSON.stringify(result)), {
  stage: 'row-save', category: 'file-save', error: 'download timed out [redacted-url]',
  sourceId: 'opaque-recording-row-7', page: 2, itemIndex: 5,
});
assert.equal(JSON.stringify(result).includes('private meeting title'), false, 'Recording log omits titles');
console.log('failure-diagnostics.test.mjs: all tests passed');
