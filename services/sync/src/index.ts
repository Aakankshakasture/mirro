import crypto from 'crypto';
import http from 'http';
import path from 'path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import { Pool } from 'pg';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const PORT = Number(process.env.PORT || process.env.SYNC_PORT || process.env.SYNC_1_PORT || 4002);
const INSTANCE_ID = process.env.SYNC_INSTANCE_ID || `sync-${PORT}`;
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const JWT_SECRET = process.env.JWT_SECRET || '';
const COMPACTION_THRESHOLD = Number(process.env.COMPACTION_THRESHOLD || 50);
const ALLOW_DEV_SYNC = process.env.ALLOW_DEV_SYNC === 'true';

if (!DATABASE_URL) {
  throw new Error('Missing DATABASE_URL in .env');
}
if (!REDIS_URL) {
  throw new Error('Missing REDIS_URL in .env');
}

const pgPool = new Pool({
  connectionString: DATABASE_URL.replace('&channel_binding=require', ''),
  ssl: { rejectUnauthorized: false },
});

const redisPub = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
const redisSub = new Redis(REDIS_URL, { maxRetriesPerRequest: null });

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

interface Room {
  boardId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Set<WebSocket>;
  lastSnapshotUpdateId: number;
  updatesSinceSnapshot: number;
  loading: Promise<void> | null;
  lastPersist: Promise<void>;
}

const rooms = new Map<string, Room>();
const subscribedChannels = new Set<string>();

function channelFor(boardId: string): string {
  return `mirro:sync:${boardId}`;
}

async function ensureRedisSubscription(boardId: string): Promise<void> {
  const channel = channelFor(boardId);
  if (subscribedChannels.has(channel)) return;
  subscribedChannels.add(channel);
  await redisSub.subscribe(channel);
}

async function loadRoomFromDb(room: Room): Promise<void> {
  const client = await pgPool.connect();
  try {
    const snapRes = await client.query<{
      id: string;
      state: Buffer;
      last_update_id: string;
    }>(
      `SELECT id, state, last_update_id
       FROM board_snapshots
       WHERE board_id = $1
       ORDER BY id DESC
       LIMIT 1`,
      [room.boardId]
    );

    let lastUpdateId = 0;
    if (snapRes.rows.length > 0) {
      const snap = snapRes.rows[0];
      Y.applyUpdate(room.doc, new Uint8Array(snap.state), 'db-hydrate');
      lastUpdateId = Number(snap.last_update_id || 0);
    }

    const updRes = await client.query<{ id: string; update_data: Buffer }>(
      `SELECT id, update_data
       FROM board_updates
       WHERE board_id = $1 AND id > $2
       ORDER BY id ASC`,
      [room.boardId, lastUpdateId]
    );

    for (const row of updRes.rows) {
      Y.applyUpdate(room.doc, new Uint8Array(row.update_data), 'db-hydrate');
      lastUpdateId = Number(row.id);
    }

    room.lastSnapshotUpdateId = lastUpdateId;
    room.updatesSinceSnapshot = updRes.rows.length;
  } finally {
    client.release();
  }
}

async function getOrCreateRoom(boardId: string): Promise<Room> {
  let room = rooms.get(boardId);
  if (!room) {
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);
    room = {
      boardId,
      doc,
      awareness,
      clients: new Set(),
      lastSnapshotUpdateId: 0,
      updatesSinceSnapshot: 0,
      loading: null,
      lastPersist: Promise.resolve(),
    };
    rooms.set(boardId, room);

    await ensureRedisSubscription(boardId);

    room.loading = loadRoomFromDb(room).finally(() => {
      if (room) room.loading = null;
    });

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'db-hydrate' || origin === 'redis') return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const frame = encoding.toUint8Array(encoder);
      for (const client of room!.clients) {
        if (client !== origin && client.readyState === WebSocket.OPEN) {
          client.send(frame);
        }
      }
      room!.lastPersist = room!.lastPersist
        .then(() => persistAndPublishUpdate(room!, update, origin))
        .catch(() => {});
    });
  }

  if (room.loading) {
    await room.loading;
  }
  return room;
}

