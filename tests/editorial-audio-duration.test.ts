import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectEditorialMp3, inspectEncodedMp3 } from '../tools/editorial/audio-duration';

function syntheticFrame(bitrateIndex = 9, length = 417) {
  const frame = Buffer.alloc(length);
  frame.set([0xff, 0xfb, bitrateIndex << 4, 0x64]);
  return frame;
}

test('the encoded duration counts all complete Layer III frames, including different bitrates and ID3', () => {
  const id3v2 = Buffer.from('49443303000000000000', 'hex');
  const id3v1 = Buffer.alloc(128);
  id3v1.write('TAG');
  const stream = Buffer.concat([id3v2, syntheticFrame(), syntheticFrame(10, 522), syntheticFrame(), id3v1]);
  assert.deepEqual(inspectEncodedMp3(stream), { encodedDurationSeconds: 3456 / 44100, frameSeconds: 1152 / 44100 });
});

test('a damaged tail does not pass solely because the first two MP3 frames are present', () => {
  const frame = syntheticFrame();
  assert.throws(() => inspectEncodedMp3(Buffer.concat([frame, frame, frame.subarray(0, -1)])), /tronquées/);
  assert.throws(() => inspectEncodedMp3(Buffer.concat([frame, frame, Buffer.from('autre contenu')])), /incompatibles/);
  assert.throws(() => inspectEncodedMp3(Buffer.alloc(3)), /non prises en charge/);
});

test('Windows decodes a synthetic silent MP3 to PCM and the SHA is that of the input bytes', { skip: process.platform !== 'win32' }, async () => {
  // Synthetic frames representing silence, no existing audio is used for this test.
  const encoded = Buffer.concat(Array.from({ length: 8 }, () => syntheticFrame()));
  const decoded = await inspectEditorialMp3(encoded);
  assert.equal(decoded.sha256, createHash('sha256').update(encoded).digest('hex'));
  assert.equal(decoded.bytes, encoded.byteLength);
  assert.ok(decoded.durationSeconds > 0.15 && decoded.durationSeconds < 0.25, JSON.stringify(decoded));
});
