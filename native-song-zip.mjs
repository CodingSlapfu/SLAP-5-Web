/* SPDX-License-Identifier: MPL-2.0 */
/* SLAP-5 native song ZIP v1. Original storage objects are preserved verbatim. */
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });
const maxSong = 3840, maxManifest = 4096, maxZip = 49152;
const manifestName = 'manifest.json';
const songName = slot => `songs/${slot}.bin`;
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const need = (ok, message) => { if (!ok) throw new Error(message); };

export function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

async function hash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

function songVersion(bytes) {
  need(bytes instanceof Uint8Array && bytes.length >= 16 && bytes.length <= maxSong, 'Invalid native song size');
  const v = view(bytes);
  const version = v.getUint32(4, true);
  need(v.getUint32(0, true) === 0x35504c53 && version >= 2 && version <= 14, 'Unsupported native song format');
  return version;
}

export function nativeLoopName(bytes) {
  if (songVersion(bytes) !== 14) return '';
  const offset = 316 + 16 + 112 + 6 + 16;
  const field = bytes.subarray(offset, offset + 16);
  need(field.length === 16, 'Missing native loop name');
  const end = field.indexOf(0);
  const value = String.fromCharCode(...field.subarray(0, end < 0 ? 16 : end));
  need(/^[A-Z0-9 -]{1,16}$/.test(value) && value.trim() &&
    (end < 0 || field.subarray(end).every(byte => byte === 0)), 'Invalid native loop name');
  return value.trim();
}

async function transform(bytes, operation, limit) {
  const stream = new Blob([bytes]).stream().pipeThrough(operation);
  const reader = stream.getReader();
  const result = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return result.subarray(0, size);
      need(value.length <= limit - size, 'ZIP member exceeds its size limit');
      result.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel();
  }
}

export async function exportNativeSongs(songs, { complete = false } = {}) {
  need(Array.isArray(songs) && (complete || songs.length >= 1) && songs.length <= 8, 'Select one to eight native songs');
  const slots = new Set(), entries = [], manifest = { format: 'slap5-native-songs', version: 1, songs: [] };
  for (const { slot, bytes } of songs) {
    need(Number.isInteger(slot) && slot >= 1 && slot <= 8 && !slots.has(slot), 'Invalid or duplicate native slot');
    slots.add(slot);
    const version = songVersion(bytes);
    if (version === 14) nativeLoopName(bytes);
    const data = bytes.slice();
    entries.push({ name: songName(slot), data });
    manifest.songs.push({ slot, version, size: data.length, sha256: await hash(data) });
  }
  if (complete) manifest.banks = [{
    id: 'fm1-native', slots: Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, occupied: slots.has(i + 1) })),
  }];
  entries.unshift({ name: manifestName, data: utf8.encode(JSON.stringify(manifest)) });
  const out = new Uint8Array(maxZip), v = view(out);
  let at = 0;
  for (const entry of entries) {
    const name = utf8.encode(entry.name);
    const compressed = await transform(entry.data, new CompressionStream('deflate-raw'), maxSong + maxManifest);
    Object.assign(entry, { offset: at, compressed, crc: crc32(entry.data) });
    v.setUint32(at, 0x04034b50, true);
    v.setUint16(at + 4, 20, true);
    v.setUint16(at + 8, 8, true);
    v.setUint16(at + 12, 33, true); // 1980-01-01, the earliest ZIP date.
    v.setUint32(at + 14, entry.crc, true);
    v.setUint32(at + 18, compressed.length, true);
    v.setUint32(at + 22, entry.data.length, true);
    v.setUint16(at + 26, name.length, true);
    out.set(name, at + 30);
    out.set(compressed, at + 30 + name.length);
    at += 30 + name.length + compressed.length;
  }
  const directory = at;
  for (const entry of entries) {
    const name = utf8.encode(entry.name);
    v.setUint32(at, 0x02014b50, true);
    v.setUint16(at + 4, 20, true);
    v.setUint16(at + 6, 20, true);
    out.set(out.subarray(entry.offset + 6, entry.offset + 28), at + 8);
    v.setUint32(at + 42, entry.offset, true);
    out.set(name, at + 46);
    at += 46 + name.length;
  }
  v.setUint32(at, 0x06054b50, true);
  v.setUint16(at + 8, entries.length, true);
  v.setUint16(at + 10, entries.length, true);
  v.setUint32(at + 12, at - directory, true);
  v.setUint32(at + 16, directory, true);
  return out.slice(0, at + 22);
}

