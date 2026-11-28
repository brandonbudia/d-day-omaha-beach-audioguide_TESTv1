import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rmdir, statfs, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const maxInputBytes = 30 * 1024 ** 2;
const pcmBytesPerSecond = 16_000 * 2;
const rates = [44100, 48000, 32000];
const bitratesMpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const bitratesOther = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3FrameOffset(file: Buffer) {
  if (file.toString('ascii', 0, 3) !== 'ID3') return 0;
  const sizes = file.subarray(6, 10);
  const version = file[3];
  if (sizes.length !== 4 || version < 2 || version > 4 || sizes.some((part) => part >= 128)) throw new Error('En-tête ID3 du MP3 invalide.');
  const offset = 10 + sizes.reduce((size, part) => size * 128 + part, 0);
  if (version !== 4 || !(file[5] & 0x10)) return offset;
  if (file.toString('ascii', offset, offset + 3) !== '3DI') throw new Error('Pied ID3 du MP3 invalide.');
  return offset + 10;
}

function mp3Frame(file: Buffer, offset: number) {
  const header = file[offset + 1];
  const attributes = file[offset + 2];
  const version = (header >> 3) & 3;
  if (offset + 4 > file.length || file[offset] !== 0xff || (header & 0xe0) !== 0xe0 || version === 1 || ((header >> 1) & 3) !== 1) return null;
  const mpeg1 = version === 3;
  const bitrate = (mpeg1 ? bitratesMpeg1 : bitratesOther)[attributes >> 4];
  const sampleRate = rates[(attributes >> 2) & 3] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  if (!bitrate || !sampleRate) return null;
  const bytes = Math.floor((mpeg1 ? 144000 : 72000) * bitrate / sampleRate) + ((attributes >> 1) & 1);
  return { version, sampleRate, samples: mpeg1 ? 1152 : 576, bytes };
}

/** Duration implied by the whole supported stream, not an estimate from the first bitrate. */
export function inspectEncodedMp3(input: Uint8Array) {
  if (!input.byteLength || input.byteLength > maxInputBytes) throw new Error('Le MP3 est vide ou dépasse 30 Mio.');
  const file = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let offset = mp3FrameOffset(file);
  const end = file.length >= 128 && file.toString('ascii', file.length - 128, file.length - 125) === 'TAG' ? file.length - 128 : file.length;
  let frameCount = 0;
  let samples = 0;
  const initial = mp3Frame(file, offset);
  while (initial && offset < end) {
    const frame = mp3Frame(file, offset);
    if (!frame || frame.sampleRate !== initial.sampleRate || frame.version !== initial.version || offset + frame.bytes > end) break;
    offset += frame.bytes;
    samples += frame.samples;
    frameCount += 1;
  }
  if (!initial || frameCount < 2 || offset !== end) throw new Error('Le MP3 contient des trames tronquées, incompatibles ou non prises en charge.');
  return { encodedDurationSeconds: samples / initial.sampleRate, frameSeconds: initial.samples / initial.sampleRate };
}

async function readPcmDuration(path: string) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(24);
    await file.read(header, 0, 12, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Le décodeur n’a pas produit de WAV.');
    let bytesPerSecond = 0;
    for (let offset = 12; offset + 8 <= size;) {
      await file.read(header, 0, 8, offset);
      const type = header.toString('ascii', 0, 4);
      const length = header.readUInt32LE(4);
      const next = offset + 8 + length + length % 2;
      if (next > size) break;
      if (type === 'fmt ' && length >= 16) {
        await file.read(header, 0, 16, offset + 8);
        if (header.readUInt16LE(0) !== 1 || header.readUInt32LE(8) !== pcmBytesPerSecond) throw new Error('Format PCM inattendu après décodage.');
        bytesPerSecond = header.readUInt32LE(8);
      } else if (type === 'data' && bytesPerSecond && length > 0 && length % 2 === 0) {
        return length / bytesPerSecond;
      }
      offset = next;
    }
    throw new Error('La sortie PCM est vide ou incomplète.');
  } finally { await file.close(); }
}

async function decodeOnWindows(file: Buffer, encodedSeconds: number) {
  if (process.platform !== 'win32') throw new Error('Le décodeur indépendant Windows Media Foundation est indisponible sur cet hôte.');
  const directory = await mkdtemp(join(tmpdir(), 'dday-editorial-audio-'));
  const source = join(directory, 'input.mp3');
  const decoded = join(directory, 'decoded.wav');
  try {
    const free = await statfs(directory);
    if (free.bavail * free.bsize < file.byteLength + Math.ceil(encodedSeconds * pcmBytesPerSecond) + 1024 ** 2) {
      throw new Error('Espace temporaire insuffisant pour vérifier le décodage.');
    }
    await writeFile(source, file, { flag: 'wx' });
    await writeFile(decoded, '', { flag: 'wx' });
    const script = await readFile(new URL('./decode-audio.ps1', import.meta.url), 'utf8');
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    try {
      await execute(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        timeout: 120_000, windowsHide: true, maxBuffer: 64 * 1024,
        env: { ...process.env, DDAY_AUDIO_INSPECTION_INPUT: source, DDAY_AUDIO_INSPECTION_OUTPUT: decoded },
      });
    } catch (error) {
      throw new Error('Le décodage indépendant du MP3 a échoué ou le décodeur Windows est indisponible.', { cause: error });
    }
    return await readPcmDuration(decoded);
  } finally {
    await Promise.all([unlink(source).catch(() => {}), unlink(decoded).catch(() => {})]);
    await rmdir(directory).catch(() => {});
  }
}

/** Server-side validation of the exact bytes, before a candidate can use them. */
export async function inspectEditorialMp3(input: Uint8Array) {
  const { encodedDurationSeconds, frameSeconds } = inspectEncodedMp3(input);
  const bytes = Buffer.from(input);
  const durationSeconds = await decodeOnWindows(bytes, encodedDurationSeconds);
  // Encoded frames can include a header and encoder delay/padding removed during decoding.
  if (Math.abs(durationSeconds - encodedDurationSeconds) > Math.max(0.15, 4 * frameSeconds)) {
    throw new Error('La durée décodée est incohérente avec les trames du MP3.');
  }
  return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), durationSeconds };
}
