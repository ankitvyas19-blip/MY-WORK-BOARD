#!/usr/bin/env node
/**
 * Local Indian SIM Gateway Bridge for MY-WORK-BOARD (:8083)
 * Hardware: SIM7600G-H / SIM7600E-H 4G VoLTE USB Dongle (supports Jio / Airtel / Vi VoLTE)
 *
 * Usage on your local Windows/Linux PC or Raspberry Pi where the USB SIM dongle is plugged in:
 *   BOARD_URL="http://65.20.71.124:8083" SERIAL_AT_PORT="/dev/ttyUSB2" node deploy/sim7600-local-bridge.mjs
 *
 * Or test bridge connectivity without hardware plugged in yet:
 *   BOARD_URL="http://localhost:3000" DRY_RUN=1 node deploy/sim7600-local-bridge.mjs
 */

import fs from 'fs';

const BOARD_URL = (process.env.BOARD_URL || 'http://localhost:3000').replace(/\/$/, '');
const SERIAL_AT_PORT = process.env.SERIAL_AT_PORT || '/dev/ttyUSB2';
const SIM_SECRET = process.env.SIM_GATEWAY_SECRET || '';
const DRY_RUN = process.env.DRY_RUN === '1' || !fs.existsSync(SERIAL_AT_PORT);

console.log('==========================================================');
console.log(' MY-WORK-BOARD Local SIM7600G-H VoLTE Gateway Bridge');
console.log(` Target Server : ${BOARD_URL} (Vultr :8081/:8082 untouched)`);
console.log(` Modem Mode    : ${DRY_RUN ? 'DRY-RUN SIMULATOR (No ttyUSB yet)' : SERIAL_AT_PORT}`);
console.log('==========================================================');

function sendAtCommand(cmd) {
  if (DRY_RUN) {
    console.log(`[AT DRY-RUN] >> ${cmd}`);
    return;
  }
  const fd = fs.openSync(SERIAL_AT_PORT, 'w');
  fs.writeSync(fd, `${cmd}\r\n`);
  fs.closeSync(fd);
}

async function connectStream() {
  const modelLabel = DRY_RUN ? 'SIM7600G-H (Dry-Run Ready)' : `SIM7600G-H (${SERIAL_AT_PORT})`;
  const streamUrl = `${BOARD_URL}/api/voice-desk/sim-stream?model=${encodeURIComponent(
    modelLabel
  )}&rssi=${encodeURIComponent('4G VoLTE')}&secret=${encodeURIComponent(SIM_SECRET)}`;

  console.log(`[Bridge] Connecting to ${streamUrl} ...`);
  const resp = await fetch(streamUrl, {
    headers: { Accept: 'text/event-stream' },
  });

  if (!resp.ok || !resp.body) {
    throw new Error(`HTTP ${resp.status} connecting to SIM stream`);
  }

  let clientId = '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const heartbeatTimer = setInterval(() => {
    if (!clientId) return;
    fetch(`${BOARD_URL}/api/voice-desk/sim-heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, signalRssi: '4G VoLTE (-67 dBm)' }),
    }).catch(() => {});
  }, 15000);

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';

      for (const block of chunks) {
        const lines = block.split('\n');
        const eventLine = lines.find((l) => l.startsWith('event:'));
        const dataLine = lines.find((l) => l.startsWith('data:'));
        if (!eventLine || !dataLine) continue;

        const eventName = eventLine.slice(6).trim();
        const payload = JSON.parse(dataLine.slice(5).trim());

        if (eventName === 'connected') {
          clientId = payload.clientId;
          console.log(`[Bridge] Connected! Gateway ID: ${clientId}`);
        } else if (eventName === 'dial') {
          console.log(`\n[Outbound Call] Dialing ${payload.phone} (${payload.recipientName})`);
          console.log(`[Task] ${payload.taskTitle}`);
          console.log(`[Opening Hinglish] ${payload.openingHinglish}`);
          // Dial voice call over VoLTE and enable USB PCM audio routing
          sendAtCommand('AT+CVHU=0');
          sendAtCommand(`ATD${payload.phone};`);
          sendAtCommand('AT+CPCMREG=1');
        }
      }
    }
  } finally {
    clearInterval(heartbeatTimer);
  }
}

async function mainLoop() {
  while (true) {
    try {
      await connectStream();
    } catch (err) {
      console.error(`[Bridge] Disconnected (${err.message}). Retrying in 5s...`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

mainLoop();
