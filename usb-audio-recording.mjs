/* SPDX-License-Identifier: MPL-2.0 */
const $ = id => document.getElementById(id);
const media = navigator.mediaDevices;
const panel = $('usb-recording');
if (panel && media?.getUserMedia && typeof MediaRecorder === 'function') {
  const inputs = $('usb-audio-inputs');
  const source = $('usb-audio-input');
  const record = $('usb-audio-record');
  const download = $('usb-audio-download');
  const status = $('usb-audio-status');
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  let recorder = null, stream = null, downloadUrl = '';
  panel.hidden = false;

  const release = () => {
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
  };
  const ready = () => {
    inputs.disabled = false;
    source.disabled = source.options.length <= 1;
    record.disabled = !source.value;
    record.textContent = 'Record';
  };
  const clearDownload = () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = '';
    download.removeAttribute('href');
    download.hidden = true;
  };

  inputs.addEventListener('click', async () => {
    inputs.disabled = source.disabled = record.disabled = true;
    try {
      let devices = await media.enumerateDevices();
      if (!devices.some(device => device.kind === 'audioinput' && device.label)) {
        status.textContent = 'Allow audio input access to list USB devices.';
        // This stream only unlocks labels. Recording opens the explicitly chosen device.
        const permission = await media.getUserMedia({ audio });
        try { devices = await media.enumerateDevices(); }
        finally { permission.getTracks().forEach(track => track.stop()); }
      }
      source.replaceChildren(new Option('Select the FM-1 audio input', ''));
      for (const device of devices) {
        if (device.kind !== 'audioinput' || !device.deviceId || !device.label ||
            ['default', 'communications'].includes(device.deviceId)) continue;
        source.add(new Option(device.label, device.deviceId));
      }
      status.textContent = source.options.length > 1 ? 'Select the FM-1 USB audio input.' :
        'No selectable USB audio input was found.';
    } catch (error) {
      status.textContent = 'Could not list audio inputs. ' + error.message;
    } finally {
      ready();
    }
  });

  source.addEventListener('change', ready);
  record.addEventListener('click', async () => {
    if (recorder?.state === 'recording') {
      record.disabled = true;
      recorder.stop();
      return;
    }
    if (!source.value) return;
    inputs.disabled = source.disabled = record.disabled = true;
    try {
      stream = await media.getUserMedia({ audio: { ...audio, deviceId: { exact: source.value } } });
      const chunks = [];
      recorder = new MediaRecorder(stream);
      let failed = false;
      recorder.addEventListener('dataavailable', event => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener('error', () => {
        failed = true;
        status.textContent = 'Recording stopped because the audio input failed.';
      });
      recorder.addEventListener('stop', () => {
        const mime = recorder.mimeType || chunks[0]?.type || 'application/octet-stream';
        if (chunks.length && !failed) {
          const codec = mime.split(';')[0];
          const extension = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' }[codec] || 'bin';
          downloadUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
          download.href = downloadUrl;
          download.download = 'SLAP-5-USB-' + Date.now() + '.' + extension;
          download.hidden = false;
          status.textContent = 'USB audio recording ready.';
        } else if (!failed) {
          status.textContent = 'No audio was captured.';
        }
        recorder = null;
        release();
        ready();
      }, { once: true });
      recorder.start(1000);
      clearDownload();
      record.textContent = 'Stop recording';
      record.disabled = false;
      status.textContent = 'Recording the selected USB audio input.';
    } catch (error) {
      recorder = null;
      release();
      ready();
      status.textContent = 'Could not start USB audio recording. ' + error.message;
    }
  });
  window.addEventListener('pagehide', release);
  window.addEventListener('pagehide', clearDownload);
}
