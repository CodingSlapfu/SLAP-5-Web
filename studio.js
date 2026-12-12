/* SPDX-License-Identifier: MPL-2.0 */
/* Copyright (C) 2026 Ziao */
import { advancedSynth, decodeNote, drumNotes, encodeNote, eventLanes, fxLimit, fxPanels, legacyDrumKits, legacyFactoryPatches, modernSynth, patternLength, validateProject, withPatternLength, within } from './project.mjs';

import { Updater, pack7, unpack7 } from './protocol/fm1ota.js';
import { connectNativeRestore, connectNativeSongEditor, readNativeBackups, refreshNativeRestore } from './native-song-backups.mjs';
import { nativeDigest } from './native-song-backups.mjs';
import { crc32 } from './native-song-zip.mjs';
import { createSongReader } from './native-song-reader.mjs';
import { createClockBridge } from './midi-clock-bridge.mjs';

const $ = id => document.getElementById(id);
const colors = ['#00d8ff', '#b56aff', '#ff922e', '#f4e52e', '#2df078'];
const ctx2d = $('roll').getContext('2d');
const piano = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const drums = ['Kick', 'Snare', 'Closed Hat', 'Rim', 'Clap', 'Crash', 'Sub Kick', 'Alt Snare', 'Open Hat', 'Pedal Hat', 'Low Tom', 'Mid Tom', 'High Tom', 'Ride', 'Shaker', 'Perc FX'];
$('drum-lane').replaceChildren(...drums.map((name, i) => new Option(name, i)));
const drumStyles = ['IDM', 'Acid Jazz', 'Drum & Bass', 'Jungle', 'Dubstep', 'Synthwave', 'House', 'Deep House',
  'Ruff House', 'Hip-Hop', 'Boom Bap', 'Trap', 'Breakbeat', 'Techno', 'Electro', 'Ambient / Downtempo'];
$('gen-style').replaceChildren(...drumStyles.map((name, value) => new Option(name, value)));
let generation, generationId = 0, take, midiAccess;
const drumRow = pitch => {
  const row = drumNotes.indexOf(pitch);
  return row < 0 ? (pitch + 2) % 6 : row;
};
const left = 93, width = 40, top = 27, height = 23;
let context, worklet, project, stateBefore = [], stateAfter = [];
let track = 0, step = 0, lane = 0, playing = false, drag, patches = [], engines = [], drumKits = [];
let displayedKit = false, displayedLegacy = -1;

const songKey = 'slap-5-arrangement-v1';
let arrangement, songPlaying = false, sceneIndex = -1, clipClipboard, activeScene = -1;
const songControls = ['song-play', 'scene-add', 'scene-copy', 'scene-delete', 'scene-earlier',
  'scene-later', 'automation-set', 'automation-clear', 'song-export', 'song-export-midi', 'song-import', 'scene-name', 'scene-bars', 'scene-repeats', 'clip-copy', 'clip-paste'];

const transitionNames = Object.freeze({ roll: 'Drum rolls', fill: 'Fills', build: 'Build ups', breakdown: 'Breakdowns', breakout: 'Breakouts', transition: 'Transitions' });
const transitionLabels = Object.freeze({ roll: 'Roll', fill: 'Fill', build: 'Build', breakdown: 'Breakdown',
  breakout: 'Breakout', transition: 'Transition' });
let arrangementBeforeAuto;
const mutedTrackBit = 1 << 24;

function validateSong(value) {
  if (value?.format !== 'slap-5-song' || value.version !== 1 || typeof value.name !== 'string' ||
      value.name.length > 80 || !Array.isArray(value.scenes) || value.scenes.length > 16)
    throw new Error('Invalid SLAP-5 song.');
  const transitionTracks = value.transitionTracks ?? [];
  if (!Array.isArray(transitionTracks) || transitionTracks.length > Object.keys(transitionNames).length ||
      new Set(transitionTracks).size !== transitionTracks.length ||
      transitionTracks.some(kind => !Object.hasOwn(transitionNames, kind)))
    throw new Error('Invalid arrangement tracks.');
  return { ...value, transitionTracks, scenes: value.scenes.map(scene => {
    if (typeof scene.name !== 'string' || scene.name.length > 80 ||
        !within(scene.bars, 1, 16) || !within(scene.repeats, 1, 16)) throw new Error('Invalid scene.');
    const automation = scene.automation ?? [];
    if (!Array.isArray(automation) || automation.length > 80 ||
        automation.some(point => !point || !within(point.bar, 0, scene.bars - 1) || !within(point.track, 0, 4) ||
          (point.level === undefined && point.pan === undefined) ||
          (point.level !== undefined && !within(point.level, 0, 255)) ||
          (point.pan !== undefined && !within(point.pan, 0, 255)))) throw new Error('Invalid mix automation.');
    const transitionClips = scene.transitionClips ?? {};
    if (!transitionClips || Array.isArray(transitionClips) || typeof transitionClips !== 'object' ||
        Object.entries(transitionClips).some(([kind, state]) => !transitionTracks.includes(kind) || ![1, 2].includes(state)))
      throw new Error('Invalid arrangement clip.');
    const transitionStrength = scene.transitionStrength ?? {};
    if (!transitionStrength || Array.isArray(transitionStrength) || typeof transitionStrength !== 'object' ||
        Object.entries(transitionStrength).some(([kind, value]) => !transitionClips[kind] || !within(value, 25, 150)))
      throw new Error('Invalid transition strength.');
    const slicer = scene.slicer ?? [];
    if (!Array.isArray(slicer) || slicer.length > 80 || slicer.some(point => !point ||
        !within(point.bar, 0, scene.bars - 1) || !within(point.track, 0, 4) ||
        !within(point.mode, 0, 2) || !within(point.pattern, 0, 19) ||
        !within(point.rate, 0, 3) || !within(point.depth, 0, 127)) ||
        new Set(slicer.map(point => point.bar * 5 + point.track)).size !== slicer.length)
      throw new Error('Invalid SLICER automation.');
    return { ...scene, automation, slicer, transitionClips, transitionStrength, project: validateProject(scene.project) };
  }) };
}

function saveSong() {
  try { localStorage.setItem(songKey, JSON.stringify(arrangement)); }
  catch { $('status').textContent = 'Song storage is unavailable. Export to keep a copy.'; }
}

let draggedClip;

function copyDraggedClip(destination, destinationTrack) {
  const source = draggedClip;
  if (!source || playing || songPlaying || take || generation || nativeImport ||
      !arrangement.scenes.includes(source.scene) || !arrangement.scenes.includes(destination) ||
      (source.track === 4) !== (destinationTrack === 4) ||
      (source.scene === destination && source.track === destinationTrack)) return;
  const part = structuredClone(source.scene.project.tracks[source.track]);
  const destinationIndex = arrangement.scenes.indexOf(destination);
  if (sceneIndex !== destinationIndex) {
    sceneIndex = destinationIndex;
    track = destinationTrack;
    activateScene();
  }
  track = destinationTrack;
  edit(next => { next.tracks[destinationTrack] = part; });
}

function drawSong() {
  if (!arrangement) return;
  const scene = arrangement.scenes[sceneIndex];
  $('song-name').value = arrangement.name;
  $('scene-name').value = scene?.name ?? '';
  const muted = !!scene && !!(project.tracks[track].mix & mutedTrackBit);
  $('song-clip-mute').textContent = muted ? 'Unmute selected clip' : 'Mute selected clip';
  $('song-clip-mute').setAttribute('aria-pressed', String(muted));
  $('song-clip-mute').disabled = !!(playing || songPlaying || take || generation || nativeImport);
  $('scene-bars').value = scene?.bars ?? '';
  $('automation-bar').max = scene?.bars ?? 1;
  $('scene-repeats').value = scene?.repeats ?? '';
  for (const id of songControls) $(id).disabled = songPlaying && id !== 'song-play';
  for (const id of ['song-play', 'scene-delete', 'scene-copy', 'scene-earlier', 'scene-later',
    'automation-set', 'automation-clear', 'scene-name', 'scene-bars', 'scene-repeats', 'clip-copy', 'clip-paste']) {
    $(id).disabled ||= !scene;
  }
  $('song-clip-mute').disabled ||= !scene;
  $('scene-add').disabled ||= arrangement.scenes.length >= 16;
  $('scene-copy').disabled ||= arrangement.scenes.length >= 16;
  $('scene-earlier').disabled ||= sceneIndex === 0;
  $('scene-later').disabled ||= sceneIndex === arrangement.scenes.length - 1;
  $('clip-undo').disabled = songPlaying || !sceneClipHistory.get(scene)?.length;
  $('clip-paste').disabled ||= !clipClipboard || clipClipboard.drum !== (track === 4);
  $('song-play').disabled = !scene || !!(playing || songPlaying || take || generation || nativeImport);
  $('song-stop').disabled = !songPlaying;
  $('song-target').disabled = $('song-loop').disabled = songPlaying;
  if (!songPlaying) queuedScene = undefined;
  if (!songPlaying) for (const id of ['bar-progress', 'loop-progress', 'song-progress']) $(id).value = 0;
  const locked = !!(playing || songPlaying || take || generation || nativeImport);
  $('slicer-bar').max = scene?.bars ?? 1;
  for (const id of ['slicer-set', 'slicer-clear']) $(id).disabled = locked || !scene;
  $('slicer-points').textContent = (scene?.slicer ?? []).slice()
    .sort((a, b) => a.bar - b.bar || a.track - b.track)
    .map(point => `Bar ${point.bar + 1} · ${point.track === 4 ? 'Drums' : 'Track ' + (point.track + 1)} · ${['Off','Gate','Repeat'][point.mode]}`).join(' / ');
  $('auto-song').disabled = locked;
  $('song-save').disabled = locked || !scene;
  $('song-export-midi').disabled = locked || !scene;
  $('song-open-saved').disabled = locked;
  $('auto-song-undo').disabled = locked || !arrangementBeforeAuto;
  drawTransitions(locked);
  const grid = $('song-grid');
  const scrollTop = grid.scrollTop, scrollLeft = grid.scrollLeft;
  grid.replaceChildren();
  const labels = ['Scene', '1', '2', '3', '4', 'DR', 'Parts'];
  const muteLabels = ['Scene', 'Track 1', 'Track 2', 'Track 3', 'Track 4', 'Drums'];
  const heading = document.createElement('div');
  heading.className = 'song-row song-heading';
  heading.append(...labels.map((label, index) => {
    const cell = document.createElement('strong');
    cell.textContent = label;
    if (index > 0 && index <= 5) cell.style.setProperty('--clip-color', colors[index - 1]);
    return cell;
  }));
  grid.append(heading);
  if (!scene) {
    const empty = document.createElement('p');
    empty.className = 'song-empty';
    empty.textContent = 'Add a scene or saved loop, or use Auto Song.';
    grid.append(empty);
  }
  let bar = 1;
  arrangement.scenes.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'song-row';
    row.dataset.arrangementScene = i;
    row.classList.toggle('scene-selected', i === sceneIndex);
    row.classList.toggle('scene-playing', activeScene === i);
    labels.forEach((_, column) => {
      if (column > 5) {
        const clips = Object.entries(item.transitionClips ?? {});
        const enabled = clips.filter(([, state]) => state === 1);
        const cell = document.createElement('div');
        cell.className = 'song-parts';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'song-clip';
        button.dataset.parts = !clips.length ? 'empty' : enabled.length ? 'active' : 'muted';
        button.textContent = !clips.length ? '+ Parts' :
          enabled.length ? enabled.map(([kind]) => transitionLabels[kind]).join(', ') : 'MUTED';
        button.title = clips.map(([kind, state]) => transitionNames[kind] + (state === 2 ? ' (muted)' : '')).join(', ');
        button.setAttribute('aria-label', `Edit parts in scene ${i + 1}${button.title ? ': ' + button.title : ''}`);
        button.disabled = locked;
        button.onclick = () => {
          if (sceneIndex !== i) {
            sceneIndex = i;
            activateScene();
          }
          $('transition-controls').open = true;
          $('transition-kind').focus();
        };
        cell.append(button);
        row.append(cell);
        return;
      }
      const button = document.createElement('button');
      const trackIndex = column - 1;
      button.type = 'button';
      button.className = 'song-clip';
      button.setAttribute('aria-pressed', String(sceneIndex === i && (!column || track === trackIndex)));
      if (activeScene === i && !column) button.classList.add('active');
      if (column) {
        const part = item.project.tracks[trackIndex];
        button.dataset.scene = i;
        button.dataset.track = trackIndex;
        button.draggable = !playing && !songPlaying && !take && !generation;
        button.addEventListener('dragstart', event => {
          if (!button.draggable || nativeImport) {
            event.preventDefault();
            return;
          }
          draggedClip = { scene: item, track: trackIndex };
          event.dataTransfer.effectAllowed = 'copy';
          event.dataTransfer.setData('text/plain', 'SLAP Studio clip');
        });
        button.addEventListener('dragend', () => { draggedClip = undefined; });
        button.addEventListener('dragover', event => {
          if (!draggedClip || (draggedClip.track === 4) !== (trackIndex === 4)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        });
        button.addEventListener('drop', event => {
          if (!draggedClip) return;
          event.preventDefault();
          copyDraggedClip(item, trackIndex);
          draggedClip = undefined;
        });
        button.style.setProperty('--clip-color', colors[trackIndex]);
        button.textContent = (column === 5 ? drumKits[part.patch] : patches[part.patch]) ??
          (column === 5 ? 'Drum clip' : 'Melodic clip');
        const length = patternLength(part.mix);
        const lanes = eventLanes(part);
        const hasNotes = lanes.some(events => events.slice(0, length).some(Boolean));
        button.dataset.notes = String(hasNotes);
        if (activeScene === i && hasNotes && !(part.mix & (1 << 24))) button.classList.add('active');
        const preview = document.createElement('span');
        preview.className = 'clip-preview';
        preview.setAttribute('aria-hidden', 'true');
        for (let cell = 0; cell < 16; cell++) {
          const start = Math.floor(cell * length / 16);
          const end = Math.ceil((cell + 1) * length / 16);
          const tick = document.createElement('i');
          tick.classList.toggle('note', lanes.some(lane => lane.slice(start, end).some(Boolean)));
          preview.append(tick);
        }
        const meta = document.createElement('small');
        meta.textContent = `${length} steps${part.mix & (1 << 24) ? ' · Muted' : ''}`;
        button.append(preview, meta);
      } else {
        button.textContent = `Bar ${bar} · ${item.name} ×${item.repeats}`;
      }
      button.addEventListener('click', () => {
        if (songPlaying) {
          if (column) track = trackIndex;
          if (!nativeSong && activeScene !== i) {
            queuedScene = i;
            send('song-queue', { scene: i });
          }
          draw();
          return;
        }
        if (take || generation) return;
        sceneIndex = i;
        if (column) track = trackIndex;
        activateScene();
        if (column) $('looper').scrollIntoView({ block: 'start' });
      });
      if (!column) {
        row.append(button);
        return;
      }
      const cell = document.createElement('div');
      cell.className = 'song-cell';
      const mute = document.createElement('button');
      mute.type = 'button';
      mute.className = 'song-cell-mute';
      const part = item.project.tracks[trackIndex];
      const muted = !!(part.mix & (1 << 24));
      mute.textContent = muted ? 'MUTE' : 'Mute';
      mute.setAttribute('aria-label', `${muteLabels[column]} mute in scene ${i + 1}`);
      mute.setAttribute('aria-pressed', String(muted));
      mute.disabled = playing || songPlaying || !!(take || generation || nativeImport);
      cell.classList.toggle('muted', muted);
      mute.addEventListener('click', () => {
        if (playing || songPlaying || take || generation || nativeImport) return;
        if (sceneIndex === i) {
          rememberSceneClip(i, trackIndex, part);
          edit(next => { next.tracks[trackIndex].mix ^= 1 << 24; });
        } else {
          rememberSceneClip(i, trackIndex, part);
          part.mix ^= 1 << 24;

          drawSong();
        }
        grid.querySelector(`[data-scene="${i}"][data-track="${trackIndex}"]`)?.nextElementSibling?.focus();
      });
      cell.append(button, mute);
      row.append(cell);
    });
    grid.append(row);
    bar += item.bars * item.repeats;
  });
  grid.scrollTop = scrollTop;
  grid.scrollLeft = scrollLeft;
  showNextScene();
}