async function persistAndPublishUpdate(
  room: Room,
  update: Uint8Array,
  origin: unknown
): Promise<void> {
  const buf = Buffer.from(update);
  const client = await pgPool.connect();
  let updateId = 0;

  try {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO board_updates (board_id, update_data)
       VALUES ($1, $2)
       RETURNING id`,
      [room.boardId, buf]
    );
    updateId = Number(ins.rows[0].id);
    room.updatesSinceSnapshot += 1;

    if (room.updatesSinceSnapshot >= COMPACTION_THRESHOLD) {
      const fullState = Buffer.from(Y.encodeStateAsUpdate(room.doc));
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO board_snapshots (board_id, state, last_update_id)
         VALUES ($1, $2, $3)`,
        [room.boardId, fullState, updateId]
      );
      await client.query(
        `DELETE FROM board_updates
         WHERE board_id = $1 AND id <= $2`,
        [room.boardId, updateId]
      );
      await client.query('COMMIT');
      room.lastSnapshotUpdateId = updateId;
      room.updatesSinceSnapshot = 0;
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    console.error(`[${INSTANCE_ID}] Failed persisting update for ${room.boardId}:`, err);
  } finally {
    client.release();
  }

  const payload = JSON.stringify({
    originInstance: INSTANCE_ID,
    senderClientId: origin instanceof WebSocket ? String(origin) : 'local',
    type: 'sync',
    updateBase64: buf.toString('base64'),
  });
  await redisPub.publish(channelFor(room.boardId), payload);
}

redisSub.on('message', (channel: string, raw: string) => {
  if (!channel.startsWith('mirro:sync:')) return;
  const boardId = channel.slice('mirro:sync:'.length);
  const room = rooms.get(boardId);
  if (!room) return;

  let msg: {
    originInstance?: string;
    type?: string;
    updateBase64?: string;
    awarenessBase64?: string;
  };
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.originInstance === INSTANCE_ID) return;

  if (msg.type === 'sync' && msg.updateBase64) {
    const update = new Uint8Array(Buffer.from(msg.updateBase64, 'base64'));
    Y.applyUpdate(room.doc, update, 'redis');

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const frame = encoding.toUint8Array(encoder);

    for (const ws of room.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(frame);
      }
    }
  } else if (msg.type === 'awareness' && msg.awarenessBase64) {
    const frame = new Uint8Array(Buffer.from(msg.awarenessBase64, 'base64'));
    for (const ws of room.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(frame);
      }
    }
  }
});

function verifyToken(token: string | null): boolean {
  if (!token) return ALLOW_DEV_SYNC;
  if (!JWT_SECRET) return ALLOW_DEV_SYNC;
  try {
    jwt.verify(token, JWT_SECRET);
    return true;
  } catch {
    return false;
  }
}

const app = express();
app.use(express.json({ limit: '2mb' }));

function requireInternalSecret(req: express.Request, res: express.Response): boolean {
  if (JWT_SECRET && req.headers['x-internal-secret'] !== JWT_SECRET) {
    res.status(401).json({ error: 'Unauthorized internal request' });
    return false;
  }
  return true;
}

function toEvalObject(n: Record<string, unknown>) {
  const type = String(n.type || n.kind || 'sticky');
  const text = String(n.text ?? n.label ?? '');
  return {
    ...n,
    id: String(n.id || ''),
    type,
    x: Number(n.x ?? 0),
    y: Number(n.y ?? 0),
    w: Number(n.w ?? 160),
    h: Number(n.h ?? 80),
    text,
  };
}

