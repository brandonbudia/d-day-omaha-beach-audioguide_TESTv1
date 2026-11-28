import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { decodeMp3WithFfmpeg, inspectEditorialMp3, inspectEncodedMp3 } from '../tools/editorial/audio-duration';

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

function fakeFfmpeg() {
  const signals: NodeJS.Signals[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill(signal: NodeJS.Signals) {
      signals.push(signal);
      return true;
    },
  });
  return { child, signals };
}

test('FFmpeg receives the original bytes and reports duration from mono PCM without a shell', async () => {
  const { child, signals } = fakeFfmpeg();
  const input = syntheticFrame();
  const received: Buffer[] = [];
  const executable = '/opt/local tools/ffmpeg';
  const result = decodeMp3WithFfmpeg(input, 1, {
    executable,
    launch(path, args, options) {
      assert.equal(path, executable);
      assert.deepEqual(options, { shell: false, stdio: 'pipe', env: { LC_ALL: 'C' } });
      assert.deepEqual(args.slice(args.indexOf('-protocol_whitelist'), args.indexOf('-map')),
        ['-protocol_whitelist', 'pipe', '-f', 'mp3', '-i', 'pipe:0']);
      assert.deepEqual(args.slice(-9), ['-c:a', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1']);
      child.stdin.on('data', (chunk: Buffer) => received.push(chunk));
      return child;
    },
  });
  child.stdout.write(Buffer.alloc(7001));
  child.stdout.write(Buffer.alloc(8999));
  child.emit('close', 0, null);

  assert.equal(await result, 0.5);
  assert.deepEqual(Buffer.concat(received), input);
  assert.deepEqual(signals, []);
});

test('FFmpeg refuses a relative executable path and fails when the executable is missing', async () => {
  await assert.rejects(decodeMp3WithFfmpeg(syntheticFrame(), 1, {
    executable: 'ffmpeg',
    launch() { assert.fail('A relative executable must never be launched'); },
  }), /chemin absolu/);

  const { child } = fakeFfmpeg();
  const missing = decodeMp3WithFfmpeg(syntheticFrame(), 1, { executable: '/usr/bin/ffmpeg', launch: () => child });
  child.emit('error', new Error('ENOENT'));
  await assert.rejects(missing, /indisponible|n’est pas disponible/);
});

test('FFmpeg aborts when decoded PCM exceeds the duration budget', async () => {
  const { child, signals } = fakeFfmpeg();
  const result = decodeMp3WithFfmpeg(syntheticFrame(), 0.001, { executable: '/usr/bin/ffmpeg', launch: () => child });
  child.stdout.write(Buffer.alloc(34));
  await assert.rejects(result, /budget de durée/);
  assert.deepEqual(signals, ['SIGKILL']);
});

test('FFmpeg rejects failed exits, error diagnostics and invalid PCM even if it receives bytes', async () => {
  for (const { status, pcmBytes, diagnostics } of [
    { status: 1, pcmBytes: 8, diagnostics: false },
    { status: 0, pcmBytes: 8, diagnostics: true },
    { status: 0, pcmBytes: 7, diagnostics: false },
    { status: 0, pcmBytes: 0, diagnostics: false },
  ]) {
    const { child } = fakeFfmpeg();
    const result = decodeMp3WithFfmpeg(syntheticFrame(), 1, { executable: '/usr/bin/ffmpeg', launch: () => child });
    child.stdout.write(Buffer.alloc(pcmBytes));
    if (diagnostics) child.stderr.write('invalid frame');
    child.emit('close', status, null);
    await assert.rejects(result, /sortie PCM complète et valide/);
  }
});

test('FFmpeg aborts when error diagnostics exceed their byte limit', async () => {
  const { child, signals } = fakeFfmpeg();
  const result = decodeMp3WithFfmpeg(syntheticFrame(), 1, { executable: '/usr/bin/ffmpeg', launch: () => child });
  child.stderr.write(Buffer.alloc(64 * 1024 + 1));
  await assert.rejects(result, /limite de diagnostics/);
  assert.deepEqual(signals, ['SIGKILL']);
});

test('FFmpeg aborts a stalled decoder at its timeout', async () => {
  const { child, signals } = fakeFfmpeg();
  await assert.rejects(decodeMp3WithFfmpeg(syntheticFrame(), 1, {
    executable: '/usr/bin/ffmpeg', launch: () => child, timeoutMs: 5,
  }), /dépassé le délai/);
  assert.deepEqual(signals, ['SIGKILL']);
});