function activateScene() {
  const scene = arrangement.scenes[sceneIndex];
  if (scene) project = structuredClone(scene.project);

  stateBefore = [];
  stateAfter = [];
  step = lane = 0;
  sync();
}

function setMixAutomation(clear) {
  if (!arrangement || songPlaying) return;
  const scene = arrangement.scenes[sceneIndex];
  if (!scene) return;
  const bar = $('automation-bar').valueAsNumber - 1;
  const level = $('automation-level').valueAsNumber;
  const pan = $('automation-pan').valueAsNumber;
  if (!within(bar, 0, scene.bars - 1) || (!clear && !within(level, 0, 100) && !within(pan, -100, 100))) return;
  scene.automation = (scene.automation ?? []).filter(point => point.bar !== bar || point.track !== track);
  if (!clear) {
    const point = { bar, track };
    if (within(level, 0, 100)) point.level = Math.round(level * 255 / 100);
    if (within(pan, -100, 100)) point.pan = 128 + Math.round(pan * (pan < 0 ? 128 : 127) / 100);
    scene.automation.push(point);
  }

  $('status').textContent = `${clear ? 'Cleared' : 'Saved'} automation · Track ${track + 1}, bar ${bar + 1}`;
}
$('automation-set').onclick = () => setMixAutomation(false);
$('automation-clear').onclick = () => setMixAutomation(true);

function editSlicer(clear) {
  const scene = arrangement?.scenes[sceneIndex];
  if (!scene || playing || songPlaying || take || generation || nativeImport) return;
  const bar = $('slicer-bar').valueAsNumber - 1, track = Number($('slicer-track').value);
  const mode = Number($('slicer-mode').value), pattern = $('slicer-pattern').valueAsNumber - 1;
  const rate = Number($('slicer-rate').value), percent = $('slicer-depth').valueAsNumber;
  if (!within(bar, 0, scene.bars - 1) || !within(track, 0, 4) ||
      (!clear && (!within(mode, 0, 2) || !within(pattern, 0, 19) ||
      !within(rate, 0, 3) || !within(percent, 0, 100)))) return;
  scene.slicer = (scene.slicer ?? []).filter(point => point.bar !== bar || point.track !== track);
  if (!clear) scene.slicer.push({ bar, track, mode, pattern, rate, depth: Math.round(percent * 127 / 100) });
  drawSong();
}
$('slicer-set').onclick = () => editSlicer(false);
$('slicer-clear').onclick = () => editSlicer(true);

const sceneClipHistory = new WeakMap();
function rememberSceneClip(scene, track, part) {
  const key = arrangement.scenes[scene];
  const changes = sceneClipHistory.get(key) ?? [];
  changes.push({ track, part: structuredClone(part) });
  if (changes.length > 24) changes.shift();
  sceneClipHistory.set(key, changes);
}
$('clip-undo').onclick = () => {
  if (songPlaying || take || generation) return;
  const scene = arrangement.scenes[sceneIndex];
  const prior = sceneClipHistory.get(scene)?.pop();
  if (!prior) return;
  scene.project.tracks[prior.track] = prior.part;
  track = prior.track;
  activateScene();
};

function changeScenes(action) {
  if (!arrangement || songPlaying || take || generation) return;
  action();
  activateScene();
}

$('song-name').addEventListener('change', () => {
  if (!arrangement) return;
  arrangement.name = $('song-name').value;

});
for (const [id, field] of [['scene-name', 'name'], ['scene-bars', 'bars'], ['scene-repeats', 'repeats']]) {
  $(id).addEventListener('change', () => {
    if (!arrangement || songPlaying) return;
    const value = field === 'name' ? $(id).value : $(id).valueAsNumber;
    const scene = arrangement.scenes[sceneIndex];
    if (!scene) return;
    if (field === 'name' || within(value, 1, 16)) {
      scene[field] = value;
      if (field === 'bars') {
        scene.automation = (scene.automation ?? []).filter(point => point.bar < value);
        scene.slicer = (scene.slicer ?? []).filter(point => point.bar < value);
      }
    }

    drawSong();
  });
}
$('scene-add').onclick = () => changeScenes(() => {
  const empty = structuredClone(project);
  delete empty.nativeOrigin;
  empty.tracks.forEach(part => {
    for (const row of [...eventLanes(part), ...part.offsets, ...part.modes, ...part.durations]) row.fill(0);
  });
  arrangement.scenes.splice(++sceneIndex, 0, { name: 'New scene', bars: 4, repeats: 1, project: empty });
});
$('scene-copy').onclick = () => changeScenes(() => {
  const scene = structuredClone(arrangement.scenes[sceneIndex]);
  scene.name = (scene.name + ' copy').slice(0, 80);
  arrangement.scenes.splice(++sceneIndex, 0, scene);
});
$('scene-delete').onclick = () => changeScenes(() => {
  arrangement.scenes.splice(sceneIndex, 1);
  sceneIndex = Math.min(sceneIndex, arrangement.scenes.length - 1);
});
for (const [id, delta] of [['scene-earlier', -1], ['scene-later', 1]])
  $(id).onclick = () => changeScenes(() => {
    const [scene] = arrangement.scenes.splice(sceneIndex, 1);
    sceneIndex += delta;
    arrangement.scenes.splice(sceneIndex, 0, scene);
  });
$('song-clip-mute').onclick = () => {
  if (!project || playing || nativeImport) return;
  edit(next => { next.tracks[track].mix ^= 1 << 24; });
};
$('clip-copy').onclick = () => {
  clipClipboard = { drum: track === 4, part: structuredClone(project.tracks[track]) };
  drawSong();
};
$('clip-paste').onclick = () => edit(next => { next.tracks[track] = structuredClone(clipClipboard.part); });
function analyzeDrums(source) {
  const part = source.tracks[4];
  const length = patternLength(part.mix);
  const hits = [];
  eventLanes(part).forEach((events, row) => {
    for (let step = 0; step < length; step++) {
      if (!events[step]) continue;
      const note = decodeNote(events[step]);
      if (!note?.velocity) continue;
      hits.push({ step, row, note });
    }
  });
  const byRole = pitches => hits.filter(hit => pitches.includes(hit.note.pitch));
  const loudest = group => group.reduce((a, b) => !a || b.note.velocity > a.note.velocity ? b : a, null);
  return { length, hits, snare: loudest(byRole([38, 40, 39])), kick: loudest(byRole([36, 35])),
    crash: loudest(byRole([49, 57])) };
}

function slicerBarChanges(scene, bar) {
  const points = scene.slicer ?? [];
  const current = points.filter(point => point.bar === bar);
  const previous = points.filter(point => point.bar === bar - 1);
  const word = point => (point.mode | point.pattern << 8 | point.rate << 16 | point.depth << 24) >>> 0;
  return [
    ...previous.filter(point => !current.some(next => next.track === point.track))
      .map(point => [point.track, scene.project.tracks[point.track].fx?.[2] ?? 0x7f010000]),
    ...current.map(point => [point.track, word(point)])
  ];
}

function autoSlicer(kind, bars, project, bass, drums) {
  const fast = project.bpm >= 150;
  const step = Math.max(0, bars - 1);
  const make = (track, bar, mode, pattern, rate, depth) => ({track, bar, mode, pattern, rate, depth});
  if (kind === 'build' && drums) return [make(4, step, 1, fast ? 7 : 3, fast ? 2 : 1, 90)];
  if (kind === 'fill' && drums) return [make(4, step, 2, fast ? 11 : 5, fast ? 2 : 1, 102),
    ...(bass >= 0 ? [make(bass, step, 1, 3, 1, 66)] : [])];
  if (kind === 'breakout' && bass >= 0) return [make(bass, 0, 1, fast ? 5 : 1, 1, 76)];
  if (kind === 'breakdown' && fast && bass >= 0) return [make(bass, 0, 1, 5, 1, 110)];
  if (kind === 'roll' && drums) return [make(4, step, 2, fast ? 8 : 4, 1, 83)];
  if (kind === 'transition' && drums) return [make(4, step, 1, 5, 1, 69)];
  return [];
}

function renderArrangementScene(scene, kinds) {
  const project = structuredClone(scene.project);
  const active = kind => kinds.includes(kind) && scene.transitionClips?.[kind] === 1;
  if (active('breakdown')) {
    project.tracks[4].mix |= mutedTrackBit;
    const bass = project.tracks.slice(0, 4).find(part => {
      if (part.mix & mutedTrackBit) return false;
      const length = patternLength(part.mix);
      return eventLanes(part).some(events =>
        events.slice(0, length).some(word => word && decodeNote(word)?.pitch < 48));
    });
    const bassTrack = project.tracks.indexOf(bass);
    if (bass && !scene.slicer?.some(point => point.track === bassTrack && point.mode)) bass.mix |= mutedTrackBit;
  }
  const result = { ...scene, project, slicerChanges: Array.from({ length: scene.bars }, (_, bar) => slicerBarChanges(scene, bar)) };
  const drum = project.tracks[4];
  if (drum.mix & mutedTrackBit) return result;
  const steps = scene.bars * 16;
  const { length: sourceLength, hits, snare, crash } = analyzeDrums(project);
  const loudness = snare?.note.velocity ?? 104;
  const accentVelocity = (relative, kind) => Math.max(1, Math.min(127,
    Math.round(loudness * relative * (scene.transitionStrength?.[kind] ?? 100) / 10400)));
  const hats = hits.filter(({ note }) => [42, 44, 46].includes(note.pitch));
  const offbeats = hats.filter(({ step }) => step % 4 === 2).length;

  function variation(base, accents) {
    if (!accents.length) return base;
    const next = structuredClone(base);
    const part = next.tracks[4];
    const lanes = eventLanes(part);
    part.mix = withPatternLength(part.mix, steps);
    for (const bank of [lanes, part.offsets, part.modes, part.durations]) {
      bank.forEach(row => {
        const source = row.slice(0, sourceLength);
        for (let step = 0; step < steps; step++) row[step] = source[step % sourceLength];
      });
    }
    for (const [step, pitches, velocity, ratchet] of accents) {
      const pitch = pitches.find(p => {
        const row = drumNotes.indexOf(p) + 1;
        return row && !lanes[row][step] &&
          !lanes.some(events => events[step] && decodeNote(events[step]).pitch === p);
      });
      if (pitch === undefined) continue;
      const row = drumNotes.indexOf(pitch) + 1;
      lanes[row][step] = encodeNote(pitch, velocity, 82, 100);
      part.offsets[row][step] = part.durations[row][step] = 0;
      part.modes[row][step] = ratchet ? 1 : 0;
    }
    return next;
  }

  const opening = active('breakout') ? [[0, [crash?.note.pitch ?? 49, 49, 51, 46], accentVelocity(106, 'breakout'), false]] : [];
  const closing = [];
  if (active('build')) {
    for (let offset = 8; offset >= 2; offset -= 2)
      closing.push([steps - offset, offbeats * 2 > hats.length ? [46, 42, 38] : [42, 46, 38],
        accentVelocity(55 + (8 - offset) * 6, 'build'), false]);
  }
  if (active('fill') || active('roll')) {
    const backbeat = snare?.note.pitch ?? 38;
    const tones = [[45, 47, backbeat], [47, 50, backbeat], [50, backbeat, 39], [backbeat, 38, 40, 46]];
    tones.forEach((pitches, i) =>
      closing.push([steps - 4 + i, pitches, accentVelocity(65 + i * 12, active('roll') ? 'roll' : 'fill'), active('roll') && i >= 2]));
  }
  if (active('transition')) closing.push([steps - 1, [46, crash?.note.pitch ?? 49, 51], accentVelocity(96, 'transition'), false]);
  if (opening.length) result.openingProject = variation(project, opening);
  if (closing.length) result.closingProject = variation(scene.repeats === 1 ? result.openingProject ?? project : project, closing);
  return result;
}

function arrangementRepeatProject(scene, repeat) {
  return (repeat === scene.repeats - 1 ? scene.closingProject : null) ??
    (repeat === 0 ? scene.openingProject : null) ?? scene.project;
}

function drawTransitions(locked) {
  const list = $('transition-grid');
  const scene = arrangement.scenes[sceneIndex];
  const clips = scene?.transitionClips ?? {};
  $('transition-kind').disabled = locked || !scene;
  $('transition-add').disabled = locked || !scene || !!clips[$('transition-kind').value];
  list.replaceChildren(...Object.entries(clips).map(([kind, state]) => {
    const row = document.createElement('div');
    row.className = 'settings';
    const title = document.createElement('strong');
    title.textContent = transitionNames[kind] + (state === 2 ? ' · Muted' : '');
    const action = (label, run) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.disabled = locked;
      button.onclick = () => { run(); drawSong(); };
      return button;
    };
    row.append(title);
    if (kind !== 'breakdown') {
      const strength = document.createElement('input');
      strength.type = 'number';
      strength.min = 25;
      strength.max = 150;
      strength.value = scene.transitionStrength?.[kind] ?? 100;
      strength.disabled = locked;
      strength.onchange = () => {
        if (!within(strength.valueAsNumber, 25, 150)) {
          strength.value = scene.transitionStrength?.[kind] ?? 100;
          return;
        }
        (scene.transitionStrength ??= {})[kind] = strength.valueAsNumber;
      };
      const label = document.createElement('label');
      label.append('Accent strength % ', strength);
      row.append(label);
    }
    row.append(
      action(state === 2 ? 'Unmute clip' : 'Mute clip', () => { clips[kind] = state === 2 ? 1 : 2; }),
      action('Remove clip', () => { delete clips[kind]; delete scene.transitionStrength?.[kind]; }));
    return row;
  }));
}

