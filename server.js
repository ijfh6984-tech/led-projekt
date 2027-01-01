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
    <label>Kolor: <input type="color" id="col" value="#0078ff"></label><br><br>
    <label>Jasność: <input type="range" id="br" min="0" max="255" value="${ledState.brightness}"></label><br><br>
    <button id="listenBtn">Nasłuchuj</button>
    <script>
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(proto + '://' + location.host + '/admin');
      ws.binaryType = 'arraybuffer';
      let ctx = null, nextTime = 0, listening = false;
      function sendLed() {
        if (ws.readyState !== WebSocket.OPEN) return;
        const v = document.getElementById('col').value;
        const brightness = Number(document.getElementById('br').value);
        ws.send(JSON.stringify({
          type: 'led',
          r: parseInt(v.slice(1,3),16),
          g: parseInt(v.slice(3,5),16),
          b: parseInt(v.slice(5,7),16),
          brightness
        }));
      }
      document.getElementById('col').oninput = sendLed;
      document.getElementById('br').oninput = sendLed;
      document.getElementById('listenBtn').onclick = () => {
        listening = !listening;
        if (listening && !ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        ws.send(JSON.stringify({ type: 'listen', active: listening }));
        document.getElementById('listenBtn').textContent = listening ? 'Stop' : 'Nasłuchuj';
      };
      ws.onmessage = (ev) => {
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
      ws.send(JSON.stringify({ type: 'led', ...ledState, listen: listenActive }));
      ws.on('message', (data, isBinary) => {
        if (!isBinary || !listenActive) return;
        for (const a of adminClients) if (a.readyState === WebSocket.OPEN) a.send(data, { binary: true });
      });
      ws.on('close', () => espClients.delete(ws));
    });
  } else if (url.pathname === '/admin' && checkBasicAuth(req)) {
    wss.handleUpgrade(req, socket, head, (ws) => {
      adminClients.add(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'led') {
          ledState = {
            ...ledState,
            r: msg.r,
            g: msg.g,
            b: msg.b,
            brightness: typeof msg.brightness === 'number' ? msg.brightness : ledState.brightness
          };
          for (const e of espClients) if (e.readyState === WebSocket.OPEN) e.send(JSON.stringify({ type: 'led', ...ledState, listen: listenActive }));
        } else if (msg.type === 'listen') {
          listenActive = Boolean(msg.active);
          for (const e of espClients) if (e.readyState === WebSocket.OPEN) e.send(JSON.stringify({ type: 'listen', active: listenActive }));
        }
      });
      ws.on('close', () => {
        adminClients.delete(ws);
        if (adminClients.size === 0) {
          listenActive = false;
          for (const e of espClients) if (e.readyState === WebSocket.OPEN) e.send(JSON.stringify({ type: 'listen', active: false }));
        }
      });
    });
  } else {
    socket.destroy();
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Listening on', PORT));
