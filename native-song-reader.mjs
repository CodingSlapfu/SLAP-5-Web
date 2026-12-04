/* SPDX-License-Identifier: MPL-2.0 */
import { pack7, unpack7 } from './protocol/fm1ota.js';
import { crc32 } from './native-song-zip.mjs';

const command = 0x55, chunk = 20, maxSong = 3840;
const messages = ['','', 'Stop FM-1 playback and recording first.', 'Enable Song Backup on the FM-1.', 'The saved slot changed. Read it again.'];

function packet(cmd, body) {
  const length = body.length;
  const check = ~body.reduce((sum, byte) => sum + byte, 0) & 255;
  return [0xf0, ...pack7([0, 0x59, cmd, length & 255, length >>> 8, 0, ...body, check]), 0xf7];
}

export function createSongReader(send) {
  let id = 0, pending, restoring;
  function request(slot, offset) {
    return new Promise((resolve, reject) => {
      const body = [++id & 255, id >>> 8 & 255, slot, offset & 255, offset >>> 8];
      const timer = setTimeout(() => finish(new Error('No song reply. Verify the connection and firmware.')), 1500);
      function finish(error, reply) {
        clearTimeout(timer);
        pending = undefined;
        if (error) reject(error);
        else resolve(reply);
      }
      pending = { body, finish };
      try {
        send(packet(command, body));
      } catch (error) { finish(error); }
    });
  }
  return {
    cancel() {
      const error = new Error('FM-1 disconnected. Re-read the slot before retrying a restore.');
      pending?.finish(error);
      restoring?.finish(error);
    },
    restore(slot, bytes, previous) {
      if (pending || restoring) throw new Error('Another song transfer is active.');
      return new Promise((resolve, reject) => {
        const write32 = value => [0, 8, 16, 24].map(shift => value >>> shift & 255);
        const body = [++id & 255, id >>> 8 & 255, slot, bytes.length & 255, bytes.length >>> 8,
          ...write32(crc32(bytes)), previous ? 1 : 0, ...write32(previous ? crc32(previous) : 0)];
        const timer = setTimeout(() => finish(new Error('No restore confirmation. Re-read the destination slot.')), 8500);
        function finish(error) {
          clearTimeout(timer);
          restoring = undefined;
          if (error) reject(error);
          else resolve();
        }
        restoring = { body, bytes, finish };
        try { send(packet(0x56, body)); } catch (error) { finish(error); }
      });
    },
    receive(data) {
      if ((!pending && !restoring) || data[0] !== 0xf0 || data.at(-1) !== 0xf7 || data.length > 47) return;
      const msg = unpack7(data.slice(1, -1));
      if (restoring && msg[0] === 0 && msg[1] === 0x59 && !msg[4] && !msg[5] && msg.length === msg[3] + 7) {
        const body = msg.slice(6, -1);
        if ((~body.reduce((sum, byte) => sum + byte, 0) & 255) !== msg.at(-1)) return;
        if (msg[2] === 0x30 && body.length === 8 && !body[0] && !body[7]) {
          const address = new DataView(Uint8Array.from(body).buffer).getUint32(1, true);
          const offset = address - 0xd5000000, count = body[5] | body[6] << 8;
          if (offset < 0 || offset % 512 || count < 1 || count > 512 ||
              count !== Math.min(512, restoring.bytes.length - offset)) return;
          try { send(packet(0x30, [...body, ...restoring.bytes.subarray(offset, offset + count)])); }
          catch (error) { restoring.finish(error); }
        } else if (msg[2] === 0x56 && body.length === 4 && restoring.body.slice(0, 3).every((n, i) => n === body[i])) {
          const errors = { 2: 'Stop playback and recording.', 3: 'Enable Song Backup and arm the destination slot on the FM-1.',
            4: 'The destination changed since its backup.', 5: 'FM-1 did not receive the entire song.',
            6: 'FM-1 rejected the song data.', 7: 'Flash write or readback failed. Verify the destination slot.' };
          restoring.finish(body[3] ? new Error(errors[body[3]] ?? 'FM-1 rejected the restore.') : undefined);
        }
        return;
      }
      if (!pending || msg[0] !== 0 || msg[1] !== 0x59 || msg[2] !== command || msg[4] || msg[5] ||
          msg[3] < 12 || msg[3] > 32 || msg.length !== msg[3] + 7) return;
      const reply = msg.slice(6, -1);
      if ((~reply.reduce((sum, byte) => sum + byte, 0) & 255) !== msg.at(-1) ||
          !pending.body.every((byte, i) => byte === reply[i])) return;
      pending.finish(undefined, Uint8Array.from(reply));
    },
    async read(first = 1, last = 8) {
      const songs = [];
      for (let slot = first; slot <= last; ++slot) {
        let bytes, expectedCrc;
        for (let offset = 0; !bytes || offset < bytes.length; offset += chunk) {
          const reply = await request(slot, offset);
          const mode = reply[11];
          if (mode === 1 && offset === 0 && reply.length === 12) break;
          if (mode) throw new Error(messages[mode] || 'FM-1 rejected the song request.');
          const meta = new DataView(reply.buffer);
          const size = meta.getUint16(5, true), crc = meta.getUint32(7, true);
          if (!bytes && size >= 16 && size <= maxSong) {
            bytes = new Uint8Array(size);
            expectedCrc = crc;
          }
          if (!bytes || bytes.length !== size || expectedCrc !== crc ||
              reply.length !== 12 + Math.min(chunk, size - offset)) throw new Error('Inconsistent song data.');
          bytes.set(reply.subarray(12), offset);
        }
        if (bytes) {
          if (crc32(bytes) !== expectedCrc) throw new Error('Song checksum mismatch.');
          songs.push({ slot, bytes });
        }
      }
      return songs;
    }
  };
}