$('song-save').onclick = () => {
  if (arrangement?.scenes.length && !songPlaying) saveSong();
};
$('song-open-saved').onclick = () => {
  if (playing || songPlaying || take || generation || nativeImport) return;
  try {
    const saved = localStorage.getItem(songKey);
    if (!saved) throw new Error('No saved Studio arrangement.');
    if (arrangement.scenes.length && !confirm('Open your saved arrangement and replace the current unsaved session?')) return;
    arrangement = validateSong(JSON.parse(saved));
    sceneIndex = arrangement.scenes.length ? 0 : -1;
    activateScene();
  } catch (error) { $('status').textContent = error.message; }
};
$('transition-kind').onchange = () => drawSong();
$('transition-add').onclick = () => {
  const scene = arrangement?.scenes[sceneIndex];
  if (!scene || playing || songPlaying || take || generation || nativeImport) return;
  const kind = $('transition-kind').value;
  if (!Object.hasOwn(transitionNames, kind)) return;
  arrangement.transitionTracks ??= [];
  if (!arrangement.transitionTracks.includes(kind)) arrangement.transitionTracks.push(kind);
  scene.transitionClips ??= {};
  if (scene.transitionClips[kind]) return;
  scene.transitionClips[kind] = 1;

  drawSong();
};
$('auto-song').onclick = () => {
  if (!project || playing || songPlaying || take || generation || nativeImport) return;
  const drums = analyzeDrums(project);
  const bars = Math.max(1, ...project.tracks.map(part => Math.ceil(patternLength(part.mix) / 16)));
  const melodic = project.tracks.slice(0, 4).flatMap((part, track) => {
    if (part.mix & mutedTrackBit) return [];
    const length = patternLength(part.mix);
    const notes = eventLanes(part).flatMap(lane => lane.slice(0, length).filter(Boolean).map(decodeNote))
      .filter(note => note.velocity && note.probability);
    if (!notes.length) return [];
    return [{ track, density: notes.length / length,
      pitch: notes.reduce((sum, note) => sum + note.pitch, 0) / notes.length }];
  });
  melodic.sort((a, b) => a.pitch - b.pitch || b.density - a.density || a.track - b.track);
  const bass = melodic[0]?.pitch < 50 ? melodic[0].track : -1;
  const accent = melodic.at(-1)?.track;
  const drumActive = !(project.tracks[4].mix & mutedTrackBit) && drums.hits.length > 0;
  const sections = [
    ['Intro', 1, null, melodic.slice(1 + (bass >= 0 && melodic.length > 2 ? 1 : 0)).map(x => x.track)],
    ['Groove', bars <= 2 ? 2 : 1, null, []],
    ['Build', 1, drumActive ? 'build' : null, accent !== bass ? [accent] : []],
    ['Breakdown', 1, drumActive && melodic.length ? 'breakdown' : null, melodic.length > 2 ? [bass] : []],
    ['Breakout', 1, drumActive ? 'breakout' : null, []],
    ['Return', 1, drumActive ? 'roll' : null, []],
    ['Fill', 1, drumActive ? 'fill' : null, accent !== bass ? [accent] : []],
    ['Outro', 1, drumActive ? 'transition' : null, melodic.slice(1).map(x => x.track)],
  ];
  arrangementBeforeAuto = { song: structuredClone(arrangement), index: sceneIndex };
  const tracks = [...new Set(sections.map(([, , kind]) => kind).filter(Boolean))];
  arrangement = { ...arrangement, transitionTracks: tracks, scenes: sections.map(([name, repeats, kind, muted]) => {
    const copy = structuredClone(project);
    const slicer = autoSlicer(kind, Math.min(16, bars), copy, bass, drumActive);
    for (const index of muted) if (copy.tracks[index]) copy.tracks[index].mix |= mutedTrackBit;
    if (kind === 'breakdown') {
      copy.tracks[4].mix |= mutedTrackBit;
      if (bass >= 0 && slicer.length) {
        const part = copy.tracks[bass];
        part.mix = (part.mix & ~mutedTrackBit & ~0xff0000) | (Math.round((part.mix >>> 16 & 255) * 0.55) << 16);
      } else if (bass >= 0 && melodic.length > 1) copy.tracks[bass].mix |= mutedTrackBit;
    }
    return { name, bars: Math.min(16, bars), repeats, project: copy,
      slicer,
      transitionClips: kind ? { [kind]: 1 } : {} };
  }) };
  sceneIndex = 0;
  activateScene();
  $('status').textContent = 'Auto Song created an editable arrangement for playback.';
};
$('auto-song-undo').onclick = () => {
  if (!arrangementBeforeAuto || playing || songPlaying || take || generation || nativeImport) return;
  ({ song: arrangement, index: sceneIndex } = arrangementBeforeAuto);
  arrangementBeforeAuto = undefined;
  activateScene();
};

let nativeSong, nativeReply, nativeRequestId = 0;
let pulseAnimation;

let queuedScene;
function showNextScene() {
  const grid = $('song-grid');
  grid.querySelector('.scene-next')?.classList.remove('scene-next');
  const mode = $('song-loop').value;
  const next = queuedScene ?? (mode === 'scene' ? activeScene :
    activeScene + 1 === arrangement.scenes.length && mode === 'song' ? 0 : activeScene + 1);
  const upcoming = activeScene >= 0 && arrangement.scenes[next];
  $('next-scene').textContent = upcoming
    ? `${queuedScene == null ? 'Next' : 'Queued'} · ${next + 1} · ${upcoming.name}`
    : activeScene >= 0 ? 'End of song' : '';
  if (upcoming && next !== activeScene)
    grid.querySelector(`[data-arrangement-scene="${next}"]`)?.classList.add('scene-next');
}

