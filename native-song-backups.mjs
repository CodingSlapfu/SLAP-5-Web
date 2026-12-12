/* SPDX-License-Identifier: MPL-2.0 */
import { exportNativeSongs, importNativeSongs, nativeLoopName } from './native-song-zip.mjs';

const input = document.getElementById('native-zip-open');
const slots = document.getElementById('native-zip-slots');
const appendSong = document.getElementById('native-zip-append');
const editSong = document.getElementById('native-zip-edit');
const restore = document.getElementById('native-zip-restore');
const restoreBank = document.getElementById('native-zip-restore-bank');
const writeScene = document.getElementById('native-write-scene');
const destination = document.getElementById('native-write-slot');
const save = document.getElementById('native-zip-save');
const status = document.getElementById('native-zip-status');
const loopList = document.getElementById('native-loop-list');

let archive = [];
const loopTitle = song => nativeLoopName(song.bytes) || `FM-1 Slot ${song.slot}`;
const equalBytes = (a, b) => a?.length === b.length && b.every((byte, i) => a[i] === byte);
export async function nativeDigest(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}
function setArchive(songs) {
  const options = songs.slice().sort((a, b) => a.slot - b.slot)
    .map(song => new Option(loopTitle(song), String(song.slot)));
  slots.replaceChildren(new Option('All slots', 'all'), ...options);
  archive = songs;
  loopList.replaceChildren(...songs.slice().sort((a, b) => a.slot - b.slot).map(song => {
    const card = document.createElement('div');
    card.className = 'native-loop';
    const title = document.createElement('strong');
    title.textContent = loopTitle(song);
    const slot = document.createElement('small');
    slot.textContent = `Slot ${song.slot}`;
    const action = (label, button) => {
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.textContent = label;
      trigger.addEventListener('click', () => {
        slots.value = String(song.slot);
        setBusy(busy);
        button.click();
      });
      return trigger;
    };
    card.append(title, slot, action('Add to song', appendSong), action('Edit', editSong));
    return card;
  }));
  status.textContent = songs.length ? `Verified ${songs.length} native ${songs.length === 1 ? 'slot' : 'slots'}.`
    : 'No saved song slots on this FM-1.';
}

export async function readNativeBackups(readSongs, complete = false) {
  if (busy) return;
  setBusy(true);
  try {
    status.textContent = 'Reading saved slots from FM-1…';
    const songs = await readSongs();
    // Check native headers before replacing the previously opened archive.
    if (songs.length) await exportNativeSongs(songs);
    if (complete) await downloadSongs(songs, 'slap5-all-banks.zip', true);
    setArchive(songs);
    if (complete) status.textContent = `Backed up the full FM-1 bank · ${songs.length} occupied of 8 slots.`;
  } catch (error) {
    status.textContent = `Could not read FM-1 songs. ${error.message}`;
  } finally {
    setBusy(false);
  }
}

let busy = false;
let restoreAvailable = () => false;

function setBusy(value) {
  busy = value;
  input.disabled = value;
  for (const button of loopList.querySelectorAll('button')) button.disabled = value;
  slots.disabled = value || !archive.length;
  save.disabled = value || !archive.length;
  editSong.disabled = value || slots.value === 'all' || !archive.length;
  appendSong.disabled = value || !archive.length;
  appendSong.textContent = slots.value === 'all' ? 'Add all slots as scenes' : 'Add slot as scene';
  restore.disabled = editSong.disabled || !restoreAvailable();
  restoreBank.disabled = value || !archive.length || !restoreAvailable();
  writeScene.disabled = value || !restoreAvailable();
  destination.disabled = value;
}

export function refreshNativeRestore() { setBusy(busy); }

