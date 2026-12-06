/* SPDX-License-Identifier: MPL-2.0 */
const realtime = new Set([0xf8, 0xfa, 0xfb, 0xfc]);

export async function createClockBridge(input, output, onStop = () => {}) {
  const identity = port => (port.name || '').trim().toLowerCase()
    .replace(/\s+(?:midi\s+)?(?:input|output|in|out)$/, '');
  if (!input || !output || input.state !== 'connected' || output.state !== 'connected' ||
      input.id === output.id || !identity(input) || identity(input) === identity(output))
    throw new Error('Choose different clock source and destination devices.');
  await Promise.all([input.open(), output.open()]);
  if (input.state !== 'connected' || output.state !== 'connected')
    throw new Error('A clock device disconnected while opening.');
  let enabled = true;
  let running = false;
  const stop = () => {
    if (!enabled) return;
    enabled = false;
    input.removeEventListener('midimessage', forward);
    if (running && output.state === 'connected') {
      try { output.send([0xfc]); } catch {}
    }
    onStop();
  };
  const forward = ({ data }) => {
    if (input.state !== 'connected' || output.state !== 'connected') { stop(); return; }
    if (!enabled || data.length !== 1 || !realtime.has(data[0])) return;
    try {
      output.send(data);
      if (data[0] !== 0xf8) running = data[0] !== 0xfc;
    } catch {
      stop();
    }
  };
  input.addEventListener('midimessage', forward);
  return { stop, input, output };
}
