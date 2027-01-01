const express = require('express');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'zmien-to-haslo';
const ESP_TOKEN = process.env.ESP_TOKEN || 'tajny-token-esp';

let ledState = { r: 0, g: 120, b: 255, brightness: 120, on: true };
let listenActive = false;
const espClients = new Set();
const adminClients = new Set();

function broadcastToAdmins(payload) {
  const msg = JSON.stringify(payload);
  for (const a of adminClients) {
    if (a.readyState === WebSocket.OPEN) a.send(msg);
  }
}

function broadcastToEsp(payload) {
  const msg = JSON.stringify(payload);
  for (const e of espClients) {
    if (e.readyState === WebSocket.OPEN) e.send(msg);
  }
}

function checkBasicAuth(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const [user, pass] = Buffer.from(header.slice(6), 'base64').toString().split(':');
  return user === ADMIN_USER && pass === ADMIN_PASS;
}

app.get('/admin', (req, res) => {
  if (!checkBasicAuth(req)) {
    res.set('WWW-Authenticate', 'Basic realm="ESP32 Admin"');
    return res.status(401).send('Wymagane logowanie');
  }
  res.type('html').send(`<!doctype html><html><body>
    <h3>Panel Admina ESP32</h3>
    <div id="status">WS: łączę...</div><br>
    <label>Kolor: <input type="color" id="col" value="#0078ff"></label><br><br>
    <label>Jasność: <input type="range" id="br" min="0" max="255" value="${ledState.brightness}"></label><br><br>
    <button id="listenBtn">Nasłuchuj</button>
    <script>
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(proto + '://' + location.host + '/admin');
      ws.binaryType = 'arraybuffer';
      const statusEl = document.getElementById('status');
      const colEl = document.getElementById('col');
      const brEl = document.getElementById('br');
      let ctx = null, nextTime = 0, listening = false, lastSend = 0;

      function toHex(n) {
        return Math.max(0, Math.min(255, Number(n) || 0)).toString(16).padStart(2, '0');
      }

      ws.onopen = () => { statusEl.textContent = 'WS: połączono'; };
      ws.onclose = () => { statusEl.textContent = 'WS: rozłączono'; };
      ws.onerror = () => { statusEl.textContent = 'WS: błąd'; };

      function sendLed(force = false) {
        if (ws.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        if (!force && now - lastSend < 80) return;
        lastSend = now;
        const v = colEl.value;
        const brightness = Number(brEl.value);
        ws.send(JSON.stringify({
          type: 'led',
          r: parseInt(v.slice(1, 3), 16),
          g: parseInt(v.slice(3, 5), 16),
          b: parseInt(v.slice(5, 7), 16),
          brightness
        }));
      }

      colEl.oninput = () => sendLed(true);
      brEl.oninput = () => sendLed(false);
      brEl.onchange = () => sendLed(true);

      document.getElementById('listenBtn').onclick = () => {
        listening = !listening;
        if (listening && !ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'listen', active: listening }));
        }
        document.getElementById('listenBtn').textContent = listening ? 'Stop' : 'Nasłuchuj';
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'state') {
              colEl.value = '#' + toHex(msg.r) + toHex(msg.g) + toHex(msg.b);
              brEl.value = msg.brightness;
            }
          } catch (_) {}
          return;
        }
        if (!listening || !ctx || !(ev.data instanceof ArrayBuffer)) return;
        const i16 = new Int16Array(ev.data);
        const buf = ctx.createBuffer(1, i16.length, 16000);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 32768;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const now = ctx.currentTime;
        if (nextTime < now) nextTime = now + 0.05;
        src.start(nextTime);
        nextTime += buf.duration;
      };
    </script>
  </body></html>`);
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/esp' && url.searchParams.get('token') === ESP_TOKEN) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      espClients.add(ws);
      console.log('ESP connected, total:', espClients.size);
      ws.send(JSON.stringify({ type: 'led', ...ledState, listen: listenActive }));
      ws.on('message', (data, isBinary) => {
        if (!isBinary || !listenActive) return;
        for (const a of adminClients) if (a.readyState === WebSocket.OPEN) a.send(data, { binary: true });
      });
      ws.on('close', () => {
        espClients.delete(ws);
        console.log('ESP disconnected, total:', espClients.size);
      });
    });
  } else if (url.pathname === '/admin' && checkBasicAuth(req)) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      adminClients.add(ws);
      console.log('Admin connected, total:', adminClients.size);
      ws.send(JSON.stringify({ type: 'state', ...ledState, listen: listenActive }));
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch (err) {
          console.log('Bad admin JSON:', err.message);
          return;
        }
        if (msg.type === 'led') {
          ledState = {
            ...ledState,
            r: Number(msg.r),
            g: Number(msg.g),
            b: Number(msg.b),
            brightness: typeof msg.brightness === 'number' ? msg.brightness : ledState.brightness
          };
          console.log('LED update:', ledState, 'ESP:', espClients.size, 'Admins:', adminClients.size);
          broadcastToEsp({ type: 'led', ...ledState, listen: listenActive });
          broadcastToAdmins({ type: 'state', ...ledState, listen: listenActive });
        } else if (msg.type === 'listen') {
          listenActive = Boolean(msg.active);
          console.log('Listen update:', listenActive);
          broadcastToEsp({ type: 'listen', active: listenActive });
        }
      });
      ws.on('close', () => {
        adminClients.delete(ws);
        console.log('Admin disconnected, total:', adminClients.size);
        if (adminClients.size === 0) {
          listenActive = false;
          broadcastToEsp({ type: 'listen', active: false });
        }
      });
    });
  } else {
    socket.destroy();
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Listening on', PORT));