function showArrangementBeat(index, downbeat, pulse = true) {
  const changed = activeScene !== index;
  if (changed) {
    const previous = $('song-grid').querySelector('.scene-playing');
    previous?.classList.remove('scene-playing');
    previous?.querySelectorAll('.song-clip.active').forEach(clip => clip.classList.remove('active'));
    activeScene = index;
    if (queuedScene === index) queuedScene = undefined;
    showNextScene();
  }
  const row = $('song-grid').querySelector(`[data-arrangement-scene="${index}"]`);
  if (!row) return;
  row.classList.add('scene-playing');
  row.querySelectorAll('.song-cell:not(.muted) .song-clip[data-notes=true]').forEach(clip => clip.classList.add('active'));
  if (changed) {
    const grid = $('song-grid');
    const outer = grid.getBoundingClientRect(), inner = row.getBoundingClientRect();
    const top = outer.top + (grid.querySelector('.song-heading')?.offsetHeight ?? 0);
    if (inner.top < top) grid.scrollTop += inner.top - top;
    else if (inner.bottom > outer.top + grid.clientHeight) grid.scrollTop += inner.bottom - outer.top - grid.clientHeight;
  }
  if (!pulse || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  pulseAnimation?.cancel();
  pulseAnimation = row.animate([
    { filter: downbeat ? 'brightness(1.78)' : 'brightness(1.55)' },
    { filter: 'brightness(1)' },
  ], { duration: 190, easing: 'ease-out' });
}

// Only the small live firmware queue can advance between replies. Reject an
// older asynchronous notification instead of treating it as a forward wrap.
function nativeReadPosition(session, read) {
  if (session.absoluteRead === undefined) return read;
  const delta = (read - session.absoluteRead) & 0xffff;
  if (delta < 0x8000) session.absoluteRead += delta;
  return session.absoluteRead;
}

function receiveNativeSong(data) {
  if ((!nativeReply && !nativeSong?.notifications) || data.at(-1) !== 0xf7 || data.length > 24) return;
  const msg = unpack7(data.slice(1, -1));
  if (msg.length !== 14 || msg[0] !== 0 || msg[1] !== 0x59 || msg[2] !== 0x58 ||
      msg[3] !== 7 || msg[4] || msg[5]) return;
  const body = msg.slice(6, -1);
  if ((~body.reduce((sum, v) => sum + v, 0) & 255) !== msg.at(-1)) return;
  if (body[1] === 7 && nativeSong?.notifications && body[2] === nativeSong.token) {
    nativeSong.progress = { state: body[4], read: nativeReadPosition(nativeSong, body[5] | body[6] << 8) };
    nativeSong.wake?.();
    return;
  }
  if (nativeReply && body[0] === nativeReply.id && body[1] === nativeReply.op && body[2] === nativeReply.token)
    nativeReply.finish(body);
}

function nativeSongRequest(session, op, args = []) {
  if (nativeReply || verifiedOutput() !== session.output)
    return Promise.reject(new Error('FM-1 connection changed.'));
  const id = ++nativeRequestId & 255;
  const body = [id, op, session.token, ...args];
  const check = ~body.reduce((sum, v) => sum + v, 0) & 255;
  return new Promise((resolve, reject) => {
    const packet = [0xf0, ...pack7([0, 0x59, 0x58, body.length & 255, body.length >>> 8, 0, ...body, check]), 0xf7];
    const retryable = op === 0 || op === 2 || op === 4 || op === 9 || op === 10 || op === 11;
    let attempts = 0, timer;
    function transmit() {
      if (verifiedOutput() !== session.output) { finish(null); return; }
      attempts++;
      timer = setTimeout(() => {
        if (retryable && attempts < 3 && (!session.stop || op === 4)) transmit();
        else finish(null);
      }, retryable ? 140 : 500);
      try { session.output.send(packet); } catch { finish(null); }
    }
    function finish(reply) {
      clearTimeout(timer);
      nativeReply = null;
      if (!reply) reject(new Error('FM-1 did not acknowledge native Song Mode.'));
      else if (reply[3]) {
        const errors = {
          1: 'Stop FM-1 transport and recording and select internal clock.',
          2: 'FM-1 rejected the command. Check that Studio and firmware match.',
          3: 'Enable Song Backup on the FM-1.',
          4: 'The saved source is missing, changed, or incompatible. Reimport a compatible loop.',
          5: 'Save your current FM-1 loop before playback, then retry.',
        };
        reject(new Error(errors[reply[3]] ?? 'FM-1 rejected playback.'));
      }
      else {
        if (op === 5) session.absoluteRead = 0;
        resolve({ state: reply[4], read: nativeReadPosition(session, reply[5] | reply[6] << 8) });
      }
    }
    nativeReply = { id, op, token: session.token, finish };
    transmit();
  });
}

// Only share an already recalled native sound state when all instrument
// settings match. Sequencer data, clock and level/pan are streamed separately.
function nativeSoundKey(project, includeFx = true, includeExpression = true, includeSynth = true) {
  const sorted = value => value && typeof value === 'object' && !Array.isArray(value) ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
  return JSON.stringify(sorted({
    drumFilters: project.drumFilters, mixer: project.mixer, metronome: project.metronome,
    tracks: project.tracks.map(part => {
      const { patch, envelope, harmony, lfo, expression, ...voice } = part.nativeVoice ?? {};
      if (includeExpression && expression !== undefined) voice.expression = expression;
      return [sorted(includeFx ? { ...voice, harmony, lfo } : voice),
        includeSynth ? part.timbre : null, includeSynth ? part.fmEnvelopes : null, includeFx ? part.fx : null];
    }),
  }));
}

function nativeSceneProgram(project) {
  return [
    ...project.tracks.flatMap(part => [part.patch & 255, part.patch >>> 8]),
    ...project.tracks.slice(0, 4).flatMap(part => {
      const envelope = part.nativeVoice.envelope;
      return [envelope & 255, envelope >>> 8 & 255, envelope >>> 16 & 255, envelope >>> 24,
        (part.mix & modernSynth ? 1 : 0) | (part.mix & advancedSynth ? 2 : 0)];
    }),
  ];
}

function nativeSceneCapabilities(scenes, sourceCount, firmware) {
  const first = scenes[0].project;
  const modern = firmware >= 75000187;
  const sceneFxSupported = firmware >= 75000188;
  const expressionCandidate = firmware >= 75000193;
  const synthCandidate = firmware >= 75000194;
  const programsAvailable = scenes.every(({ project }) =>
    project.tracks.slice(0, 4).every(part => part.nativeVoice) &&
    (!sceneFxSupported || project.tracks.every(part => part.fx)));
  const matches = scenes.every(({ project }) =>
    nativeSoundKey(project, !sceneFxSupported, !expressionCandidate, !synthCandidate) ===
      nativeSoundKey(first, !sceneFxSupported, !expressionCandidate, !synthCandidate));
  const programSupported = modern && programsAvailable && matches;
  if (sourceCount > 1 && !programSupported)
    return { error: 'Native playback across saved loops requires matching custom sound controls and complete native sound settings.' };
  if (!matches)
    return { error: 'Native scenes require matching custom controls. Preview offline to hear those differences.' };
  const mixKey = project => project.tracks.map(part => part.mix >>> 8 & 65535).join(',');
  const varyingMix = scenes.some(({ project }) => mixKey(project) !== mixKey(first));
  const automation = scenes.some(scene => scene.automation?.length);
  const expressionKey = project => project.tracks.slice(0, 4).map(part => part.nativeVoice?.expression ?? 0).join(',');
  const expressionRequired = expressionCandidate &&
    scenes.some(({ project }) => expressionKey(project) !== expressionKey(first));
  const synthKey = project => JSON.stringify(project.tracks.slice(0, 4)
    .map(part => [part.timbre ?? 0, ...Array.from({ length: 7 }, (_, index) => part.fmEnvelopes?.[index] ?? 0)]));
  const synthRequired = synthCandidate && scenes.some(({ project }) => synthKey(project) !== synthKey(first));
  if ((expressionRequired || synthRequired) && !programSupported)
    return { error: 'Reimport complete native sound settings to stream expression changes.' };
  if (!modern && (varyingMix || automation))
    return { error: 'This FM-1 firmware cannot play scene mix settings. Update firmware or preview offline.' };
  return { programSupported, sceneFxSupported, clockSupported: modern,
    ...(expressionRequired ? { expressionRequired } : {}),
    ...(synthRequired ? { synthRequired } : {}),
    mixSupported: modern && (sourceCount > 1 || varyingMix || automation) };
}

function nativeSceneMix(scene, bar) {
  const bytes = scene.project.tracks.flatMap(part =>
    [part.mix >>> 16 & 255, part.mix >>> 8 & 255]);
  // A point holds until superseded in the current repeat. The next
  // repeat or scene starts from its own mix snapshot again.
  for (const point of [...(scene.automation ?? [])].sort((a, b) => a.bar - b.bar)) {
    if (point.bar > bar) break;
    if (point.level !== undefined) bytes[2 * point.track] = point.level;
    if (point.pan !== undefined) bytes[2 * point.track + 1] = point.pan;
  }
  return bytes;
}

function nativeStep(session, absolute) {
  const position = session.loop ? absolute % session.total : absolute;
  const scene = session.scenes.find(item => position < item.end);
  const local = position - scene.start;
  const step = local % (scene.bars * 16);
  const words = [];
  let flags = !session.loop && position + 1 === session.total ? 128 : 0;
  arrangementRepeatProject(scene, Math.floor(local / (scene.bars * 16))).tracks.forEach((part, track) => {
    if (part.mix & mutedTrackBit) {
      flags |= 1 << track;
      return;
    }
    const index = step % patternLength(part.mix);
    eventLanes(part).forEach((lane, row) => {
      const note = decodeNote(lane[index]);
      if (!note.velocity || !note.probability) return;
      const ticks = part.durations?.[row]?.[index] ?? 0;
      words.push(track, note.pitch, note.velocity, note.gate, Math.min(100, note.probability),
        (part.offsets?.[row]?.[index] ?? 0) | (part.modes?.[row]?.[index] ?? 0) << 4, ticks & 255, ticks >>> 8);
    });
  });
  const automation = session.mixSupported && step % 16 === 0 ? nativeSceneMix(scene, step / 16) : [];
  if (automation.length) flags |= 32;
  const clock = session.clockSupported && local === 0 ? [scene.project.bpm, scene.project.swing] : [];
  if (clock.length) flags |= 64;
  const slicerChanges = step % 16 === 0 ? scene.slicerChanges?.[step / 16] ?? [] : [];
  const restoreAtRepeat = local > 0 && step === 0 && scene.slicerChanges?.some(changes => changes.length);
  const program = session.programSupported && (local === 0 || slicerChanges.length || restoreAtRepeat) ?
    nativeSceneProgram(scene.project) : [];
  const bytes = word => [word & 255, word >>> 8 & 255, word >>> 16 & 255, word >>> 24];
  const fx = session.sceneFxSupported && program.length ? [
    ...scene.project.tracks.slice(0, 4).flatMap(part => [part.nativeVoice.harmony, part.nativeVoice.lfo].flatMap(bytes)),
    ...scene.project.tracks.flatMap((part, track) => part.fx.flatMap((word, page) =>
      bytes(page === 2 ? slicerChanges.find(change => change[0] === track)?.[1] ?? word : word)))
  ] : [];
  const expression = session.expressionSupported && fx.length ?
    scene.project.tracks.slice(0, 4).flatMap(part => bytes(part.nativeVoice.expression ?? 0)) : [];
  return [absolute & 255, absolute >>> 8 & 255, flags,
    words.length / 8 | (program.length ? 128 : 0) | (fx.length ? 64 : 0),
    ...automation, ...clock, ...program, ...fx, ...expression, ...words];
}

function nativeSynthSidecar(session, absolute) {
  const position = session.loop ? absolute % session.total : absolute;
  const scene = session.scenes.find(item => position < item.end);
  return [absolute & 255, absolute >>> 8 & 255, ...scene.project.tracks.slice(0, 4).flatMap(part =>
    [part.timbre ?? 0, ...Array.from({ length: 7 }, (_, index) => part.fmEnvelopes?.[index] ?? 0)]
      .flatMap(word => [word & 255, word >>> 8 & 255, word >>> 16 & 255, word >>> 24]))];
}

async function serveNativeSong(session) {
  let cursor = 0;
  try {
    await nativeSongRequest(session, 0);
    if (session.probeExpression) {
      try {
        await nativeSongRequest(session, 8);
        session.expressionSupported = true;
      } catch (error) {
        if (session.expressionRequired || verifiedOutput() !== session.output) throw error;
      }
    }
    if (session.probeSynth && session.expressionSupported) {
      try {
        await nativeSongRequest(session, 10);
        session.synthSupported = true;
      } catch (error) {
        if (session.synthRequired || verifiedOutput() !== session.output) throw error;
      }
    }
    if (session.synthRequired && !session.synthSupported)
      throw new Error('This FM-1 firmware does not support scene timbre and FM operator changes.');
    const sources = new Map();
    for (const { slot, sha256 } of session.origins ?? [session.origin]) {
      if (session.stop) return;
      const [candidate] = await songReader.read(slot, slot);
      if (!candidate || await nativeDigest(candidate.bytes) !== sha256)
        throw new Error('Saved FM-1 source missing or changed. Reimport the loop from the connected device.');
      sources.set(slot, candidate);
    }
    const slot = session.origin.slot;
    const saved = sources.get(slot);
    if (session.stop) return;
    const crc = crc32(saved.bytes);
    const { bpm, swing } = session.scenes[0].project;
    session.prepared = true;
    await nativeSongRequest(session, 5, [slot, saved.bytes.length & 255, saved.bytes.length >>> 8,
      ...[0, 8, 16, 24].map(shift => crc >>> shift & 255), bpm, swing]);
    try {
      await nativeSongRequest(session, 6);
      session.notifications = true;
    } catch (error) {
      if (verifiedOutput() !== session.output) throw error;
    }
    let progress = { state: 1, read: 0 };
    while (!session.stop && progress.state <= 2) {
      while (!session.stop && progress.state <= 2 && cursor - progress.read < 8 && (session.loop || cursor < session.total)) {
        if (cursor >= 65520 && !session.wrapSupported)
          throw new Error('This FM-1 firmware reached its native session step limit. Restart playback.');
        const absolute = cursor++;
        const packet = nativeStep(session, absolute);
        let op = session.expressionSupported && (packet[3] & 64) ? 9 : 2;
        if (op === 9 && session.synthSupported) {
          await nativeSongRequest(session, 10, nativeSynthSidecar(session, absolute));
          if (session.stop) break;
          op = 11;
        }
        progress = await nativeSongRequest(session, op, packet);
      }
      if (session.stop) break;
      if (progress.state === 1) progress = await nativeSongRequest(session, 3);
      else if (progress.state === 2) {
        if (!session.progress && !session.stop) {
          await new Promise(resolve => {
            const timer = setTimeout(wake, session.notifications ? 250 : 22);
            function wake() {
              clearTimeout(timer);
              session.wake = null;
              resolve();
            }
            session.wake = wake;
          });
        }
        if (session.stop) break;
        const notification = session.progress;
        session.progress = null;
        if (notification && notification.read >= progress.read) progress = notification;
        else progress = await nativeSongRequest(session, 0);
      }
      const position = session.loop ? Math.max(0, progress.read - 1) % session.total : Math.max(0, progress.read - 1);
      const entry = session.scenes.find(item => position >= item.start && position < item.end);
      if (entry && progress.read && progress.state === 2) {
        const local = position - entry.start;
        const span = entry.bars * 16;
        updateSongProgress(entry.index, Math.floor(local / span), local % span);
        const beat = Math.floor((progress.read - 1) / 4);
        if (activeScene !== entry.index)
          $('song-position').textContent = `FM-1 playing scene ${entry.index + 1}`;
        if (session.beat !== beat || activeScene !== entry.index) {
          showArrangementBeat(entry.index, local % 16 < 4);
          session.beat = beat;
        }
      }
    }
    if (progress.state === 4) throw new Error('Native queue underrun. Playback stopped on the FM-1.');
    const reason = { 5: 'FM-1 transport stopped', 6: 'FM-1 disconnected', 7: 'FM-1 recording interrupted playback' };
    $('song-position').textContent = reason[progress.state] ?? 'FM-1 arrangement stopped';
  } catch (error) {
    $('song-position').textContent = error.message;
  } finally {
    if (session.prepared) {
      try { await nativeSongRequest(session, 4); } catch {}
    }
    pulseAnimation?.cancel();
    nativeSong = null;
    songPlaying = false;
    activeScene = -1;
    draw();
  }
}

function updateSongProgress(index, repeat, step) {
  const scene = arrangement.scenes[index];
  if (!scene) return;
  const size = scene.bars * 16;
  const before = arrangement.scenes.slice(0, index).reduce((n, entry) => n + entry.bars * 16 * entry.repeats, 0);
  const total = arrangement.scenes.reduce((n, entry) => n + entry.bars * 16 * entry.repeats, 0);
  $('bar-progress').value = (step % 16 + 1) / 16;
  $('loop-progress').value = (step + 1) / size;
  $('song-progress').value = (before + repeat * size + step + 1) / total;
}

function playBrowserSong() {
  if (playing || songPlaying || take || generation || !arrangement?.scenes.length) return;
  songPlaying = true;
  send('song-start', { song: { scenes: arrangement.scenes.map(scene => renderArrangementScene(scene, arrangement.transitionTracks ?? [])), index: sceneIndex, loop: $('song-loop').value } });
  draw();
}
$('song-stop').onclick = () => {
  if (nativeSong) { nativeSong.stop = true; nativeSong.wake?.(); }
  else if (songPlaying) send('song-stop');
};
$('song-play').onclick = () => {
  if (songPlaying) return;
  if (playing || take || generation || nativeImport || readingSongs || !arrangement?.scenes.length) return;
  const output = $('song-target').value === 'browser' ? undefined : verifiedOutput();
  if (!output) { playBrowserSong(); return; }
  const mode = $('song-loop').value;
  const ordered = mode === 'scene' ? [arrangement.scenes[sceneIndex]] :
    mode === 'song' ? [...arrangement.scenes.slice(sceneIndex), ...arrangement.scenes.slice(0, sceneIndex)] :
    arrangement.scenes.slice(sceneIndex);
  let total = 0;
  const scenes = ordered.map(scene => {
    const start = total;
    total += scene.bars * scene.repeats * 16;
    return { ...renderArrangementScene(scene, arrangement.transitionTracks ?? []), start, end: total,
      index: arrangement.scenes.indexOf(scene) };
  });
  const origin = scenes[0].project.nativeOrigin;
  const origins = new Map();
  for (const { project } of scenes) {
    const source = project.nativeOrigin;
    if (!source || (origins.has(source.slot) && origins.get(source.slot).sha256 !== source.sha256)) {
      $('song-position').textContent = 'Reimport missing or conflicting FM-1 loop sources.';
      return;
    }
    origins.set(source.slot, source);
  }
  const capabilities = nativeSceneCapabilities(scenes, origins.size, verifiedFm1?.version);
  if (capabilities.error) {
    $('song-position').textContent = capabilities.error;
    return;
  }
  if (scenes.some(scene => scene.slicer?.length) && (!capabilities.programSupported || !capabilities.sceneFxSupported)) {
    $('song-position').textContent = 'SLICER automation requires complete native scene settings and scene FX support. Select Browser output for this song.';
    return;
  }
  if (!capabilities.clockSupported && scenes.some(scene => scene.project.bpm !== scenes[0].project.bpm ||
      scene.project.swing !== scenes[0].project.swing)) {
    $('song-position').textContent = 'FM-1 playback requires shared tempo and swing.';
    return;
  }
  nativeSong = { output, origin, token: (nativeRequestId + 1) & 255, scenes, total, loop: mode !== 'off', wrapSupported: verifiedFm1?.version >= 75000187,
    origins: [...origins.values()], ...capabilities,
    probeExpression: capabilities.programSupported && verifiedFm1.version >= 75000193,
    probeSynth: capabilities.programSupported && verifiedFm1.version >= 75000194 };
  songPlaying = true;
  $('song-position').textContent = 'Checking saved FM-1 source · keep transport stopped';
  draw();
  void serveNativeSong(nativeSong);
};
function arrangementMidi(song) {
  const ppq = 480, stepTicks = ppq / 4;
  const events = [];
  let position = 0, random = 1, previousBpm = 0;
  const withAutomation = song.scenes.some(scene => scene.automation?.length);
  let previousMix = [];
  function add(tick, order, bytes) { events.push({ tick, order, bytes }); }
  for (const scene of song.scenes) {
    const rendered = renderArrangementScene(scene, song.transitionTracks ?? []);
    let project = rendered.project;
    if (project.bpm !== previousBpm) {
      const tempo = Math.round(60000000 / project.bpm);
      add(position, 0, [0xff, 0x51, 3, tempo >>> 16, tempo >>> 8 & 255, tempo & 255]);
      previousBpm = project.bpm;
    }
    const swing = Math.round(stepTicks * project.swing / 200);
    const count = scene.bars * 16;
    for (let repeat = 0; repeat < scene.repeats; repeat++) {
      project = arrangementRepeatProject(rendered, repeat);
      for (let step = 0; step < count; step++) {
        const long = !(step & 1);
        const width = stepTicks + (long ? swing : -swing);
        const start = position + step * stepTicks + (long ? 0 : swing);
        if (withAutomation && !(step % 16)) {
          const mix = nativeSceneMix(scene, step / 16).map(value => Math.round(value * 127 / 255));
          for (let track = 0; track < 5; track++) {
            const channel = track === 4 ? 9 : track;
            for (let control = 0; control < 2; control++) {
              const index = track * 2 + control;
              if (mix[index] !== previousMix[index])
                add(start, 0, [0xb0 | channel, control ? 10 : 7, mix[index]]);
            }
          }
          previousMix = mix;
        }
        project.tracks.forEach((part, track) => {
          if (part.mix & mutedTrackBit) return;
          const channel = track === 4 ? 9 : track;
          const index = step % patternLength(part.mix);
          eventLanes(part).forEach((lane, row) => {
            const note = decodeNote(lane[index]);
            const mode = part.modes?.[row]?.[index] ?? 0;
            if (!note.velocity || !note.probability || mode === 2) return;
            random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
            if (random % 100 >= note.probability) return;
            const offset = Math.floor(width * (part.offsets?.[row]?.[index] ?? 0) / 16);
            const duration = part.durations?.[row]?.[index] ?? 0;
            const gate = Math.max(1, duration
              ? Math.round(duration * 128 * ppq * project.bpm / (44100 * 60))
              : Math.floor(width * note.gate / 192));
            const half = Math.floor(width / 2);
            const ratchet = mode === 1 && offset + half < width;
            const on = start + offset;
            const length = ratchet ? Math.min(gate, half) : gate;
            add(on, 2, [0x90 | channel, note.pitch, note.velocity]);
            add(on + length, 1, [0x80 | channel, note.pitch, 0]);
            if (ratchet) {
              add(on + half, 2, [0x90 | channel, note.pitch, note.velocity]);
              add(on + half + length, 1, [0x80 | channel, note.pitch, 0]);
            }
          });
        });
      }
      position += count * stepTicks;
    }
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const track = [];
  function delta(value) {
    const bytes = [value & 127];
    while (value >>>= 7) bytes.unshift((value & 127) | 128);
    track.push(...bytes);
  }
  let last = 0;
  for (const event of events) {
    delta(event.tick - last);
    track.push(...event.bytes);
    last = event.tick;
  }
  delta(Math.max(0, position - last));
  track.push(255, 47, 0);
  const size = track.length;
  return new Blob([Uint8Array.of(77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, ppq >>> 8, ppq & 255,
    77, 84, 114, 107, size >>> 24, size >>> 16 & 255, size >>> 8 & 255, size & 255), Uint8Array.from(track)],
    { type: 'audio/midi' });
}

$('song-export-midi').onclick = () => {
  if (!arrangement?.scenes.length || songPlaying) return;
  const file = URL.createObjectURL(arrangementMidi(arrangement));
  const anchor = document.createElement('a');
  anchor.href = file;
  anchor.download = 'slap-5-song.mid';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(file), 2000);
};
$('song-export').onclick = () => {
  const file = URL.createObjectURL(new Blob([JSON.stringify(arrangement)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = file;
  anchor.download = 'slap-5-song.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(file), 2000);
};
$('song-import').onchange = async () => {
  try {
    const input = $('song-import').files[0];
    if (!input) return;
    if (input.size > 16 * 1024 * 1024) throw new Error('Song exceeds the import limit.');
    arrangement = validateSong(JSON.parse(await input.text()));
    sceneIndex = arrangement.scenes.length ? 0 : -1;
    activateScene();
  } catch (error) { $('status').textContent = error.message; }
  finally { $('song-import').value = ''; }
};

function send(command, fields = {}) {
  worklet.port.postMessage({ type: 'app', command, ...fields });
}

let nativeImport, nativeImportId = 0;
function requestNativeSong(command, fields) {
  if (!project) throw new Error('Enable Studio audio first.');
  if (nativeImport) throw new Error('A native song request is already running.');
  if (fields.append && arrangement.scenes.length >= 16) throw new Error('Song Mode supports up to 16 scenes.');
  if (playing || songPlaying || take || generation) throw new Error('Stop Studio playback and recording first.');
  return new Promise((resolve, reject) => {
    const id = ++nativeImportId;
    const timer = setTimeout(() => {
      nativeImport = undefined;
      reject(new Error('The Studio audio engine did not answer.'));
    }, 5000);
    nativeImport = { id, resolve, reject, timer, origin: fields.origin, append: fields.append, decodeOnly: fields.decodeOnly };
    send(command, { ...fields, id });
  });
}
function sceneFromNative(project, origin) {
  const bars = Math.max(1, ...project.tracks.map(part => Math.ceil(patternLength(part.mix) / 16)));
  return { name: project.loopName || `FM-1 Slot ${origin.slot}`, bars, repeats: 1, project };
}

connectNativeSongEditor(
  (bytes, origin, append) => requestNativeSong('import-native-song', { bytes, origin, append, mixer: project?.mixer }),
  async songs => {
    if (!arrangement || arrangement.scenes.length + songs.length > 16)
      throw new Error('Song Mode supports up to 16 scenes.');
    const target = arrangement;
    const selected = sceneIndex;
    const previous = target.scenes.slice();
    const scenes = [];
    try {
      for (const { bytes, origin } of songs) {
        const imported = await requestNativeSong('import-native-song', { bytes, origin, decodeOnly: true, mixer: project?.mixer });
        scenes.push(sceneFromNative(imported, origin));
      }
      if (target !== arrangement || selected !== sceneIndex || previous.length !== target.scenes.length ||
          previous.some((scene, index) => scene !== target.scenes[index]))
        throw new Error('The arrangement changed while importing. Open the bank again.');
    } catch (error) {
      if (project) send('project', { project });
      throw error;
    }
    arrangement.scenes.splice(++sceneIndex, 0, ...scenes);
    activateScene();
    return `Added ${scenes.length} editable FM-1 scenes in slot order.`;
  }
);

const projectKey = 'slap-5-project';
function sync({ filtersOnly = false } = {}) {
  try {
    localStorage.setItem(projectKey, JSON.stringify(project));
  } catch {
    $('status').textContent = 'Local project storage is unavailable. Export to keep a copy.';
  }
  const scene = arrangement?.scenes[sceneIndex];
  if (scene) {
    scene.project = structuredClone(project);

  }
  if (filtersOnly) send('performance-filters', { mixer: project.mixer });
  else send('project', { project });
  draw();
}

function edit(change, options) {
  if (take || songPlaying || generation) return;
  const next = structuredClone(project);
  change(next);
  validateProject(next);
  stateBefore.push(project);
  if (stateBefore.length > 100) stateBefore.shift();
  stateAfter = [];
  project = next;
  sync(options);
}

const selected = () => project.tracks[track];
const pageStart = () => Math.floor(step / 64) * 64;
const noteAt = (part, lane, step) => ({ ...decodeNote(eventLanes(part)[lane][step]), timing: part.offsets[lane][step], duration: part.durations[lane][step], mode: part.modes[lane][step] });
const durationMs = units => Math.round(units * 128000 / 44100);
const durationUnits = ms => Math.min(65535, Math.round(ms * 44100 / 128000));
const noteStart = (cell, note) => left + (cell - pageStart() + note.timing / 16) * width;
function noteWidth(cell, note) {
  const base = 44100 * 15 / project.bpm;
  const swing = base * project.swing / 200;
  let span = cell % 2 ? base - swing : base + swing;
  const available = span * (1 - note.timing / 16);
  let samples = note.duration ? note.duration * 128 : span * note.gate / 192;
  let steps = Math.min(available, samples) / span;
  samples -= available;
  if (samples > 0) {
    const pairs = Math.floor(samples / (2 * base));
    steps += pairs * 2;
    samples -= pairs * 2 * base;
    span = 2 * base - span;
    steps += Math.min(span, samples) / span + Math.max(0, samples - span) / (2 * base - span);
  }
  return Math.max(2, width * steps);
}
function setNote(part, lane, step, note) {
  eventLanes(part)[lane][step] = note ? encodeNote(note.pitch, note.velocity, note.gate, note.probability) : 0;
  part.offsets[lane][step] = note?.timing ?? 0;
  part.durations[lane][step] = note?.duration ?? 0;
  part.modes[lane][step] = note?.mode ?? 0;
}
const pitchAt = row => track === 4 ? drumNotes[row] : 84 - row;
const noteLabel = (pitch) => track === 4 ? drums[drumRow(pitch)] :
  piano[pitch % 12] + (Math.floor(pitch / 12) - 1);

const defaultMixer = () => ({ solo: 0, duck: [0, 0, 0, 0], autoLevel: true, autoMix: false });
function drawMixer() {
  const mixer = project.mixer ?? defaultMixer();
  $('mix-level').checked = mixer.autoLevel;
  $('mix-auto').checked = mixer.autoMix;
  $('mix-filter').value = mixer.allFilter ?? 0;
  $('mix-filter').disabled = songPlaying;
  const channels = project.tracks.map((part, index) => {
    const channel = document.createElement('div');
    channel.className = 'mixer-channel settings';
    channel.style.setProperty('--clip-color', colors[index]);
    const title = document.createElement('strong');
    title.textContent = index === 4 ? 'Drums' : `Track ${index + 1}`;
    const meter = document.createElement('meter');
    meter.id = `meter-${index}`;
    meter.max = 160;
    meter.setAttribute('aria-label', `${title.textContent} activity`);
    channel.append(title, meter);
    const control = (name, type, value, update, limit = [0, 100], options) => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = type;
      if (type === 'checkbox') input.checked = !!value;
      else {
        input.min = limit[0]; input.max = limit[1]; input.value = value;
      }
      input.disabled = songPlaying;
      input.addEventListener('change', () => {
        const next = type === 'checkbox' ? input.checked : input.valueAsNumber;
        if (type === 'checkbox' || within(next, ...limit)) edit(p => update(p, next), options);
      });
      label.append(name, input);
      channel.append(label);
    };
    control('Level', 'number', Math.round((part.mix >>> 16 & 255) * 100 / 255), (p, value) => {
      p.tracks[index].mix = (p.tracks[index].mix & ~(255 << 16)) | Math.round(value * 255 / 100) << 16;
    });
    control('Pan', 'number', Math.round(((part.mix >>> 8 & 255) - 128) * 100 / 128), (p, value) => {
      p.tracks[index].mix = (p.tracks[index].mix & ~(255 << 8)) |
        (128 + Math.round(value * (value < 0 ? 128 : 127) / 100)) << 8;
    }, [-100, 100]);
    control('Mute', 'checkbox', part.mix & (1 << 24), (p, value) => {
      p.tracks[index].mix = (p.tracks[index].mix & ~(1 << 24)) | Number(value) << 24;
    });
    control('Solo', 'checkbox', mixer.solo & (1 << index), (p, value) => {
      const state = p.mixer ??= defaultMixer();
      state.solo = state.solo & ~(1 << index) | Number(value) << index;
    });
    if (index < 4) control('Duck', 'number', mixer.duck[index], (p, value) => {
      (p.mixer ??= defaultMixer()).duck[index] = value;
    });
    control('Track filter', 'number', mixer.trackFilter?.[index] ?? 0, (p, value) => {
      const state = p.mixer ??= defaultMixer();
      (state.trackFilter ??= [0, 0, 0, 0, 0])[index] = value;
    }, [-100, 100], { filtersOnly: true });
    return channel;
  });
  $('mixer-channels').replaceChildren(...channels);
}
$('mix-filter').onchange = () => {
  const value = $('mix-filter').valueAsNumber;
  if (project && within(value, -100, 100))
    edit(p => { (p.mixer ??= defaultMixer()).allFilter = value; }, { filtersOnly: true });
};
for (const [id, field] of [['mix-level', 'autoLevel'], ['mix-auto', 'autoMix']])
  $(id).onchange = () => { if (project) edit(p => { (p.mixer ??= defaultMixer())[field] = $(id).checked; }); };
$('studio-mixer').ontoggle = () => { if (worklet) send('meters', { enabled: $('studio-mixer').open }); if (project && $('studio-mixer').open) drawMixer(); };

function drawInstrument(part) {
  const pads = $('audition-pads');
  pads.replaceChildren(...(track === 4 ? drumNotes : [48, 60, 67, 72]).map(pitch => {
    const pad = document.createElement('button');
    pad.type = 'button';
    pad.textContent = noteLabel(pitch);
    pad.addEventListener('click', () => {
      send('audition', { track, pitch });
      if (track === 4) {
        const drumLane = $('drum-lane');
        drumLane.value = drumRow(pitch);
        drumLane.dispatchEvent(new Event('change'));
        $('audition-pads').children[drumNotes.indexOf(pitch)]?.focus({ preventScroll: true });
      }
    });
    return pad;
  }));
  filterPatches();
  const panel = $('instrument-editor');
  const engine = engines[part.patch];
  panel.hidden = track === 4 || (engine !== 0 && engine !== 2);
  if (panel.hidden) return;
  const heading = document.createElement('strong');
  heading.textContent = engine === 0 ? 'FM6' : 'Wavetable';
  panel.replaceChildren(heading);
  const field = (label, options, value, change) => {
    const wrapper = document.createElement('label');
    const select = document.createElement('select');
    select.replaceChildren(...options.map((name, index) => new Option(name, index)));
    select.value = value;
    select.addEventListener('change', () => change(Number(select.value)));
    wrapper.append(label, select);
    panel.append(wrapper);
  };
  const update = config => edit(next => {
    next.tracks[track].timbre = config >>> 0;
    next.tracks[track].mix |= advancedSynth | modernSynth;
  });
  if (engine === 0) {
    const config = part.timbre || 0x3ffda249;
    field('Routing', ['Serial', 'Branch', 'Layer'], config >>> 30, value => update((config & 0x3fffffff) | value << 30));
    const envelopes = part.fmEnvelopes ?? Array(7).fill(0);
    const editEnvelope = (slot, value) => {
      edit(next => {
        const voice = next.tracks[track];
        voice.fmEnvelopes = [...envelopes];
        voice.fmEnvelopes[slot] = value;
        voice.mix |= advancedSynth | modernSynth;
      });
      send('audition', { track, pitch: 60 });
    };
    const values = Array.from({ length: 16 }, (_, i) => String(i));
    field('Feedback', ['Factory', ...values], envelopes[6], value => editEnvelope(6, value));
    for (let op = 0; op < 6; op++) {
      const ratioShift = op * 3, levelShift = 18 + op * 2;
      field(`Op ${op + 1} ratio`, Array.from({ length: 8 }, (_, i) => ((i + 1) / 2).toFixed(1)),
        config >>> ratioShift & 7, value => update(config & ~(7 << ratioShift) | value << ratioShift));
      field(`Op ${op + 1} level`, ['Off', 'Low', 'Mid', 'Full'],
        config >>> levelShift & 3, value => update(config & ~(3 << levelShift) | value << levelShift));
      const envelope = envelopes[op] || 0x14561;
      ['Attack', 'Decay', 'Sustain', 'Release'].forEach((name, index) => {
        const shift = 4 * index;
        field(`Op ${op + 1} ${name}`, values, envelope >>> shift & 15,
          value => editEnvelope(op, envelope & ~(15 << shift) | value << shift));
      });
    }
  } else {
    const config = part.timbre || 0x80002040;
    const values = Array.from({ length: 128 }, (_, i) => String(i));
    field('Morph', values, config & 127, value => update(config & ~127 | value));
    field('Movement', values, config >>> 8 & 127, value => update(config & ~(127 << 8) | value << 8));
  }
}

function draw() {
  if (!project) return;
  drawSong();
  if ($('studio-mixer').open) drawMixer();
  const current = selected(), steps = patternLength(current.mix), first = pageStart(), last = Math.min(steps, first + 64);
  const rows = track === 4 ? drums.length : 49;
  document.documentElement.style.setProperty('--accent', colors[track]);
  $('roll').width = left + (last - first) * width;
  $('roll').height = top + rows * height;
  $('track-number').textContent = `TRACK ${track + 1}`;
  $('title').textContent = track === 4 ? 'Drum sequencer' : 'Piano roll';
  $('hint').textContent = 'Click to add. Drag a note to move it or drag its right edge to change the gate.';
  const drumTrack = track === 4;
  const legacy = drumTrack && current.patch < legacyDrumKits ? current.patch : -1;
  const patchSelect = $('patch');
  if (displayedKit !== drumTrack || displayedLegacy !== legacy || !patchSelect.options.length) {
    displayedKit = drumTrack;
    displayedLegacy = legacy;
    const options = drumTrack
      ? drumKits.slice(legacyDrumKits).map((name, i) => new Option(name, legacyDrumKits + i))
      : patches.map((name, i) => new Option(name, i));
    if (legacy >= 0) options.unshift(new Option(`${drumKits[legacy]} (legacy)`, legacy));
    patchSelect.replaceChildren(...options);
  }
  patchSelect.value = current.patch;
  drawInstrument(current);
  const normalSteps = [16, 32, 48, 64];
  const lengths = $('length');
  lengths.replaceChildren(...normalSteps.map(length => new Option(length, length)));
  if (!normalSteps.includes(steps)) lengths.append(new Option(`${steps} (legacy)`, steps));
  lengths.value = steps;
  $('prev-steps').disabled = first === 0;
  $('next-steps').disabled = last === steps;
  $('pan').value = current.mix >>> 8 & 255;
  $('level').value = Math.round((current.mix >>> 16 & 255) * 100 / 255);
  $('mute').checked = (current.mix >>> 24) & 1;
  $('bpm').value = project.bpm;
  $('swing').value = project.swing;
  $('metro').value = project.metronome;
  const page = Number($('fx-page').value);
  updateFilterControls();
  $('fx-knobs').replaceChildren(...fxPanels[page].map((name, knob) => {
    const label = document.createElement('label');
    const control = document.createElement('input');
    const shift = 8 * knob;
    control.type = 'number';
    control.min = 0;
    control.max = fxLimit(page, knob);
    control.value = current.fx[page] >>> shift & 255;
    control.addEventListener('change', () => {
      const value = control.valueAsNumber;
      if (within(value, 0, Number(control.max))) edit(p => {
        p.tracks[track].fx[page] = (p.tracks[track].fx[page] & ~(255 << shift) | value << shift) >>> 0;
      });
      else draw();
    });
    label.append(name, control);
    return label;
  }));
  $('undo').disabled = !stateBefore.length;
  $('redo').disabled = !stateAfter.length;
  $('tracks').querySelectorAll('button').forEach((b, i) => b.setAttribute('aria-selected', String(i === track)));
  $('drum-controls').hidden = track !== 4;
  $('generator').hidden = track !== 4;
  $('gen-apply').disabled = songPlaying && activeScene < 0 || !!generation || !!take;
  $('take').disabled = (playing && !take) || !!generation;
  $('quick-take').disabled = !!generation;
  const activeLane = lane ? lane - 1 : 0;
  $('drum-lane').value = activeLane;
  $('drum-mute').checked = !!(project.drumFilters & (1 << activeLane));
  $('drum-solo').checked = !!(project.drumFilters & (1 << (activeLane + 16)));
  const word = eventLanes(current)[lane][step];
  const note = noteAt(current, lane, step);
  $('position').textContent = word ? `Step ${step + 1} · ${noteLabel(note.pitch)}` : `Step ${step + 1}`;
  for (const [id, value] of Object.entries({ velocity: note.velocity, gate: note.gate, prob: note.probability, timing: note.timing })) {
    $(id).value = word ? value : '';
    $(id).disabled = !word;
  }
  $('step-mode').value = note.mode;
  $('step-mode').disabled = !word;
  $('hold-ms').value = word && track !== 4 ? durationMs(note.duration) : '';
  $('hold-ms').disabled = !word || track === 4;
  $('gate').disabled = !word || !!note.duration;
  $('clear').disabled = !word;
  const g = ctx2d;
  g.font = '12px "SLAP Nexus", system-ui';
  g.textBaseline = 'middle';
  for (let r = 0; r < rows; r++) {
    const pitch = pitchAt(r), y = top + height * r;
    g.fillStyle = track !== 4 && piano[pitch % 12].includes('♯') ? '#0e1320' : '#141a28';
    g.fillRect(0, y, $('roll').width, height - 1);
    g.fillStyle = '#c4c9d6';
    g.fillText(noteLabel(pitch), 12, y + height / 2);
  }
  g.fillStyle = '#c4c9d6';
  g.fillText('1/16', 12, top / 2);
  for (let s = first; s < last; s++) {
    const x = left + (s - first) * width;
    g.fillStyle = s === step ? colors[track] : s % 16 === 0 ? '#7791b8' : s % 4 === 0 ? '#424b64' : '#293247';
    g.fillRect(x, top, s === step ? 2 : 1, rows * height);
    g.fillStyle = '#c4c9d6';
    g.fillText(s % 16 === 0 ? `B${s / 16 + 1}` : s % 16 + 1, x + 5, top / 2);
    eventLanes(current).forEach((events, j) => {
      const cell = events[s];
      if (cell && !(s === drag?.from && j === drag.lane)) paintNote(s, noteAt(current, j, s));
    });
  }
  if (drag) paintNote(drag.to, drag.note);
}

function paintNote(s, note) {
  const row = track === 4 ? drumRow(note.pitch) : 84 - note.pitch;
  if (row < 0 || row >= (track === 4 ? drums.length : 49)) return;
  const x = noteStart(s, note), y = top + row * height + 2;
  const size = noteWidth(s, note);
  ctx2d.globalAlpha = 0.34 + note.velocity / 190;
  ctx2d.fillStyle = colors[track];
  ctx2d.fillRect(x, y, size, height - 5);
  ctx2d.fillStyle = '#fff';
  ctx2d.fillRect(x + size - 2, y + 3, 1, height - 11);
  ctx2d.globalAlpha = 1;
}

function hit(e) {
  const rect = $('roll').getBoundingClientRect(), x = e.clientX - rect.left - left, y = e.clientY - rect.top - top;
  const maxRow = track === 4 ? drums.length - 1 : 48;
  if (x < 0 || y < 0 || y >= (maxRow + 1) * height) return;
  const cell = pageStart() + Math.floor(x / width);
  if (cell >= patternLength(selected().mix)) return;
  return { cell, pitch: pitchAt(Math.floor(y / height)), x };
}

$('roll').addEventListener('pointerdown', e => {
  if (!project || e.button !== 0) return;
  const point = hit(e);
  if (!point) return;
  step = point.cell;
  const event = eventLanes(selected());
  const matches = (word, pitch) => word && (track === 4 ? drumRow(decodeNote(word).pitch) === drumRow(pitch) : decodeNote(word).pitch === pitch);
  let hitLane = event.findIndex(row => matches(row[step], point.pitch));
  if (hitLane < 0 && track !== 4) {
    const first = pageStart();
    for (let start = step - 1; start >= first && hitLane < 0; --start) {
      hitLane = event.findIndex((row, index) => {
        if (!matches(row[start], point.pitch)) return false;
        const previous = noteAt(selected(), index, start);
        return point.x + left <= noteStart(start, previous) + noteWidth(start, previous);
      });
      if (hitLane >= 0) step = start;
    }
  }
  lane = hitLane >= 0 ? hitLane : track === 4 ? drumRow(point.pitch) + 1 : event.findIndex(row => !row[step]);
  if (lane < 0) { lane = 0; $('status').textContent = 'All four note slots are occupied at this step.'; draw(); return; }
  const word = event[lane][step], note = noteAt(selected(), lane, step);
  if (word && (track === 4 ? drumRow(note.pitch) === drumRow(point.pitch) : note.pitch === point.pitch)) {
    const end = noteStart(step, note) + noteWidth(step, note) - left;
    const resize = point.x > end - 7 && point.x < end + 2;
    drag = { from: step, to: step, lane, note, initial: note.gate, initialDuration: note.duration, resize, start: point.x };
    $('roll').setPointerCapture(e.pointerId);
    draw();
  } else {
    edit(p => setNote(p.tracks[track], lane, step, { pitch: point.pitch, velocity: 100, gate: 140, probability: 100, timing: 0 }));
    send('audition', { track, pitch: point.pitch });
  }
});
$('roll').addEventListener('pointermove', e => {
  if (!drag) return;
  const point = hit(e);
  if (!point) return;
  if (drag.resize) {
    if (drag.initialDuration) {
      const deltaMs = (point.x - drag.start) * 15000 / (width * project.bpm);
      drag.note.duration = Math.max(1, durationUnits(durationMs(drag.initialDuration) + deltaMs));
    } else {
      drag.note.gate = Math.max(1, Math.min(255, Math.round(drag.initial + (point.x - drag.start) * 192 / width)));
    }
  } else {
    drag.to = point.cell;
    drag.note.pitch = point.pitch;
  }
  draw();
});
$('roll').addEventListener('pointerup', () => {
  if (!drag) return;
  const { from, to, lane: oldLane, note } = drag;
  drag = undefined;
  step = to;
  const events = eventLanes(selected());
  const destination = track === 4 ? drumRow(note.pitch) + 1 :
    events.findIndex((row, index) => !row[to] || (index === oldLane && from === to));
  if (destination < 0 || (events[destination][to] && !(destination === oldLane && from === to))) {
    $('status').textContent = 'The destination already contains a note.';
    draw();
    return;
  }
  lane = destination;
  edit(p => {
    setNote(p.tracks[track], oldLane, from, null);
    setNote(p.tracks[track], destination, to, note);
  });
});
$('roll').addEventListener('pointercancel', () => { drag = undefined; draw(); });

function numberInput(id, min, max, change) {
  $(id).addEventListener('change', () => {
    const value = $(id).valueAsNumber;
    if (project && within(value, min, max)) edit(p => change(p, value));
    else draw();
  });
}

for (let i = 0; i < 5; i++) {
  const button = document.createElement('button');
  button.textContent = i === 4 ? '5 · Drums' : `Track ${i + 1}`;
  button.className = 'track';
  button.style.setProperty('--track', colors[i]);
  button.addEventListener('click', () => {
    if (!project || take) return;
    track = i; step = 0; lane = 0; draw();
    $('view').scrollTop = i === 4 ? 0 : 10 * height;
    drawTakeKeys();
  });
  $('tracks').append(button);
}

function takeNote(pitch, velocity) {
  if (take && !take.finishing) send('record-note', { pitch, velocity });
}

function drawTakeKeys() {
  const pitches = track === 4 ? drumNotes : Array.from({ length: 12 }, (_, n) => 60 + n);
  $('take-keys').replaceChildren(...pitches.map(pitch => {
    const key = document.createElement('button');
    key.type = 'button';
    key.textContent = noteLabel(pitch);
    key.addEventListener('pointerdown', e => {
      if (!take) return;
      key.setPointerCapture(e.pointerId);
      takeNote(pitch, 100);
    });
    key.addEventListener('lostpointercapture', () => takeNote(pitch, 0));
    key.addEventListener('keydown', e => {
      if (take && !e.repeat && (e.key === ' ' || e.key === 'Enter')) takeNote(pitch, 100);
    });
    key.addEventListener('keyup', e => {
      if (e.key === ' ' || e.key === 'Enter') takeNote(pitch, 0);
    });
    return key;
  }));
}

let probingFm1 = false, verifiedFm1, mixerRead;
let readingSongs = false, filterRead;
const songReader = createSongReader(data => {
  const output = verifiedOutput();
  if (!output) throw new Error('FM-1 disconnected');
  output.send(data);
});

connectNativeRestore({
  available: () => !!verifiedOutput() && !probingFm1 && !readingSongs && !nativeSong,
  read: slot => songReader.read(slot, slot),
  write: (slot, bytes, previous) => songReader.restore(slot, bytes, previous),
  session: () => verifiedOutput() ? verifiedFm1 : null,
  encodeScene: async () => {
    const scene = project;
    const bytes = await requestNativeSong('export-native-song', { project: scene });
    return { bytes, scene, origin: scene.nativeOrigin };
  },
  committed: (song, sha256) => {
    if (song.scene && song.scene === project) {
      project = { ...project, nativeOrigin: { slot: song.slot, sha256 } };
      sync();
    }
  }
});

async function readDeviceBank(complete) {
  if (nativeSong || readingSongs || probingFm1 || !verifiedOutput()) return;
  readingSongs = true;
  updateMidiProbe();
  try {
    await readNativeBackups(() => songReader.read(), complete);
  } finally {
    readingSongs = false;
    updateMidiProbe();
  }
}
$('native-zip-device').addEventListener('click', () => readDeviceBank(false));
$('native-zip-all').addEventListener('click', () => readDeviceBank(true));

function verifiedOutput() {
  return verifiedFm1 &&
    midiAccess.inputs.get($('midi-input').value) === verifiedFm1.input &&
    midiAccess.outputs.get($('midi-output').value) === verifiedFm1.output &&
    verifiedFm1.input.state === 'connected' && verifiedFm1.output.state === 'connected'
    ? verifiedFm1.output : null;
}

let performanceReply, performanceId = 0, performanceCapture = false;

function readPerformanceReply(data) {
  if (!performanceReply || data.length > 100 || data.at(-1) !== 0xf7) return;
  const bytes = unpack7(data.slice(1, -1));
  const size = bytes[3];
  if (bytes[0] || bytes[1] !== 0x59 || bytes[2] !== 0x5a || bytes[4] || bytes[5] ||
      (size !== 3 && size !== 27) || bytes.length !== 7 + size) return;
  const body = bytes.slice(6, -1);
  if (body[0] !== performanceReply.id || body[1] !== performanceReply.op ||
      (~body.reduce((sum, byte) => sum + byte, 0) & 255) !== bytes.at(-1)) return;
  performanceReply.finish(body);
}

function requestPerformance(output, op) {
  const id = ++performanceId & 255;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(null), 1250);
    function finish(body) {
      clearTimeout(timer);
      performanceReply = null;
      if (!body || body[2]) reject(new Error('FM-1 diagnostics unavailable or capture expired.'));
      else resolve(body);
    }
    performanceReply = { id, op, finish };
    try {
      output.send([0xf0, ...pack7([0, 0x59, 0x5a, 2, 0, 0, id, op, ~(id + op) & 255]), 0xf7]);
    } catch { finish(null); }
  });
}