async function downloadSongs(songs, filename, complete = false) {
  const zip = await exportNativeSongs(songs, { complete });
  const url = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function connectNativeRestore({ available, session, read, write, encodeScene, committed }) {
  restoreAvailable = available;
  const transfer = async (slot, source) => {
    if (busy || !available()) return;
    const device = session();
    const checkDevice = () => {
      if (!device || session() !== device) throw new Error('FM-1 connection changed. Start the transfer again.');
    };
    setBusy(true);
    try {
      status.textContent = `Checking FM-1 slot ${slot}…`;
      const song = { slot, ...await source() };
      checkDevice();
      const [previous] = await read(song.slot);
      checkDevice();
      if (song.scene && equalBytes(previous?.bytes, song.bytes)) {
        committed(song, await nativeDigest(song.bytes));
        status.textContent = `FM-1 slot ${slot} already matches.`;
        return;
      }
      if (song.origin?.slot === slot &&
          (!previous || await nativeDigest(previous.bytes) !== song.origin.sha256)) {
        throw new Error('This FM-1 slot changed since import. Read it again or choose another slot.');
      }
      if (previous) await downloadSongs([previous], `slap5-before-restore-slot-${song.slot}.zip`);
      if (!confirm(previous
        ? `Confirm the backup download, then replace FM-1 slot ${song.slot}?`
        : `Restore the archive into empty FM-1 slot ${song.slot}?`)) {
        status.textContent = 'Restore canceled. The FM-1 was unchanged.';
        return;
      }
      checkDevice();
      await write(song.slot, song.bytes, previous?.bytes);
      checkDevice();
      const [verified] = await read(song.slot);
      checkDevice();
      if (!equalBytes(verified?.bytes, song.bytes))
        throw new Error('Readback differed. Check the destination and keep its backup.');
      committed(song, await nativeDigest(verified.bytes));
      status.textContent = `Restored and verified FM-1 slot ${song.slot}.`;
    } catch (error) {
      status.textContent = `Restore could not be verified. ${error.message}`;
    } finally {
      setBusy(false);
    }
  };
  let bankRestore;
  restoreBank.addEventListener('click', async () => {
    if (busy || !available() || !archive.length) return;
    const device = session();
    const selectedArchive = archive;
    const current = bankRestore;
    if (current && (current.device !== device || current.archive !== selectedArchive)) {
      bankRestore = undefined;
      restoreBank.textContent = 'Restore saved bank';
    }
    setBusy(true);
    try {
      if (!bankRestore) {
        status.textContent = 'Reading existing FM-1 slots before bank restoration…';
        const original = await read();
        if (session() !== device || archive !== selectedArchive) throw new Error('FM-1 connection or archive changed.');
        const originals = new Map(original.map(song => [song.slot, song.bytes]));
        const pending = selectedArchive.filter(song => !equalBytes(originals.get(song.slot), song.bytes))
          .sort((a, b) => a.slot - b.slot);
        if (!pending.length) {
          restoreBank.textContent = 'Restore saved bank';
          status.textContent = 'All archive slots already match this FM-1. No writes needed.';
          return;
        }
        const unchanged = selectedArchive.length - pending.length;
        await downloadSongs(original, 'slap5-before-bank-restore.zip', true);
        if (session() !== device || archive !== selectedArchive) throw new Error('FM-1 connection or archive changed.');
        if (!confirm(`Confirm the original bank ZIP downloaded. Restore slots ${pending.map(song => song.slot).join(', ')}? ${unchanged} matching slots will be skipped.`)) {
          status.textContent = 'Bank restore canceled.';
          return;
        }
        bankRestore = { device, archive: selectedArchive, originals, pending };
        status.textContent = `On the FM-1, arm slot ${bankRestore.pending[0].slot}. Press Restore next slot when ready.`;
        restoreBank.textContent = 'Restore next slot';
        return;
      }
      const next = bankRestore.pending[0];
      const [old] = await read(next.slot);
      if (session() !== device || archive !== selectedArchive) throw new Error('FM-1 connection or archive changed.');
      const expected = bankRestore.originals.get(next.slot);
      if (old ? !equalBytes(expected, old.bytes) : expected !== undefined)
        throw new Error(`Slot ${next.slot} changed. Restart from a fresh bank backup.`);
      if (!old || !equalBytes(old.bytes, next.bytes)) {
        await write(next.slot, next.bytes, old?.bytes);
        if (session() !== device) throw new Error('FM-1 connection changed.');
        const [verified] = await read(next.slot);
        if (session() !== device) throw new Error('FM-1 connection changed.');
        if (!equalBytes(verified?.bytes, next.bytes)) throw new Error(`Readback differed for slot ${next.slot}.`);
      }
      bankRestore.pending.shift();
      if (bankRestore.pending.length) {
        status.textContent = `Verified slot ${next.slot}. Arm slot ${bankRestore.pending[0].slot} and press Restore next slot.`;
      } else {
        bankRestore = undefined;
        restoreBank.textContent = 'Restore saved bank';
        status.textContent = 'Restored and verified all differing archive slots.';
      }
    } catch (error) {
      bankRestore = undefined;
      restoreBank.textContent = 'Restore saved bank';
      status.textContent = `Bank restore stopped. Keep the original ZIP. ${error.message}`;
    } finally {
      setBusy(false);
    }
  });
  restore.addEventListener('click', () => {
    const song = archive.find(item => String(item.slot) === slots.value);
    if (song) transfer(song.slot, () => ({ bytes: song.bytes }));
  });
  writeScene.addEventListener('click', () => transfer(Number(destination.value), encodeScene));
}

slots.addEventListener('change', () => setBusy(busy));

export function connectNativeSongEditor(importSong, importBank) {
  async function origin(song) {
    return { slot: song.slot, sha256: await nativeDigest(song.bytes) };
  }
  const open = append => async () => {
    if (append && slots.value === 'all') {
      if (busy || !archive.length) return;
      setBusy(true);
      try {
        const songs = await Promise.all(archive.slice().sort((a, b) => a.slot - b.slot)
          .map(async entry => ({ bytes: entry.bytes, origin: await origin(entry) })));
        status.textContent = await importBank(songs);
      } catch (error) {
        status.textContent = `Could not add the bank. ${error.message}`;
      } finally {
        setBusy(false);
      }
      return;
    }
    const song = archive.find(item => String(item.slot) === slots.value);
    if (!song || busy) return;
    setBusy(true);
    try {
      status.textContent = await importSong(song.bytes, await origin(song), append);
    } catch (error) {
      status.textContent = `Could not edit native slot. ${error.message}`;
    } finally {
      setBusy(false);
    }
  };
  editSong.addEventListener('click', open(false));
  appendSong.addEventListener('click', open(true));
}

input.addEventListener('change', async () => {
  const file = input.files[0];
  input.value = '';
  if (!file || busy) return;
  setBusy(true);
  try {
    if (file.size > 49152) throw new Error('Song ZIP exceeds the size limit');
    const verified = await importNativeSongs(new Uint8Array(await file.arrayBuffer()));
    setArchive(verified);
  } catch (error) {
    status.textContent = `Could not open ZIP. ${error.message}`;
  } finally {
    setBusy(false);
  }
});

save.addEventListener('click', async () => {
  if (busy || !archive.length) return;
  const slot = slots.value;
  const songs = slot === 'all' ? archive : archive.filter(song => String(song.slot) === slot);
  setBusy(true);
  try {
    await downloadSongs(songs, slot === 'all' ? 'slap5-native-songs.zip' : `slap5-slot-${slot}.zip`);
    status.textContent = `Downloaded ${songs.length} native ${songs.length === 1 ? 'slot' : 'slots'}.`;
  } catch (error) {
    status.textContent = `Could not create ZIP. ${error.message}`;
  } finally {
    setBusy(false);
  }
});