export async function importNativeSongs(bytes) {
  need(bytes instanceof Uint8Array && bytes.length >= 22 && bytes.length <= maxZip, 'Invalid song ZIP size');
  bytes = bytes.slice();
  const v = view(bytes), end = bytes.length - 22;
  const u16 = at => v.getUint16(at, true), u32 = at => v.getUint32(at, true);
  const count = u16(end + 10), directory = u32(end + 16);
  need(u32(end) === 0x06054b50 && u32(end + 4) === 0 && !u16(end + 20) &&
    count >= 1 && count <= 9 && u16(end + 8) === count && directory < end &&
    u32(end + 12) === end - directory, 'Invalid ZIP directory');
  let at = directory, offset = 0;
  const files = new Map();
  for (let i = 0; i < count; ++i) {
    need(at + 46 <= end && u32(at) === 0x02014b50 && !u16(at + 8) && u16(at + 10) === 8 &&
      !u16(at + 30) && !u16(at + 32) && !u16(at + 34) && u32(at + 42) === offset, 'Unsupported ZIP member');
    const nameSize = u16(at + 28), size = u32(at + 24), packed = u32(at + 20);
    need(at + 46 + nameSize <= end && offset + 30 + nameSize + packed <= directory, 'Truncated ZIP member');
    const name = text.decode(bytes.subarray(at + 46, at + 46 + nameSize));
    need((name === manifestName || /^songs\/[1-8]\.bin$/.test(name)) && !files.has(name) &&
      size > 0 && size <= (name === manifestName ? maxManifest : maxSong), 'Invalid ZIP path or member size');
    need(u32(offset) === 0x04034b50 && !u16(offset + 6) && u16(offset + 8) === 8 &&
      u32(offset + 14) === u32(at + 16) && u32(offset + 18) === packed && u32(offset + 22) === size &&
      u16(offset + 26) === nameSize && !u16(offset + 28) &&
      text.decode(bytes.subarray(offset + 30, offset + 30 + nameSize)) === name, 'ZIP headers disagree');
    const start = offset + 30 + nameSize;
    const data = await transform(bytes.subarray(start, start + packed), new DecompressionStream('deflate-raw'), size);
    need(data.length === size && crc32(data) === u32(at + 16), 'Invalid ZIP member checksum');
    files.set(name, data);
    offset = start + packed;
    at += 46 + nameSize;
  }
  need(offset === directory && at === end && files.has(manifestName), 'Invalid ZIP layout');
  const manifest = JSON.parse(text.decode(files.get(manifestName)));
  need(manifest?.format === 'slap5-native-songs' && manifest.version === 1 &&
    Array.isArray(manifest.songs) && manifest.songs.length === count - 1, 'Unsupported song archive manifest');
  need(count > 1 || manifest.banks, 'Empty archive lacks bank inventory');
  if (manifest.banks !== undefined) {
    const bank = manifest.banks?.[0];
    need(Array.isArray(manifest.banks) && manifest.banks.length === 1 &&
      bank?.id === 'fm1-native' && Array.isArray(bank.slots) && bank.slots.length === 8 &&
      bank.slots.every((entry, i) => entry?.slot === i + 1 && entry.occupied === files.has(songName(i + 1))),
      'Invalid native bank inventory');
  }
  files.delete(manifestName);
  const songs = [];
  for (const entry of manifest.songs) {
    const { slot, size, version, sha256 } = entry ?? {};
    const name = songName(slot), data = files.get(name);
    need(Number.isInteger(slot) && slot >= 1 && slot <= 8 && data && data.length === size &&
      songVersion(data) === version && await hash(data) === sha256, 'Invalid song manifest entry');
    if (version === 14) nativeLoopName(data);
    files.delete(name);
    songs.push({ slot, bytes: data });
  }
  return songs;
}
