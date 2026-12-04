'use strict';

const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const WOL_PIN = process.env.WOL_PIN ? String(process.env.WOL_PIN).trim() : '';

const DATA_FILE = path.join(__dirname, 'devices.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function normalizeMac(input) {
  if (typeof input !== 'string') return null;
  const hex = input.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return null;
  return hex.match(/.{2}/g).join(':');
}

function isValidIPv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function ipToInt(ip) {
  return ip.split('.').reduce((acc, oct) => ((acc << 8) | Number(oct)) >>> 0, 0);
}

function intToIp(num) {
  return [
    (num >>> 24) & 255,
    (num >>> 16) & 255,
    (num >>> 8) & 255,
    num & 255,
  ].join('.');
}

function getNetworkInfo() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  const broadcasts = new Set(['255.255.255.255']);

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        let broadcast = '255.255.255.255';
        if (entry.netmask && isValidIPv4(entry.address) && isValidIPv4(entry.netmask)) {
          const ipInt = ipToInt(entry.address);
          const maskInt = ipToInt(entry.netmask);
          broadcast = intToIp((ipInt | (~maskInt >>> 0)) >>> 0);
          broadcasts.add(broadcast);
        }
        addresses.push({
          interface: name,
          ip: entry.address,
          netmask: entry.netmask,
          broadcast,
          mac: entry.mac ? entry.mac.toUpperCase() : '',
        });
      }
    }
  }

  return {
    hostname: os.hostname(),
    port: PORT,
    pinRequired: Boolean(WOL_PIN),
    addresses,
    broadcasts: Array.from(broadcasts),
  };
}

function loadDevices() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, '[]\n', 'utf8');
      return [];
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDevices(devices) {
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(devices, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
}

function createMagicPacket(mac) {
  const normalized = normalizeMac(mac);
  if (!normalized) {
    throw new Error('Érvénytelen MAC-cím formátum.');
  }
  const macBytes = Buffer.from(normalized.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function sendUdpPacket(packet, targetIp, port) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(err);
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        socket.send(packet, 0, packet.length, port, targetIp, (err) => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      } catch (err) {
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(err);
      }
    });
  });
}

async function sendWakeOnLan({ mac, broadcastIp = 'auto', port = 9 }) {
  const normalizedMac = normalizeMac(mac);
  if (!normalizedMac) {
    throw new Error('Érvénytelen MAC-cím. Példa: AA:BB:CC:DD:EE:FF');
  }

  const udpPort = Number(port) || 9;
  if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) {
    throw new Error('Érvénytelen UDP port (1–65535 között kell lennie).');
  }

  const packet = createMagicPacket(normalizedMac);
  const netInfo = getNetworkInfo();
  const targets = [];

  if (!broadcastIp || broadcastIp === 'auto') {
    for (const b of netInfo.broadcasts) {
      targets.push(b);
    }
  } else if (isValidIPv4(broadcastIp)) {
    targets.push(broadcastIp.trim());
  } else {
    throw new Error('Érvénytelen broadcast IP-cím.');
  }

  const sentTo = [];
  const errors = [];

  // Send 2 bursts per target for UDP reliability over Wi-Fi
  for (const target of targets) {
    try {
      await sendUdpPacket(packet, target, udpPort);
      await sendUdpPacket(packet, target, udpPort);
      sentTo.push(target);
    } catch (err) {
      errors.push(`${target}: ${err.message}`);
    }
  }

  if (sentTo.length === 0) {
    throw new Error(`Nem sikerült elküldeni a Magic Packetet: ${errors.join('; ')}`);
  }

  return {
    mac: normalizedMac,
    port: udpPort,
    targets: sentTo,
    packetBytes: packet.length,
    warnings: errors,
  };
}

function pingHost(ip) {
  return new Promise((resolve) => {
    if (!isValidIPv4(ip)) {
      resolve(null);
      return;
    }
    const isWin = process.platform === 'win32';
    const args = isWin ? ['-n', '1', '-w', '800', ip] : ['-c', '1', '-W', '1', ip];
    execFile('ping', args, { timeout: 2000 }, (err) => {
      resolve(!err);
    });
  });
}

