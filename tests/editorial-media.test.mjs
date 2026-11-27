import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectMedia } from '../tools/editorial/media.mjs';

// These tests check structure and identity. Small structural fixtures without real
// compressed pixels or sound deliberately do not prove that a browser can decode them.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYsAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9', 'hex');
const webp = Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex');
const mp3Frame = Buffer.alloc(417);
Buffer.from([0xff, 0xfb, 0x90, 0x64]).copy(mp3Frame);
const mp3 = Buffer.concat([mp3Frame, mp3Frame]);

const makeFile = (content, name, type = '') => new File([content], name, { type });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('images require matching structure and extension and return canonical MIME and exact SHA-256', async () => {
  for (const [body, name, mime] of [
    [png, 'Pièce 23.PNG', 'image/png'],
    [jpeg, 'Vitrine.jpg', 'image/jpeg'],
    [jpeg, 'Vitrine.jpeg', 'image/jpeg'],
    [webp, 'Détail.webp', 'image/webp'],
  ]) {
    assert.deepEqual(await inspectMedia(makeFile(body, name, 'application/octet-stream'), 'image'), {
      name, mime, bytes: body.byteLength, sha256: sha256(body),
    });
  }
});

test('a named Blob and a Node File share the same local interface', async () => {
  const blob = Object.assign(new Blob([png]), { name: 'Brouillon.png' });
  assert.equal((await inspectMedia(blob, 'image')).sha256, sha256(png));
  await assert.rejects(inspectMedia(new Blob([png]), 'image'), /nom valide/);
});

test('MP3 recognizes consecutive Layer III frames with or without a bounded ID3 tag', async () => {
  const id3 = Buffer.from('4944330400100000000033444904001000000000', 'hex');
  for (const body of [mp3, Buffer.concat([id3, mp3])]) {
    assert.deepEqual(await inspectMedia(makeFile(body, 'Aperçu.MP3'), 'audio'), {
      name: 'Aperçu.MP3', mime: 'audio/mpeg', bytes: body.byteLength, sha256: sha256(body),
    });
  }
  assert.notEqual((await inspectMedia(makeFile(mp3, 'Aperçu.mp3'), 'audio')).sha256, sha256(Buffer.concat([id3, mp3])));
});

test('unsupported formats and active documents are refused even with plausible names or reported MIME', async () => {
  await assert.rejects(inspectMedia(makeFile('<svg/>', 'image.svg', 'image/png'), 'image'), /PNG, JPEG ou WebP/);
  await assert.rejects(inspectMedia(makeFile('<!doctype html><p>texte', 'image.png', 'image/png'), 'image'), /structure/);
  await assert.rejects(inspectMedia(makeFile('<svg/>', 'image.jpeg', 'image/jpeg'), 'image'), /structure/);
  await assert.rejects(inspectMedia(makeFile(jpeg, 'image.webp', 'image/webp'), 'image'), /structure/);
  await assert.rejects(inspectMedia(makeFile(mp3, 'piste.wav', 'audio/mpeg'), 'audio'), /fichier MP3/);
  await assert.rejects(inspectMedia(makeFile(png, 'image.mp3', 'audio/mpeg'), 'audio'), /structure/);
});

test('format markers alone and truncated containers are insufficient', async () => {
  for (const [body, name, kind] of [
    [png.subarray(0, 40), 'image.png', 'image'],
    [jpeg.subarray(0, -2), 'image.jpg', 'image'],
    [webp.subarray(0, -1), 'image.webp', 'image'],
    [Buffer.from('49443304000000000000', 'hex'), 'audio.mp3', 'audio'],
    [mp3Frame, 'audio.mp3', 'audio'],
    [mp3.subarray(0, -1), 'audio.mp3', 'audio'],
    [Buffer.concat([Buffer.from('49443304000080000000', 'hex'), mp3]), 'audio.mp3', 'audio'],
  ]) {
    await assert.rejects(inspectMedia(makeFile(body, name), kind), /structure/, name);
  }
});

test('size, name and kind checks precede reading the bytes', async () => {
  const unread = (name, size) => ({ name, size, arrayBuffer: () => assert.fail('Les octets ne doivent pas être lus') });
  await assert.rejects(inspectMedia(unread('image.jpg', 10 * 1024 ** 2 + 1), 'image'), /10 Mio/);
  await assert.rejects(inspectMedia(unread('audio.mp3', 30 * 1024 ** 2 + 1), 'audio'), /30 Mio/);
  await assert.rejects(inspectMedia(unread('audio.mp3', 0), 'audio'), /vide/);
  await assert.rejects(inspectMedia(unread('dossier/image.png', png.length), 'image'), /nom valide/);
  await assert.rejects(inspectMedia(unread('fichier.png', png.length), 'video'), /non pris en charge/);
});

test('refused file access and inconsistent byte counts get localized diagnostics', async () => {
  await assert.rejects(inspectMedia({ name: 'image.png', size: 10, async arrayBuffer() { throw new Error('file missing'); } }, 'image'), /Impossible de lire le fichier/);
  await assert.rejects(inspectMedia({ name: 'image.png', size: 10, async arrayBuffer() { return new ArrayBuffer(1); } }, 'image'), /taille des octets lus/);
});