$('capture-performance').onclick = async () => {
  const output = verifiedOutput();
  if (!output || performanceCapture) return;
  performanceCapture = true;
  $('capture-performance').disabled = true;
  const status = $('performance-status');
  try {
    await requestPerformance(output, 1);
    status.textContent = 'Capturing for 8 seconds. Play your workload now.';
    await new Promise(resolve => setTimeout(resolve, 8000));
    if (verifiedOutput() !== output) throw new Error('FM-1 disconnected during capture.');
    const values = [];
    const pages = verifiedFm1.version >= 75000185 ? [2, 3, 4, 5] : [2, 3, 4];
    for (const page of pages) {
      if (verifiedOutput() !== output) throw new Error('FM-1 disconnected during capture.');
      const body = await requestPerformance(output, page);
      if (body.length !== 27) throw new Error('FM-1 returned an incomplete performance capture.');
      const view = new DataView(Uint8Array.from(body).buffer);
      for (let index = 0; index < 6; index++) values.push(view.getUint32(3 + index * 4, true));
    }
    const fields = ['callbacks', 'peakHalfTicks', 'deadlineMisses', 'xruns', 'halfTicks', 'appTicks',
      'voiceSpanTicks', 'effectsEstimatedTicks', 'core1Ticks', 'workerWaitTicks', 'coreOverlapTicks',
      'interruptTicks', 'nestedInterrupts', 'workerJobs', 'durationMs', 'midiRxPackets',
      'midiTxPackets', 'mirrorBytes'];
    if (pages.length === 4) fields.push('preLimiterPeakQ16', 'outputPeakQ16', 'outputOverrangeFrames');
    const report = Object.fromEntries(fields.map((field, index) => [field, values[index]]));
    const file = URL.createObjectURL(new Blob([JSON.stringify({ format: 'slap-5-performance-v1',
      firmware: verifiedFm1.identity, capturedAt: new Date().toISOString(), tickHz: 24000000,
      scalarFxSampleStride: 32, ...report }, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = file;
    link.download = 'slap-5-performance.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(file), 2000);
    status.textContent = `Saved ${report.callbacks} callbacks · ${report.deadlineMisses} deadline misses · ${report.xruns} XRUNs`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    performanceCapture = false;
    updateMidiProbe();
  }
};

function updateMidiProbe() {
  if (!verifiedOutput()) {
    verifiedFm1 = null;
    performanceReply?.finish(null);
    filterRead?.finish(false);
    songReader.cancel();
  }
  $('connection-state').textContent = verifiedFm1 ? 'FM-1 connected · USB' : 'FM-1 disconnected';
  $('capture-performance').disabled = performanceCapture || !verifiedFm1 || verifiedFm1.version < 75000184;
  refreshNativeRestore();
  $('native-zip-device').disabled = probingFm1 || !verifiedFm1 || readingSongs;
  $('native-zip-all').disabled = $('native-zip-device').disabled;
  updateFilterControls();
  $('midi-mix').disabled = probingFm1 || !verifiedFm1 || !!mixerRead;
  $('midi-read-mix').disabled = probingFm1 || !verifiedFm1?.mixerRead || !!mixerRead;
  $('midi-probe').disabled = probingFm1 || readingSongs || !midiAccess?.sysexEnabled || !$('midi-input').value || !$('midi-output').value;
}

function refreshMidiPorts() {
  for (const [id, ports] of [['midi-input', midiAccess.inputs], ['midi-output', midiAccess.outputs],
    ['clock-input', midiAccess.inputs], ['clock-output', midiAccess.outputs]]) {
    const select = $(id);
    const previous = select.value;
    const known = [...ports.values()].filter(port => port.state === 'connected');
    const prompt = { 'midi-input': 'All MIDI inputs', 'midi-output': 'Select output',
      'clock-input': 'Select source', 'clock-output': 'Select destination' }[id];
    select.replaceChildren(new Option(prompt, ''),
      ...known.map(port => new Option(port.name || port.id, port.id)));
    if (known.some(port => port.id === previous)) select.value = previous;
    select.disabled = !known.length;
  }
  attachMidiInputs();
  updateMidiProbe();
  $('midi-test').disabled = !$('midi-output').value;
  if (clockBridge && (midiAccess.inputs.get(clockBridge.input.id) !== clockBridge.input ||
      midiAccess.outputs.get(clockBridge.output.id) !== clockBridge.output ||
      clockBridge.input.state !== 'connected' || clockBridge.output.state !== 'connected')) clockBridge.stop();
  updateClockBridge();
}

let clockBridge, clockOpening = false;
function updateClockBridge() {
  const button = $('clock-toggle');
  button.textContent = clockBridge ? 'Stop clock bridge' : 'Start clock bridge';
  button.disabled = clockOpening || (!clockBridge && (!$('clock-input').value || !$('clock-output').value));
}
for (const id of ['clock-input', 'clock-output']) {
  $(id).addEventListener('change', () => { clockBridge?.stop(); updateClockBridge(); });
}
$('clock-toggle').addEventListener('click', async () => {
  if (clockBridge) { clockBridge.stop(); return; }
  if (clockOpening) return;
  const source = $('clock-input').value, destination = $('clock-output').value;
  clockOpening = true;
  updateClockBridge();
  try {
    const route = await createClockBridge(midiAccess?.inputs.get(source), midiAccess?.outputs.get(destination), () => {
        clockBridge = undefined;
        $('clock-status').textContent = 'Clock bridge stopped.';
        updateClockBridge();
      });
    if ($('clock-input').value !== source || $('clock-output').value !== destination) {
      route.stop();
      return;
    }
    clockBridge = route;
    $('clock-status').textContent = 'Forwarding clock and transport.';
  } catch (error) {
    $('clock-status').textContent = error.message;
  } finally {
    clockOpening = false;
    updateClockBridge();
  }
});

function attachMidiInputs() {
  const selectedInput = $('midi-input').value;
  for (const input of midiAccess.inputs.values()) {
    input.onmidimessage = selectedInput && input.id !== selectedInput ? null : ({ data }) => {
      const [status, pitch, velocity] = data;
      if (status === 0xf0 && verifiedFm1?.input === input) {
        songReader.receive(data);
        receiveNativeSong(data);
        readPerformanceReply(data);
      }
      if (filterRead && input === verifiedFm1?.input && status === filterRead.channel) {
        if (filterRead.command === 109) {
          if (pitch === 110 + filterRead.value) {
            filterRead.envelope = velocity;
            filterRead.finish(true);
          }
        } else if (filterRead.command === 107) {
          if (pitch === 107 && velocity < 64 && (velocity & 15) === filterRead.value) {
            filterRead.pad = velocity;
            filterRead.finish(true);
          }
        } else if (filterRead.command === 104) {
          if (pitch === 119 && velocity === 1) filterRead.expandedBank = true;
          if (pitch === 105 || pitch === 106) filterRead.program = velocity + (pitch - 105) * 128;
          else if (pitch >= 114 && pitch <= 116 && filterRead.expandedBank)
            filterRead.program = velocity + (pitch - 112) * 128;
          if (pitch === 104 && velocity === 127) filterRead.finish(filterRead.program !== undefined);
        } else {
          if (pitch === 74) filterRead.cutoff = velocity;
          if (pitch === 71) filterRead.resonance = velocity;
          if (pitch === 103 && velocity === 127)
            filterRead.finish(filterRead.cutoff !== undefined && filterRead.resonance !== undefined);
        }
      }
      if ((status & 0xf0) === 0xb0 && mixerRead && verifiedOutput()) {
        const track = mixerRead.tracks[(status & 15) - mixerRead.base];
        if (track && !track.done) {
          if (pitch === 7) track.level = velocity;
          else if (pitch === 10) track.pan = velocity;
          else if (pitch === 102 && velocity === 127 && track.level !== undefined && track.pan !== undefined) {
            track.done = true;
            if (mixerRead.tracks.every(part => part.done)) mixerRead.finish(true);
          }
        }
      }
      if ((status & 0xf0) === 0x90) takeNote(pitch, velocity);
      else if ((status & 0xf0) === 0x80) takeNote(pitch, 0);
    };
  }
}

async function enableMidi() {
  if (midiAccess?.sysexEnabled) return;
  $('use-midi').disabled = true;
  try {
    try {
      midiAccess = await navigator.requestMIDIAccess({ sysex: true });
    } catch {
      midiAccess = await navigator.requestMIDIAccess();
      $('status').textContent = 'MIDI notes are available. FM-1 verification requires SysEx permission.';
    }
    midiAccess.onstatechange = refreshMidiPorts;
    refreshMidiPorts();
    $('use-midi').textContent = 'MIDI enabled';
    $('use-midi').disabled = true;
  } catch (error) {
    $('status').textContent = `MIDI unavailable. ${error.message}`;
    $('use-midi').disabled = false;
  }
}

$('use-midi').addEventListener('click', enableMidi);
$('connect-fm1').addEventListener('click', async () => {
  const button = $('connect-fm1');
  button.disabled = true;
  $('connect-status').textContent = 'Looking for a compatible FM-1 over USB…';
  try {
    if (!navigator.requestMIDIAccess) throw new Error('Use a browser with Web MIDI support, or use the browser engine.');
    const midi = enableMidi();
    $('start').click();
    await midi;
    if (!midiAccess) throw new Error('USB MIDI access is unavailable. Check browser permissions.');
    for (const id of ['midi-input', 'midi-output']) {
      const select = $(id);
      const ports = [...select.options].filter(option => option.value);
      const named = ports.filter(option => /FM[- ]?1/i.test(option.text));
      if (named.length === 1) select.value = named[0].value;
      else if (ports.length === 1) select.value = ports[0].value;
      select.dispatchEvent(new Event('change'));
    }
    if (!midiAccess?.sysexEnabled) throw new Error('Allow USB MIDI SysEx access to verify FM-1.');
    if (!$('midi-input').value || !$('midi-output').value)
      throw new Error('Connect one FM-1 by USB, then try again.');
    await probeFm1();
    if (!verifiedOutput()) throw new Error($('status').textContent || 'FM-1 did not answer.');
    $('connect-status').textContent = 'FM-1 verified. Stop hardware playback and enable SONG BACKUP to read saved loops.';
    document.body.classList.add('studio-connected');
    const advanced = $('studio-advanced');
    advanced.open = false;
    $('studio-performance').scrollIntoView({ block: 'start' });
  } catch (error) {
    $('connect-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('midi-input').addEventListener('change', () => {
  attachMidiInputs();
  updateMidiProbe();
});
$('midi-output').addEventListener('change', () => {
  updateMidiProbe();
  $('midi-test').disabled = !$('midi-output').value;
});
async function probeFm1() {
  if (probingFm1 || mixerRead || !midiAccess?.sysexEnabled) return;
  const input = midiAccess.inputs.get($('midi-input').value);
  const output = midiAccess.outputs.get($('midi-output').value);
  if (!input || !output || input.state !== 'connected' || output.state !== 'connected') return;
  verifiedFm1 = null;
  probingFm1 = true;
  updateMidiProbe();
  try {
    const access = {inputs: new Map([[input.id, input]]), outputs: new Map([[output.id, output]])};
    const id = await new Updater(access).probe(input.name);
    if (!id || id.model !== 'FM-1' || id.open ||
        input.state !== 'connected' || output.state !== 'connected' ||
        $('midi-input').value !== input.id || $('midi-output').value !== output.id)
      throw new Error('No running FM-1 answered on the selected ports.');
    if (/^FM-1_75\d{6}$/.test(id.text)) verifiedFm1 = { input, output, identity: id.text, version: id.version, mixerRead: id.version >= 75000172 };
    $('status').textContent = `Verified over USB: ${id.text}.`;
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    probingFm1 = false;
    attachMidiInputs();
    updateMidiProbe();
  }
}
$('midi-probe').addEventListener('click', probeFm1);
function updateFilterControls() {
  const blocked = !project || !verifiedFm1 || probingFm1 || filterRead ||
    readingSongs || mixerRead || playing || songPlaying || take || generation;
  $('live-envelope').hidden = track === 4;
  $('read-live-envelope').disabled = $('apply-live-envelope').disabled = !!blocked || track === 4;
  $('read-live-pad').disabled = $('apply-live-pad').disabled = !!blocked || track !== 4;
  $('read-live-program').disabled = !!blocked;
  $('apply-live-program').disabled = !!blocked;
  $('read-live-filter').disabled = $('apply-live-filter').disabled = !!blocked || Number($('fx-page').value) !== 1;
}

function requestLiveSound(output, channel, command, complete, value = 0) {
  const request = { channel, command, value, finish(success) {
    clearTimeout(timer);
    filterRead = null;
    updateFilterControls();
    complete(success && verifiedOutput() === output ? request : null);
  } };
  const timer = setTimeout(() => request.finish(false), 1500);
  filterRead = request;
  updateFilterControls();
  try {
    output.send([channel, command, value]);
  } catch {
    request.finish(false);
  }
}

function editLiveFilter(apply) {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || !project || filterRead || mixerRead || readingSongs || playing ||
      songPlaying || take || generation || Number($('fx-page').value) !== 1 ||
      !Number.isInteger(base) || base < 1 || base > 12) return;
  const index = track;
  const original = project;
  const config = original.tracks[index].fx[1];
  const cutoff = config & 255;
  const resonance = config >>> 24;
  const channel = 0xb0 | (base - 1 + index);
  $('status').textContent = 'Reading the FM-1 filter.';
  const stillCurrent = () => verifiedOutput() === output && project === original &&
    track === index && $('midi-base').valueAsNumber === base &&
    !playing && !songPlaying && !take && !generation;
  requestLiveSound(output, channel, 103, actual => {
    if (!actual || !stillCurrent()) {
      $('status').textContent = 'FM-1 filter read incomplete. Check firmware support, CC RX and the MIDI channel.';
      return;
    }
    if (!apply) {
      if (actual.cutoff > fxLimit(1, 0) || actual.resonance > fxLimit(1, 3)) {
        $('status').textContent = 'FM-1 reported out-of-range values.';
        return;
      }
      edit(next => {
        next.tracks[index].fx[1] = ((config & 0x00ffff00) | actual.cutoff | actual.resonance << 24) >>> 0;
      });
      $('status').textContent = 'Read FM-1 cutoff and resonance into Studio.';
      return;
    }
    try {
      output.send([channel, 74, cutoff]);
      output.send([channel, 71, resonance]);
    } catch {
      $('status').textContent = 'Filter send interrupted. Read the FM-1 before retrying.';
      return;
    }
    requestLiveSound(output, channel, 103, result => {
      $('status').textContent = result?.cutoff === cutoff && result.resonance === resonance
        ? 'FM-1 verified cutoff and resonance.'
        : 'Filter write unverified. Read the FM-1 before retrying.';
    });
  });
}
$('read-live-filter').onclick = () => editLiveFilter(false);
$('apply-live-filter').onclick = () => editLiveFilter(true);

function liveProgram(apply) {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || !project || filterRead || mixerRead || readingSongs || playing ||
      songPlaying || take || generation || !Number.isInteger(base) || base < 1 || base > 12) return;
  const index = track;
  const original = project;
  const patch = original.tracks[index].patch;
  const names = index === 4 ? drumKits : patches;
  if (apply && index === 4 && patch < legacyDrumKits) {
    $('status').textContent = 'Choose a current factory kit before applying it to the FM-1.';
    return;
  }
  const channel = 0xb0 | (base - 1 + index);
  requestLiveSound(output, channel, 104, result => {
    if (!result || project !== original || track !== index || $('midi-base').valueAsNumber !== base ||
        playing || songPlaying || take || generation) {
      $('status').textContent = 'FM-1 patch or kit read incomplete. Check firmware support and CC RX.';
      return;
    }
    if (!apply) {
      $('status').textContent = `FM-1 track ${index + 1}: ${names[result.program] || `Program ${result.program}`}.`;
      return;
    }
    try {
      const page = patch >>> 7;
      if (patch >= legacyFactoryPatches && index < 4 && !result.expandedBank) {
        $('status').textContent = 'This Signature preset requires matching FM-1 firmware.';
        return;
      }
      output.send([channel, (page < 2 ? 105 : 112) + page, patch & 127]);
    } catch {
      $('status').textContent = 'FM-1 patch or kit send interrupted.';
      return;
    }
    requestLiveSound(output, channel, 104, verified => {
      $('status').textContent = verified?.program === patch
        ? `FM-1 verified ${names[patch]} on track ${index + 1}.`
        : 'FM-1 did not verify the selected patch or kit. Stop hardware playback and check again.';
    });
  });
}
$('read-live-program').onclick = () => liveProgram(false);
$('apply-live-program').onclick = () => liveProgram(true);

function editLivePad(apply) {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || !project || track !== 4 || filterRead || mixerRead || readingSongs ||
      playing || songPlaying || take || generation || !Number.isInteger(base) || base < 1 || base > 12) return;
  const pad = Number($('drum-lane').value);
  const original = project;
  if (!Number.isInteger(pad) || pad < 0 || pad >= 16) return;
  const channel = 0xb0 | (base + 3);
  const mask = 0x10001 << pad;
  const expected = pad | (original.drumFilters >>> pad & 1) << 4 |
    (original.drumFilters >>> (pad + 16) & 1) << 5;
  requestLiveSound(output, channel, 107, result => {
    if (!result || project !== original || track !== 4 || Number($('drum-lane').value) !== pad ||
        $('midi-base').valueAsNumber !== base || playing || songPlaying || take || generation) {
      $('status').textContent = 'FM-1 pad read incomplete. Check firmware support and CC RX.';
      return;
    }
    if (!apply) {
      const flags = ((result.pad >>> 4 & 1) | (result.pad >>> 5 & 1) << 16) << pad;
      edit(next => { next.drumFilters = ((next.drumFilters & ~mask) | flags) >>> 0; });
      $('status').textContent = `Read FM-1 pad ${pad + 1} mute and solo.`;
      return;
    }
    try {
      output.send([channel, 108, expected]);
    } catch {
      $('status').textContent = 'FM-1 pad send interrupted.';
      return;
    }
    requestLiveSound(output, channel, 107, verified => {
      $('status').textContent = verified?.pad === expected
        ? `FM-1 verified pad ${pad + 1} mute and solo.`
        : 'FM-1 did not verify the pad. Stop hardware playback and check again.';
    }, pad);
  }, pad);
}
$('read-live-pad').onclick = () => editLivePad(false);
$('apply-live-pad').onclick = () => editLivePad(true);

function editLiveEnvelope(apply) {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || !project || track === 4 || filterRead || mixerRead || readingSongs ||
      playing || songPlaying || take || generation || !Number.isInteger(base) || base < 1 || base > 12) return;
  const index = track;
  const stage = Number($('live-envelope-stage').value);
  const control = $('live-envelope-value');
  const expected = control.valueAsNumber;
  if (!within(stage, 0, 3) || (apply && !within(expected, 0, 127))) return;
  const channel = 0xb0 | (base - 1 + index);
  requestLiveSound(output, channel, 109, result => {
    if (!result || track !== index || Number($('live-envelope-stage').value) !== stage ||
        $('midi-base').valueAsNumber !== base || playing || songPlaying || take || generation) {
      $('status').textContent = 'FM-1 envelope read incomplete. Check firmware support and CC RX.';
      return;
    }
    if (!apply) {
      control.value = result.envelope;
      $('status').textContent = 'Read FM-1 envelope stage.';
      return;
    }
    try {
      output.send([channel, 110 + stage, expected]);
    } catch {
      $('status').textContent = 'FM-1 envelope write interrupted.';
      return;
    }
    requestLiveSound(output, channel, 109, verified => {
      $('status').textContent = verified?.envelope === expected
        ? 'FM-1 verified envelope stage.'
        : 'FM-1 did not verify the envelope stage. Stop hardware playback and check again.';
    }, stage);
  }, stage);
}
$('read-live-envelope').onclick = () => editLiveEnvelope(false);
$('apply-live-envelope').onclick = () => editLiveEnvelope(true);

function requestMixer(output, base, complete) {
  const tracks = Array.from({length: 5}, () => ({}));
  const finish = success => {
    clearTimeout(timeout);
    mixerRead = null;
    updateMidiProbe();
    complete(success && verifiedOutput() === output ? tracks : null);
  };
  const timeout = setTimeout(() => finish(false), 1500);
  mixerRead = { base: base - 1, tracks, finish };
  updateMidiProbe();
  try {
    for (const index of tracks.keys()) output.send([0xb0 | (base - 1 + index), 102, 0]);
  } catch {
    finish(false);
  }
}

$('midi-read-mix').addEventListener('click', () => {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || !verifiedFm1.mixerRead || probingFm1 || mixerRead ||
      !project || !Number.isInteger(base) || base < 1 || base > 12) return;
  if (take || songPlaying || generation) {
    $('status').textContent = 'Stop the Studio take, song or generator before reading the FM-1 mixer.';
    return;
  }
  const original = project;
  requestMixer(output, base, tracks => {
    if (tracks && project === original && !take && !songPlaying && !generation) {
      edit(p => {
        tracks.forEach(({ level, pan }, index) => {
          const levelByte = Math.round(level * 255 / 127);
          const panByte = pan === 64 ? 128 : Math.round(pan * 255 / 127);
          p.tracks[index].mix = (p.tracks[index].mix & ~0xffff00) | levelByte << 16 | panByte << 8;
        });
      });
      $('status').textContent = 'Read five levels and pans into the Studio project.';
    } else {
      $('status').textContent = 'Mixer read incomplete or project changed. Check CC RX and the first MIDI channel.';
    }
  });
});
$('midi-mix').addEventListener('click', () => {
  const output = verifiedOutput();
  const base = $('midi-base').valueAsNumber;
  if (!output || probingFm1 || mixerRead || !project || !Number.isInteger(base) || base < 1 || base > 12)
    return;
  const expected = project.tracks.map(({ mix }) => ({
    level: Math.round((mix >>> 16 & 255) * 127 / 255),
    pan: Math.round((mix >>> 8 & 255) * 127 / 255)
  }));
  try {
    for (const [track, { level, pan }] of expected.entries()) {
      const status = 0xb0 | (base - 1 + track);
      output.send([status, 7, level]);
      output.send([status, 10, pan]);
    }
  } catch (error) {
    $('status').textContent = `MIDI send stopped. Some controls may have arrived. ${error.message}`;
    return;
  }
  if (!verifiedFm1.mixerRead) {
    $('status').textContent = 'Sent five track levels and pans. Check the FM-1 mixer for the applied values.';
    return;
  }
  $('status').textContent = 'Checking the applied FM-1 mixer values.';
  requestMixer(output, base, tracks => {
    if (!tracks) {
      $('status').textContent = 'Mixer write unverified. Check CC RX and the first MIDI channel.';
    } else if (tracks.some(({ level, pan }, index) => level !== expected[index].level || pan !== expected[index].pan)) {
      $('status').textContent = 'FM-1 mixer values differ from Studio. Read the mixer to inspect the applied values.';
    } else {
      $('status').textContent = 'FM-1 verified all five levels and pans.';
    }
  });
});
$('midi-test').addEventListener('click', () => {
  const output = midiAccess?.outputs.get($('midi-output').value);
  if (!output || output.state !== 'connected') return;
  try {
    output.send([0x90, 48, 80]);
    output.send([0x80, 48, 0], performance.now() + 180);
    $('status').textContent = `Sent a channel 1 test note to ${output.name || output.id}.`;
  } catch (error) {
    $('status').textContent = `MIDI output unavailable. ${error.message}`;
  }
});

function startTake(quick) {
  if (take) {
    send('record-stop');
    return;
  }
  if (!project || (playing && !quick) || generation || (songPlaying && (!quick || activeScene < 0))) return;
  const replace = quick ? 0 : Number($('take-mode').value);
  if (replace && eventLanes(selected()).some(events => events.some(Boolean)) &&
      !window.confirm('Replace events in the selected recording range? You can undo the take.')) return;
  take = { before: project, quick, scene: songPlaying ? activeScene : undefined, timer: setInterval(() => send('record-status'), 150) };
  $('take').textContent = 'End take';
  $('quick-take').textContent = 'End take';
  $('take-state').textContent = 'Arming';
  send('record-start', { track, quick, bars: $('take-bars').selectedIndex,
    countIn: Number($('take-start').value), quantization: Number($('take-quant').value), replace });
}
$('take').addEventListener('click', () => startTake(false));
$('quick-take').addEventListener('click', () => startTake(true));

$('gen-apply').addEventListener('click', () => {
  if (!project || track !== 4 || generation || take || (songPlaying && activeScene < 0)) return;
  if (eventLanes((songPlaying ? arrangement.scenes[activeScene].project : project).tracks[4]).some(events => events.some(Boolean)) &&
      !window.confirm('Replace the current drum pattern? You can undo this.')) return;
  const hit = $('gen-hit').valueAsNumber;
  const groove = $('gen-groove').valueAsNumber;
  const variation = $('gen-variation').valueAsNumber;
  if (![hit, groove, variation].every(value => within(value, 0, 100))) return;
  generation = { id: ++generationId, project };
  send('gen-drums', { id: generation.id, style: Number($('gen-style').value), hit, groove, variation, bars: Number($('gen-bars').value) });
  $('status').textContent = playing ? 'Drums queued for the next bar' : 'Generating drums';
  draw();
});

numberInput('bpm', 40, 240, (p, v) => { p.bpm = v; });
numberInput('swing', 0, 70, (p, v) => { p.swing = v; });
$('metro').addEventListener('change', () => {
  if (project) edit(p => { p.metronome = Number($('metro').value); });
});
$('fx-page').addEventListener('change', draw);
$('prev-steps').addEventListener('click', () => { step = Math.max(0, pageStart() - 64); draw(); });
$('next-steps').addEventListener('click', () => { step = pageStart() + 64; draw(); });
$('length').addEventListener('change', () => {
  if (!project || take) return;
  const value = Number($('length').value);
  if (![16, 32, 48, 64].includes(value)) return;
  step = Math.min(step, value - 1);
  edit(p => { p.tracks[track].mix = withPatternLength(p.tracks[track].mix, value); });
});
for (const [id, shift, min, max] of [['pan', 8, 0, 255], ['level', 16, 0, 100]]) {
  numberInput(id, min, max, (p, v) => {
    const byte = id === 'level' ? Math.round(v * 255 / 100) : v;
    p.tracks[track].mix = (p.tracks[track].mix & ~(255 << shift) | byte << shift) >>> 0;
  });
}
for (const [id, key, max] of [['velocity', 'velocity', 127], ['gate', 'gate', 255], ['prob', 'probability', 100], ['timing', 'timing', 15]]) {
  numberInput(id, id === 'prob' || id === 'timing' ? 0 : 1, max, (p, v) => {
    const note = noteAt(p.tracks[track], lane, step);
    note[key] = v;
    setNote(p.tracks[track], lane, step, note);
  });
}
$('step-mode').addEventListener('change', () => edit(p => {
  const note = noteAt(p.tracks[track], lane, step);
  note.mode = Number($('step-mode').value);
  setNote(p.tracks[track], lane, step, note);
}));
$('fill').addEventListener('click', () => {
  if (!worklet) return;
  const enabled = $('fill').getAttribute('aria-pressed') !== 'true';
  $('fill').setAttribute('aria-pressed', String(enabled));
  send('fill', { enabled });
});
numberInput('hold-ms', 0, 190214, (p, value) => {
  const note = noteAt(p.tracks[track], lane, step);
  note.duration = durationUnits(value);
  setNote(p.tracks[track], lane, step, note);
});
function filterPatches() {
  const select = $('patch');
  const query = $('patch-search').value.trim().toLowerCase();
  let count = 0;
  for (const option of select.options) {
    const match = query.startsWith('#') ? String(Number(option.value) + 1) === query.slice(1) :
      option.text.toLowerCase().includes(query);
    option.hidden = !option.selected && !match;
    if (match) count++;
  }
  $('patch-count').textContent = `${count} / ${select.options.length} ${track === 4 ? 'kits' : 'patches'}`;
}
$('patch-search').addEventListener('input', filterPatches);
$('patch').addEventListener('change', () => {
  edit(p => {
    p.tracks[track].patch = Number($('patch').value);
    if (track !== 4) {
      delete p.tracks[track].timbre;
      delete p.tracks[track].fmEnvelopes;
      p.tracks[track].mix |= modernSynth;
      if (engines[p.tracks[track].patch] === 0 || engines[p.tracks[track].patch] === 2)
        p.tracks[track].mix |= advancedSynth;
      else p.tracks[track].mix &= ~advancedSynth;
    }
  });
  send('audition', { track, pitch: track === 4 ? 36 : 60 });
});
$('mute').addEventListener('change', () => edit(p => {
  p.tracks[track].mix = (p.tracks[track].mix & ~(1 << 24)) | (Number($('mute').checked) << 24);
}));
$('drum-lane').addEventListener('change', () => {
  lane = Number($('drum-lane').value) + 1;
  draw();
});
for (const [id, shift] of [['drum-mute', 0], ['drum-solo', 16]]) {
  $(id).addEventListener('change', () => edit(p => {
    const bit = 1 << (Number($('drum-lane').value) + shift);
    p.drumFilters = ($(id).checked ? p.drumFilters | bit : p.drumFilters & ~bit) >>> 0;
  }));
}
$('clear').addEventListener('click', () => edit(p => { setNote(p.tracks[track], lane, step, null); }));
$('undo').addEventListener('click', () => {
  if (take || songPlaying || generation || !stateBefore.length) return;
  stateAfter.push(project); project = stateBefore.pop(); step = 0; sync();
});
$('redo').addEventListener('click', () => {
  if (take || songPlaying || generation || !stateAfter.length) return;
  stateBefore.push(project); project = stateAfter.pop(); step = 0; sync();
});
$('play').addEventListener('click', () => {
  if (take || songPlaying) return;
  playing = !playing;
  send('transport', { playing });
  $('play').textContent = playing ? 'Stop' : 'Play';
  updateFilterControls();
  $('gen-apply').disabled = songPlaying && activeScene < 0 || !!generation || !!take;
  $('take').disabled = (playing && !take) || !!generation;
  $('quick-take').disabled = !!generation;
});
$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'slap-5-project.json' });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('import').addEventListener('change', async () => {
  if (take) return;
  const file = $('import').files[0];
  if (!file) return;
  try {
    if (file.size > 200000) throw new Error('Project file is too large.');
    const imported = JSON.parse(await file.text());
    if (imported?.tracks?.[4]?.patch === 81) {
      if (!window.confirm('This project uses DUB ROOM. Load a copy using DUBSTEP? The original file will stay unchanged.')) return;
      imported.tracks[4].patch = legacyDrumKits + 17;
    }
    const next = validateProject(imported);
    step = 0; lane = 0;
    edit(p => Object.assign(p, next));
    $('status').textContent = 'Project imported.';
  } catch (error) {
    $('status').textContent = error.message;
  } finally { $('import').value = ''; }
});
$('start').addEventListener('click', async () => {
  $('studio-workspace').hidden = false;
  document.querySelector('.studio-workspaces').hidden = false;
  $('start').disabled = true;
  try {
    context = new AudioContext({ sampleRate: 44100 });
    await context.resume();
    await context.audioWorklet.addModule('./emulator/app_worklet.js');
    await context.audioWorklet.addModule('./emulator/worklet.js');
    const response = await fetch('./emulator/app.wasm');
    if (!response.ok) throw new Error(`Could not load the emulator (${response.status}).`);
    worklet = new AudioWorkletNode(context, 'fm1', { outputChannelCount: [2] });
    worklet.port.onmessage = ({ data }) => {
      if (data.type === 'ready') send('read');
      if (data.type === 'mixer-meters') {
        data.levels.forEach((value, track) => {
          const meter = $(`meter-${track}`);
          if (meter) meter.value = value;
        });
        return;
      }
      if (data.type === 'song-step' || data.type === 'song-beat') {
        if (songPlaying && !nativeSong) {
          if (data.step % 4 === 0) showArrangementBeat(data.scene, data.step % 16 === 0);
          if (Number.isInteger(data.step)) updateSongProgress(data.scene, data.repeat, data.step);
        }
        return;
      }
      if (data.type === 'song-position') {
        showArrangementBeat(data.scene, true, false);
        $('song-position').textContent = `${arrangement.scenes[data.scene].name} · Bar ${data.bar + 1} · Repeat ${data.repeat + 1}`;
        draw();
        return;
      }
      if (data.type === 'song-stopped') {
        pulseAnimation?.cancel();
        songPlaying = false;
        activeScene = -1;
        $('song-position').textContent = 'Song stopped';
        sync();
        return;
      }
      if (data.type === 'scene-take' && take) {
        clearInterval(take.timer);
        take = undefined;
        const scene = arrangement.scenes[data.scene];
        rememberSceneClip(data.scene, data.track, scene.project.tracks[data.track]);
        scene.project.tracks[data.track] = data.part;
        if (data.scene === sceneIndex) project = structuredClone(scene.project);

        $('take').textContent = 'Record track';
        $('quick-take').textContent = 'Quick REC';
        $('take-state').textContent = `Take captured · ${scene.name}`;
        draw();
        return;
      }
      if (data.type === 'studio-take' && take) {
        if (!data.state && take.scene !== undefined) {
          clearInterval(take.timer);
          take = undefined;
          $('take').textContent = 'Record track';
          $('quick-take').textContent = 'Quick REC';
          $('take-state').textContent = 'Recording unavailable';
          return;
        }
        if (!data.state && !take.finishing) {
          take.finishing = true;
          clearInterval(take.timer);
          playing = take.quick && !!data.playing;
          if (!take.quick) send('transport', { playing: false });
          $('play').textContent = playing ? 'Stop' : 'Play';
          send('read-take');
        }
        $('take-state').textContent = data.state === 5 ? 'Recording' :
          data.state === 6 ? 'Play a note' : data.state ? `Count-in ${data.state}` : 'Saving take';
        return;
      }
      if (data.type === 'studio-take-project' && take) {
        stateBefore.push(take.before);
        if (stateBefore.length > 100) stateBefore.shift();
        stateAfter = [];
        take = undefined;
        project = validateProject(project.mixer ? { ...data.project, mixer: project.mixer } : data.project);
        $('take').textContent = 'Record track';
        $('quick-take').textContent = 'Quick REC';
        $('take-state').textContent = 'Take captured';
        sync();
        return;
      }
      if (data.type === 'studio-generated') {
        if (!generation || data.id !== generation.id) return;
        if (data.scene !== undefined && data.drums) {
          const scene = arrangement.scenes[data.scene];
          const { length, ...drums } = data.drums;
          const part = scene.project.tracks[4];
          rememberSceneClip(data.scene, 4, part);
          part.mix = withPatternLength(part.mix, length);
          Object.assign(part, drums);
          part.modes = part.modes.map(lane => lane.map((mode, step) => step < length ? 0 : mode));
          if (data.scene === sceneIndex) project = structuredClone(scene.project);
          generation = undefined;

          $('status').textContent = `Drum pattern applied · ${scene.name}`;
          draw();
          return;
        }
        const valid = generation.project === project && data.drums;
        generation = undefined;
        if (valid) edit(next => {
          const { length, ...drums } = data.drums;
          const previous = next.tracks[4];
          previous.mix = withPatternLength(previous.mix, length);
          Object.assign(previous, drums);
          previous.modes = previous.modes.map(lane => lane.map((mode, step) => step < length ? 0 : mode));
        });
        else sync();
        $('status').textContent = valid ? 'Drum pattern applied' : 'Drum generation canceled';
        return;
      }
      if (data.type === 'studio-native-export') {
        if (nativeImport?.id !== data.id) return;
        const request = nativeImport;
        nativeImport = undefined;
        clearTimeout(request.timer);
        if (data.bytes) request.resolve(data.bytes);
        else request.reject(new Error('Scene cannot fit a native slot or contains unsupported values.'));
        return;
      }
      if (data.type === 'studio-native-song') {
        if (nativeImport?.id !== data.id) return;
        const request = nativeImport;
        nativeImport = undefined;
        clearTimeout(request.timer);
        try {
          if (!data.result) throw new Error('The firmware decoder rejected the saved song.');
          const next = validateProject({ ...data.project, nativeOrigin: request.origin });
          if (request.decodeOnly) { request.resolve(next); return; }
          if (request.append || !arrangement.scenes.length) {
            if (arrangement.scenes.length >= 16) throw new Error('Song Mode supports up to 16 scenes.');
            arrangement.scenes.splice(++sceneIndex, 0, sceneFromNative(next, request.origin));
            stateBefore = request.append ? [] : [project];
          } else {
            stateBefore.push(project);
            if (stateBefore.length > 100) stateBefore.shift();
          }
          stateAfter = [];
          project = next;
          step = lane = 0;
          sync();
          request.resolve(data.result === 2
            ? 'Loaded editable copy using DUBSTEP. The native archive still contains DUB ROOM.'
            : request.append ? 'Added an editable FM-1 loop as a new scene.' : 'Loaded an editable copy into the current scene.');
        } catch (error) {
          send('project', { project });
          request.reject(error);
        }
        return;
      }
      if (data.type !== 'studio-project') return;
      project = validateProject(data.project);
      try {
        const saved = localStorage.getItem(projectKey);
        if (saved) project = validateProject(JSON.parse(saved));
      } catch {
        $('status').textContent = 'The saved project could not be restored.';
      }
      patches = data.names;
      engines = data.engines;
      drumKits = data.kitNames;
      const initial = { format: 'slap-5-song', version: 1, name: 'Untitled song',
        scenes: [] };
      arrangement = initial;
      sceneIndex = arrangement.scenes.length ? 0 : -1;
      if (sceneIndex >= 0) project = structuredClone(arrangement.scenes[sceneIndex].project);
      send('project', { project });
      for (const id of ['play', 'export', 'import', 'take', 'quick-take', 'use-midi']) $(id).disabled = false;
      $('use-midi').disabled = false;
      $('start').textContent = 'Audio enabled';
      drawTakeKeys();
      draw();
      $('view').scrollTop = 10 * height;
    };
    worklet.onprocessorerror = () => {
      $('status').textContent = 'The audio processor stopped. Reload to reopen the emulator.';
      $('play').disabled = true;
    };
    worklet.connect(context.destination);
    worklet.port.postMessage({ type: 'load', wasm: await response.arrayBuffer() });
  } catch (error) {
    $('status').textContent = error.message;
    $('start').disabled = false;
    if (context) await context.close();
  }
});