function discoverArpDevices() {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }

      const found = new Map();
      const lines = stdout.split(/\r?\n/);
      const regex = /(\d{1,3}(?:\.\d{1,3}){3})\s+(?:at\s+)?([0-9a-fA-F]{2}(?:[:-][0-9a-fA-F]{2}){5})/;

      for (const line of lines) {
        const match = line.match(regex);
        if (!match) continue;
        const ip = match[1];
        const mac = normalizeMac(match[2]);
        if (!isValidIPv4(ip) || !mac) continue;
        // Skip broadcast / multicast MACs
        if (mac === 'FF:FF:FF:FF:FF:FF') continue;
        if (mac.startsWith('01:00:5E') || mac.startsWith('33:33:')) continue;
        if (ip.endsWith('.255') || ip.startsWith('224.') || ip.startsWith('239.')) continue;

        if (!found.has(mac)) {
          found.set(mac, { ip, mac });
        }
      }

      resolve(Array.from(found.values()));
    });
  });
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('A kérés túl nagy.'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Érvénytelen JSON formátum.'));
      }
    });
    req.on('error', reject);
  });
}

function isAuthorized(req) {
  if (!WOL_PIN) return true;
  const supplied = req.headers['x-wol-pin'];
  if (typeof supplied !== 'string') return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(WOL_PIN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Hozzáférés megtagadva.' });
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: 'Nem található.' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;
  const method = req.method || 'GET';

  try {
    // Public info endpoint (returns pinRequired flag, local IPs)
    if (method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, getNetworkInfo());
    }

    if (method === 'POST' && pathname === '/api/auth/verify') {
      const body = await readJsonBody(req);
      const pin = typeof body.pin === 'string' ? body.pin : '';
      if (!WOL_PIN) return sendJson(res, 200, { ok: true });
      const a = Buffer.from(pin);
      const b = Buffer.from(WOL_PIN);
      const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      return sendJson(res, ok ? 200 : 401, { ok, error: ok ? undefined : 'Hibás PIN-kód.' });
    }

    // Protect all other /api/* routes if WOL_PIN is configured
    if (pathname.startsWith('/api/') && !isAuthorized(req)) {
      return sendJson(res, 401, { error: 'PIN-kód szükséges.' });
    }

    if (method === 'GET' && pathname === '/api/devices') {
      return sendJson(res, 200, { devices: loadDevices() });
    }

    if (method === 'GET' && pathname === '/api/devices/status') {
      const devices = loadDevices();
      const entries = await Promise.all(
        devices.map(async (device) => {
          if (!device.ip) {
            return [device.id, { online: null, checkedAt: new Date().toISOString() }];
          }
          const online = await pingHost(device.ip);
          return [device.id, { online, checkedAt: new Date().toISOString() }];
        })
      );
      return sendJson(res, 200, { statuses: Object.fromEntries(entries) });
    }

    if (method === 'GET' && pathname === '/api/discover') {
      const discovered = await discoverArpDevices();
      return sendJson(res, 200, { devices: discovered });
    }

    if (method === 'POST' && pathname === '/api/devices') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const mac = normalizeMac(body.mac);
      const ip = typeof body.ip === 'string' ? body.ip.trim() : '';
      const broadcastIp = typeof body.broadcastIp === 'string' && body.broadcastIp.trim()
        ? body.broadcastIp.trim()
        : 'auto';
      const port = body.port ? Number(body.port) : 9;
      const note = typeof body.note === 'string' ? body.note.trim() : '';

      if (!name) {
        return sendJson(res, 400, { error: 'Add meg a gép nevét.' });
      }
      if (!mac) {
        return sendJson(res, 400, { error: 'Érvénytelen MAC-cím. Példa: AA:BB:CC:DD:EE:FF' });
      }
      if (ip && !isValidIPv4(ip)) {
        return sendJson(res, 400, { error: 'Érvénytelen IP-cím.' });
      }
      if (broadcastIp !== 'auto' && !isValidIPv4(broadcastIp)) {
        return sendJson(res, 400, { error: 'Érvénytelen broadcast IP-cím (vagy válaszd az "auto" opciót).' });
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return sendJson(res, 400, { error: 'Érvénytelen UDP port.' });
      }

      const devices = loadDevices();
      const newDevice = {
        id: crypto.randomUUID(),
        name,
        mac,
        ip,
        broadcastIp,
        port,
        note,
        createdAt: new Date().toISOString(),
        lastWokenAt: null,
      };
      devices.push(newDevice);
      saveDevices(devices);
      return sendJson(res, 201, { device: newDevice });
    }

    if (method === 'PUT' && pathname.startsWith('/api/devices/')) {
      const id = pathname.slice('/api/devices/'.length);
      const body = await readJsonBody(req);
      const devices = loadDevices();
      const idx = devices.findIndex((d) => d.id === id);
      if (idx === -1) {
        return sendJson(res, 404, { error: 'A gép nem található.' });
      }

      const name = typeof body.name === 'string' ? body.name.trim() : devices[idx].name;
      const mac = body.mac !== undefined ? normalizeMac(body.mac) : devices[idx].mac;
      const ip = body.ip !== undefined ? String(body.ip).trim() : devices[idx].ip;
      const broadcastIp = body.broadcastIp !== undefined
        ? (String(body.broadcastIp).trim() || 'auto')
        : devices[idx].broadcastIp;
      const port = body.port !== undefined ? Number(body.port) : devices[idx].port;
      const note = body.note !== undefined ? String(body.note).trim() : (devices[idx].note || '');

      if (!name) return sendJson(res, 400, { error: 'Add meg a gép nevét.' });
      if (!mac) return sendJson(res, 400, { error: 'Érvénytelen MAC-cím.' });
      if (ip && !isValidIPv4(ip)) return sendJson(res, 400, { error: 'Érvénytelen IP-cím.' });
      if (broadcastIp !== 'auto' && !isValidIPv4(broadcastIp)) {
        return sendJson(res, 400, { error: 'Érvénytelen broadcast IP-cím.' });
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return sendJson(res, 400, { error: 'Érvénytelen UDP port.' });
      }

      devices[idx] = { ...devices[idx], name, mac, ip, broadcastIp, port, note };
      saveDevices(devices);
      return sendJson(res, 200, { device: devices[idx] });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
      const id = pathname.slice('/api/devices/'.length);
      const devices = loadDevices();
      const filtered = devices.filter((d) => d.id !== id);
      if (filtered.length === devices.length) {
        return sendJson(res, 404, { error: 'A gép nem található.' });
      }
      saveDevices(filtered);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname.startsWith('/api/wake/')) {
      const id = pathname.slice('/api/wake/'.length);
      const devices = loadDevices();
      const idx = devices.findIndex((d) => d.id === id);
      if (idx === -1) {
        return sendJson(res, 404, { error: 'A gép nem található.' });
      }

      const device = devices[idx];
      const result = await sendWakeOnLan({
        mac: device.mac,
        broadcastIp: device.broadcastIp,
        port: device.port,
      });

      devices[idx].lastWokenAt = new Date().toISOString();
      saveDevices(devices);

      return sendJson(res, 200, {
        ok: true,
        device: devices[idx],
        result,
      });
    }

    if (method === 'POST' && pathname === '/api/wake') {
      const body = await readJsonBody(req);
      const result = await sendWakeOnLan({
        mac: body.mac,
        broadcastIp: body.broadcastIp || 'auto',
        port: body.port || 9,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    if (method === 'GET' && !pathname.startsWith('/api/')) {
      return serveStatic(pathname, res);
    }

    return sendJson(res, 404, { error: 'Ismeretlen végpont.' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Szerverhiba történt.' });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    const info = getNetworkInfo();
    console.log('');
    console.log('⚡ Wake-on-LAN Webszerver elindult!');
    console.log(`   Helyi elérés: http://localhost:${PORT}`);
    for (const addr of info.addresses) {
      console.log(`   Wi-Fi / LAN (${addr.interface}): http://${addr.ip}:${PORT}`);
    }
    if (WOL_PIN) {
      console.log('   🔒 PIN-védelem aktív (WOL_PIN).');
    }
    console.log('');
  });
}

module.exports = {
  server,
  normalizeMac,
  isValidIPv4,
  createMagicPacket,
  sendWakeOnLan,
  getNetworkInfo,
};