app.get('/internal/boards/:boardId/objects', async (req, res) => {
  if (!requireInternalSecret(req, res)) return;
  try {
    const boardId = String(req.params.boardId);
    const room = await getOrCreateRoom(boardId);
    const yNodes = room.doc.getMap<Record<string, unknown>>('nodes');
    const objects = Array.from(yNodes.values()).map((n) => toEvalObject(n));
    res.json({ objects });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.post('/internal/boards/:boardId/objects', async (req, res) => {
  if (!requireInternalSecret(req, res)) return;
  try {
    const boardId = String(req.params.boardId);
    const body = (req.body || {}) as Record<string, unknown>;
    const type = String(body.type || 'sticky');
    const text = String(body.text ?? body.label ?? '');
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `obj_${crypto.randomUUID().slice(0, 12)}`;
    const colorMap: Record<string, string> = {
      sticky: '#fef08a',
      rect: '#dbeafe',
      ellipse: '#e0e7ff',
      text: '#f8fafc',
      connector: '#cbd5e1',
      frame: '#f1f5f9',
    };
    const obj: Record<string, unknown> = {
      ...body,
      id,
      type,
      kind: type,
      label: text,
      text,
      x: Number(body.x ?? 100),
      y: Number(body.y ?? 100),
      w: Number(body.w ?? 160),
      h: Number(body.h ?? 80),
      color: typeof body.color === 'string' ? body.color : (colorMap[type] || '#dbeafe'),
    };
    const room = await getOrCreateRoom(boardId);
    room.doc.transact(() => {
      room.doc.getMap<Record<string, unknown>>('nodes').set(id, obj);
      if (type === 'connector' && typeof body.from === 'string' && typeof body.to === 'string') {
        room.doc.getMap<Record<string, unknown>>('edges').set(id, {
          id,
          from: body.from,
          to: body.to,
          label: text,
        });
      }
    }, 'http-api');
    await room.lastPersist;
    res.status(201).json({ id, object: toEvalObject(obj) });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.patch('/internal/boards/:boardId/objects/:objectId', async (req, res) => {
  if (!requireInternalSecret(req, res)) return;
  try {
    const boardId = String(req.params.boardId);
    const objectId = String(req.params.objectId);
    const body = (req.body || {}) as Record<string, unknown>;
    const room = await getOrCreateRoom(boardId);
    const yNodes = room.doc.getMap<Record<string, unknown>>('nodes');
    const existing = yNodes.get(objectId);
    if (!existing) {
      res.status(404).json({ error: 'Object not found' });
      return;
    }
    const nextType = body.type !== undefined ? String(body.type) : String(existing.type || existing.kind || 'sticky');
    const nextText = body.text !== undefined
      ? String(body.text)
      : (body.label !== undefined ? String(body.label) : String(existing.text ?? existing.label ?? ''));
    const updated: Record<string, unknown> = {
      ...existing,
      ...body,
      id: objectId,
      type: nextType,
      kind: nextType,
      text: nextText,
      label: nextText,
      x: body.x !== undefined ? Number(body.x) : Number(existing.x ?? 0),
      y: body.y !== undefined ? Number(body.y) : Number(existing.y ?? 0),
      w: body.w !== undefined ? Number(body.w) : Number(existing.w ?? 160),
      h: body.h !== undefined ? Number(body.h) : Number(existing.h ?? 80),
    };
    room.doc.transact(() => {
      yNodes.set(objectId, updated);
    }, 'http-api');
    await room.lastPersist;
    const evalObj = toEvalObject(updated);
    res.json({ ...evalObj, object: evalObj });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});
app.get('/health', async (_req, res) => {
  try {
    await pgPool.query('SELECT 1');
    const pong = await redisPub.ping();
    res.json({
      ok: true,
      service: 'sync',
      instanceId: INSTANCE_ID,
      port: PORT,
      redis: pong,
      rooms: Array.from(rooms.entries()).map(([boardId, r]) => ({
        boardId,
        clients: r.clients.size,
        updatesSinceSnapshot: r.updatesSinceSnapshot,
      })),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!url.pathname.startsWith('/ws')) {
    socket.destroy();
    return;
  }

  const boardId = url.searchParams.get('boardId');
  const token = url.searchParams.get('token');

  if (!boardId || !verifyToken(token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    void (async () => {
      const room = await getOrCreateRoom(boardId);
      room.clients.add(ws);

      const syncEncoder = encoding.createEncoder();
      encoding.writeVarUint(syncEncoder, MSG_SYNC);
      syncProtocol.writeSyncStep1(syncEncoder, room.doc);
      ws.send(encoding.toUint8Array(syncEncoder));

      const states = Array.from(room.awareness.getStates().keys());
      if (states.length > 0) {
        const awEncoder = encoding.createEncoder();
        encoding.writeVarUint(awEncoder, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          awEncoder,
          awarenessProtocol.encodeAwarenessUpdate(room.awareness, states)
        );
        ws.send(encoding.toUint8Array(awEncoder));
      }

      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data)
          ? new Uint8Array(data)
          : new Uint8Array(data as ArrayBuffer);
        const decoder = decoding.createDecoder(buf);
        const messageType = decoding.readVarUint(decoder);

        if (messageType === MSG_SYNC) {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_SYNC);
          syncProtocol.readSyncMessage(decoder, encoder, room.doc, ws);
          if (encoding.length(encoder) > 1) {
            ws.send(encoding.toUint8Array(encoder));
          }
        } else if (messageType === MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(decoder);
          awarenessProtocol.applyAwarenessUpdate(room.awareness, update, ws);

          const outEncoder = encoding.createEncoder();
          encoding.writeVarUint(outEncoder, MSG_AWARENESS);
          encoding.writeVarUint8Array(outEncoder, update);
          const frame = Buffer.from(encoding.toUint8Array(outEncoder));

          for (const client of room.clients) {
            if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(frame);
            }
          }

          void redisPub.publish(
            channelFor(boardId),
            JSON.stringify({
              originInstance: INSTANCE_ID,
              type: 'awareness',
              awarenessBase64: frame.toString('base64'),
            })
          );
        }
      });

      ws.on('close', () => {
        room.clients.delete(ws);
        awarenessProtocol.removeAwarenessStates(
          room.awareness,
          [room.doc.clientID],
          'socket-close'
        );
      });
    })();
  });
});

server.listen(PORT, () => {
  console.log(`[${INSTANCE_ID}] Yjs sync server listening on :${PORT}`);
});
