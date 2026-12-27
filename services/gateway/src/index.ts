import http from 'http';
import path from 'path';
import express from 'express';
import cors from 'cors';
import { createProxyMiddleware } from 'http-proxy-middleware';
import httpProxy from 'http-proxy';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const GATEWAY_PORT = Number(process.env.PORT || process.env.GATEWAY_PORT || 4000);
const API_PORT = Number(process.env.API_PORT || 4001);
const API_TARGET = (process.env.API_TARGET_URL || `http://127.0.0.1:${API_PORT}`).replace(/\/$/, '');

const SYNC_TARGETS = process.env.SYNC_TARGET_URLS
  ? process.env.SYNC_TARGET_URLS.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
  : [
      `http://127.0.0.1:${Number(process.env.SYNC_1_PORT || 4002)}`,
      `http://127.0.0.1:${Number(process.env.SYNC_2_PORT || 4003)}`,
    ];

const app = express();
app.use(cors());

const startedAt = Date.now();
let wsUpgradeCount = 0;
let rrIndex = 0;

function pickSyncTarget(): string {
  const target = SYNC_TARGETS[rrIndex % SYNC_TARGETS.length];
  rrIndex += 1;
  return target;
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'mirro-gateway' });
});

app.get('/health', async (_req, res) => {
  try {
    const apiRes = await fetch(`${API_TARGET}/health`);
    const apiHealth = await apiRes.json().catch(() => ({ ok: false }));
    res.json({
      ok: true,
      service: 'gateway',
      port: GATEWAY_PORT,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      wsUpgradeCount,
      syncTargets: SYNC_TARGETS,
      api: apiHealth,
    });
  } catch (err) {
    res.status(502).json({ ok: false, service: 'gateway', error: String(err) });
  }
});

const apiProxy = createProxyMiddleware({
  target: API_TARGET,
  changeOrigin: true,
  secure: true,
  pathFilter: [
    '/api',
    '/auth',
    '/workspaces',
    '/boards',
    '/comments',
    '/notifications',
    '/ai-jobs',
  ],
});

app.use(apiProxy);

const server = http.createServer(app);
const wsProxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true, secure: true });

wsProxy.on('error', (err, _req, socket) => {
  console.error('[gateway] WS proxy error:', err.message);
  if (socket && 'destroy' in socket) {
    (socket as { destroy: () => void }).destroy();
  }
});

server.on('upgrade', (req, socket, head) => {
  const url = req.url || '/';
  if (!url.startsWith('/ws')) {
    socket.destroy();
    return;
  }
  wsUpgradeCount += 1;
  const target = pickSyncTarget();
  wsProxy.ws(req, socket, head, { target });
});

server.listen(GATEWAY_PORT, () => {
  console.log(
    `[gateway] Listening on :${GATEWAY_PORT} -> api=${API_TARGET}, sync=[${SYNC_TARGETS.join(',')}]`
  );
});
