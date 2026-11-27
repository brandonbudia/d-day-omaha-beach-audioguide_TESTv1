const limits = { image: 10 * 1024 ** 2, audio: 30 * 1024 ** 2 };

function matchBytes(bytes, offset, signature) {
  return signature.every((value, index) => bytes[offset + index] === value);
}

function matchAscii(bytes, offset, value) {
  return [...value].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
}

function looksLikePng(bytes, view) {
  if (bytes.length < 33 || !matchBytes(bytes, 0, [137, 80, 78, 71, 13, 10, 26, 10]) ||
      view.getUint32(8) !== 13 || !matchAscii(bytes, 12, 'IHDR') || !view.getUint32(16) || !view.getUint32(20)) return false;
  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const next = offset + length + 12;
    if (next > bytes.length) return false;
    if (matchAscii(bytes, offset + 4, 'IDAT') && length > 0) hasImageData = true;
    if (matchAscii(bytes, offset + 4, 'IEND')) return hasImageData && length === 0 && next === bytes.length;
    offset = next;
  }
  return false;
}

function looksLikeJpeg(bytes, view) {
  if (!matchBytes(bytes, 0, [0xff, 0xd8]) || !matchBytes(bytes, bytes.length - 2, [0xff, 0xd9])) return false;
  let hasFrame = false;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length - 2) return false;
    const length = view.getUint16(offset);
    const next = offset + length;
    if (length < 2 || next > bytes.length - 2) return false;
    if (marker === 0xda) return hasFrame && length >= 8 && next < bytes.length - 2;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const components = bytes[offset + 7];
      if (length < 11 || length !== 8 + 3 * components || !view.getUint16(offset + 3) || !view.getUint16(offset + 5)) return false;
      hasFrame = true;
    }
    offset = next;
  }
  return false;
}

function looksLikeWebp(bytes, view) {
  if (bytes.length < 20 || !matchAscii(bytes, 0, 'RIFF') || !matchAscii(bytes, 8, 'WEBP') ||
      view.getUint32(4, true) + 8 !== bytes.length) return false;
  let hasImageData = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset + 4, true);
    const next = offset + 8 + length + length % 2;
    if (next > bytes.length) return false;
    if (matchAscii(bytes, offset, 'VP8 ') && length >= 10 && matchBytes(bytes, offset + 11, [0x9d, 1, 0x2a])) hasImageData = true;
    if (matchAscii(bytes, offset, 'VP8L') && length >= 5 && bytes[offset + 8] === 0x2f) hasImageData = true;
    if (matchAscii(bytes, offset, 'ANMF') && length > 24) hasImageData = true;
    offset = next;
  }
  return hasImageData && offset === bytes.length;
}

const mpeg1Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const otherMpegBitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const baseSampleRates = [44100, 48000, 32000];

function mp3Frame(bytes, offset) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null;
  const header = bytes[offset + 1];
  const attributes = bytes[offset + 2];
  const version = (header >> 3) & 3;
  if (version === 1 || ((header >> 1) & 3) !== 1) return null;
  const bitrate = (version === 3 ? mpeg1Bitrates : otherMpegBitrates)[attributes >> 4];
  const sampleRate = baseSampleRates[(attributes >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  if (!bitrate || !sampleRate) return null;
  const size = Math.floor((version === 3 ? 144000 : 72000) * bitrate / sampleRate) + ((attributes >> 1) & 1);
  return offset + size <= bytes.length ? { size, version, sampleRate } : null;
}

function looksLikeMp3(bytes) {
  let offset = 0;
  if (matchAscii(bytes, 0, 'ID3')) {
    const tagSize = bytes.subarray(6, 10);
    const version = bytes[3];
    if (tagSize.length !== 4 || version < 2 || version > 4 || tagSize.some((value) => value >= 128)) return false;
    offset = 10 + tagSize.reduce((size, value) => size * 128 + value, 0);
    if (version === 4 && (bytes[5] & 0x10)) {
      if (!matchAscii(bytes, offset, '3DI')) return false;
      offset += 10;
    }
  }
  const first = mp3Frame(bytes, offset);
  const second = first && mp3Frame(bytes, offset + first.size);
  return Boolean(second && second.version === first.version && second.sampleRate === first.sampleRate);
}

const imageFormats = {
  png: { mime: 'image/png', matches: looksLikePng },
  jpg: { mime: 'image/jpeg', matches: looksLikeJpeg },
  jpeg: { mime: 'image/jpeg', matches: looksLikeJpeg },
  webp: { mime: 'image/webp', matches: looksLikeWebp },
};
const audioFormats = { mp3: { mime: 'audio/mpeg', matches: looksLikeMp3 } };

/** Inspect a named File or Blob locally. Header checks and hashing do not decode the media. */
export async function inspectMedia(file, kind) {
  if (kind !== 'image' && kind !== 'audio') throw new Error('Type de média non pris en charge.');
  const { name, size } = file ?? {};
  if (typeof name !== 'string' || !name.trim() || /[/\\\u0000-\u001f\u007f]/u.test(name) || typeof file.arrayBuffer !== 'function') {
    throw new Error('Sélectionnez un fichier portant un nom valide.');
  }
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Le fichier est vide ou sa taille est invalide.');
  if (size > limits[kind]) throw new Error(`Le fichier dépasse ${kind === 'image' ? '10' : '30'} Mio.`);
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  const formats = kind === 'image' ? imageFormats : audioFormats;
  if (!Object.hasOwn(formats, extension)) throw new Error(kind === 'image' ? 'Sélectionnez une image PNG, JPEG ou WebP.' : 'Sélectionnez un fichier MP3.');
  const format = formats[extension];

  let data;
  try { data = await file.arrayBuffer(); }
  catch { throw new Error('Impossible de lire le fichier.'); }
  if (data?.byteLength !== size) throw new Error('La taille des octets lus diffère de la taille du fichier.');
  if (!format.matches(new Uint8Array(data), new DataView(data))) {
    throw new Error('La structure du fichier ne correspond pas à son extension.');
  }
  if (!globalThis.crypto?.subtle) throw new Error('Le calcul SHA-256 est indisponible dans ce navigateur.');
  let digest;
  try { digest = await globalThis.crypto.subtle.digest('SHA-256', data); }
  catch { throw new Error('Impossible de calculer l’empreinte SHA-256.'); }
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { name, mime: format.mime, bytes: size, sha256 };
}
