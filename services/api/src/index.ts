import crypto from 'crypto';
import path from 'path';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { Queue } from 'bullmq';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const PORT = Number(process.env.PORT || process.env.API_PORT || 4001);
const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const JWT_SECRET = process.env.JWT_SECRET || '';

if (!DATABASE_URL) throw new Error('Missing DATABASE_URL in .env');
if (!REDIS_URL) throw new Error('Missing REDIS_URL in .env');
if (!JWT_SECRET) throw new Error('Missing JWT_SECRET in .env');

const pgPool = new Pool({
  connectionString: DATABASE_URL.replace('&channel_binding=require', ''),
  ssl: { rejectUnauthorized: false },
});

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
const aiQueue = new Queue('mirro-ai-jobs', { connection: redis });

type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

interface AuthRequest extends Request {
  user?: { userId: string; email: string; name: string };
}

function signToken(payload: { userId: string; email: string; name: string }): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
}

function requireAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing bearer token' });
    return;
  }
  try {
    const decoded = jwt.verify(header.slice(7), JWT_SECRET) as {
      userId: string;
      email: string;
      name: string;
    };
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

async function getBoardRole(boardId: string, userId: string): Promise<Role | null> {
  const direct = await pgPool.query<{ role: Role }>(
    `SELECT role FROM board_members WHERE board_id = $1 AND user_id = $2`,
    [boardId, userId]
  );
  if (direct.rows.length > 0) return direct.rows[0].role;

  const ws = await pgPool.query<{ role: Role }>(
    `SELECT wm.role
     FROM boards b
     JOIN workspace_members wm ON wm.workspace_id = b.workspace_id
     WHERE b.id = $1 AND wm.user_id = $2`,
    [boardId, userId]
  );
  return ws.rows[0]?.role ?? null;
}

async function requireBoardRole(
  req: AuthRequest,
  res: Response,
  minRole: Role
): Promise<Role | null> {
  const rawBoardId = req.params.id || req.params.boardId;
  const boardId = Array.isArray(rawBoardId) ? rawBoardId[0] : rawBoardId;
  const userId = req.user?.userId;
  if (!boardId || !userId) {
    res.status(400).json({ error: 'Missing boardId or user' });
    return null;
  }
  const role = await getBoardRole(boardId, userId);
  if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return null;
  }
  return role;
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

app.get('/health', async (_req, res) => {
  try {
    await pgPool.query('SELECT 1');
    const pong = await redis.ping();
    res.json({ ok: true, service: 'api', port: PORT, redis: pong });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

// Auth
app.post('/auth/register', async (req, res) => {
  const parsed = z
    .object({
      email: z.string().email(),
      name: z.string().min(1).max(80),
      password: z.string().min(6).max(128),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const email = parsed.data.email.toLowerCase().trim();
  const existing = await pgPool.query(`SELECT id FROM users WHERE email = $1`, [email]);
  if (existing.rows.length > 0) {
    res.status(409).json({ error: 'Email already registered' });
    return;
  }

  const passwordHash = await bcrypt.hash(parsed.data.password, 10);
  const colors = ['#6366f1', '#ec4899', '#10b981', '#f59e0b', '#06b6d4', '#8b5cf6'];
  const avatarColor = colors[Math.floor(Math.random() * colors.length)];

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const userRes = await client.query<{ id: string; email: string; name: string; avatar_color: string }>(
      `INSERT INTO users (email, name, password_hash, avatar_color)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, avatar_color`,
      [email, parsed.data.name.trim(), passwordHash, avatarColor]
    );
    const user = userRes.rows[0];

    const wsRes = await client.query<{ id: string }>(
      `INSERT INTO workspaces (name, owner_id)
       VALUES ($1, $2)
       RETURNING id`,
      [`${user.name}'s Workspace`, user.id]
    );
    await client.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [wsRes.rows[0].id, user.id]
    );
    await client.query('COMMIT');

    const token = signToken({ userId: user.id, email: user.email, name: user.name });
    res.status(201).json({ token, user });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: String(err) });
  } finally {
    client.release();
  }
});

app.post('/auth/login', async (req, res) => {
  const parsed = z
    .object({ email: z.string().email(), password: z.string().min(1) })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid credentials payload' });
    return;
  }

  const email = parsed.data.email.toLowerCase().trim();
  const userRes = await pgPool.query<{
    id: string;
    email: string;
    name: string;
    password_hash: string;
    avatar_color: string;
  }>(`SELECT id, email, name, password_hash, avatar_color FROM users WHERE email = $1`, [email]);

  const user = userRes.rows[0];
  if (!user || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  const token = signToken({ userId: user.id, email: user.email, name: user.name });
  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      avatar_color: user.avatar_color,
    },
  });
});

app.get('/auth/me', requireAuth, async (req: AuthRequest, res) => {
  const r = await pgPool.query(
    `SELECT id, email, name, avatar_color, created_at FROM users WHERE id = $1`,
    [req.user!.userId]
  );
  res.json({ user: r.rows[0] });
});

// Workspaces & Boards
app.get('/workspaces', requireAuth, async (req: AuthRequest, res) => {
  const ws = await pgPool.query(
    `SELECT w.id, w.name, w.owner_id, wm.role, w.created_at
     FROM workspaces w
     JOIN workspace_members wm ON wm.workspace_id = w.id
     WHERE wm.user_id = $1
     ORDER BY w.created_at ASC`,
    [req.user!.userId]
  );
  res.json({ workspaces: ws.rows });
});

app.get('/boards', requireAuth, async (req: AuthRequest, res) => {
  const boards = await pgPool.query(
    `SELECT DISTINCT b.id, b.workspace_id, b.title, b.share_token, b.share_role, b.updated_at,
            COALESCE(bm.role, wm.role) AS role
     FROM boards b
     JOIN workspace_members wm ON wm.workspace_id = b.workspace_id AND wm.user_id = $1
     LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.user_id = $1
     ORDER BY b.updated_at DESC`,
    [req.user!.userId]
  );
  res.json({ boards: boards.rows });
});

app.post('/boards', requireAuth, async (req: AuthRequest, res) => {
  const parsed = z
    .object({
      title: z.string().min(1).max(120).optional(),
      workspaceId: z.string().uuid().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  let workspaceId = parsed.data.workspaceId;
  if (!workspaceId) {
    const ws = await pgPool.query<{ id: string }>(
      `SELECT workspace_id AS id FROM workspace_members WHERE user_id = $1 ORDER BY joined_at ASC LIMIT 1`,
      [req.user!.userId]
    );
    workspaceId = ws.rows[0]?.id;
  }
  if (!workspaceId) {
    res.status(400).json({ error: 'No workspace found' });
    return;
  }

  const boardRes = await pgPool.query(
    `INSERT INTO boards (workspace_id, title, created_by)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [workspaceId, parsed.data.title?.trim() || 'System Design Board', req.user!.userId]
  );
  const board = boardRes.rows[0];
  await pgPool.query(
    `INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [board.id, req.user!.userId]
  );
  res.status(201).json({ board });
});

app.get('/boards/:id', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'viewer');
  if (!role) return;
  const r = await pgPool.query(`SELECT * FROM boards WHERE id = $1`, [req.params.id]);
  if (!r.rows[0]) {
    res.status(404).json({ error: 'Board not found' });
    return;
  }
  res.json({ board: r.rows[0], role });
});

app.patch('/boards/:id', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'editor');
  if (!role) return;
  const parsed = z
    .object({
      title: z.string().min(1).max(120).optional(),
      share_role: z.enum(['none', 'viewer', 'commenter', 'editor']).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const r = await pgPool.query(
    `UPDATE boards
     SET title = COALESCE($1, title),
         share_role = COALESCE($2, share_role),
         updated_at = NOW()
     WHERE id = $3
     RETURNING *`,
    [parsed.data.title ?? null, parsed.data.share_role ?? null, req.params.id]
  );
  res.json({ board: r.rows[0] });
});

app.post('/boards/join/:shareToken', requireAuth, async (req: AuthRequest, res) => {
  const bRes = await pgPool.query<{ id: string; share_role: string }>(
    `SELECT id, share_role FROM boards WHERE share_token = $1`,
    [req.params.shareToken]
  );
  const board = bRes.rows[0];
  if (!board || board.share_role === 'none') {
    res.status(404).json({ error: 'Share link invalid or disabled' });
    return;
  }
  await pgPool.query(
    `INSERT INTO board_members (board_id, user_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (board_id, user_id) DO NOTHING`,
    [board.id, req.user!.userId, board.share_role]
  );
  res.json({ boardId: board.id, role: board.share_role });
});

// Versions / Snapshots
app.get('/boards/:id/versions', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'viewer');
  if (!role) return;
  const r = await pgPool.query(
    `SELECT id, board_id, last_update_id, label, created_by, created_at
     FROM board_snapshots
     WHERE board_id = $1
     ORDER BY id DESC
     LIMIT 30`,
    [req.params.id]
  );
  res.json({ versions: r.rows });
});

app.post('/boards/:id/versions', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'editor');
  if (!role) return;
  const label = typeof req.body?.label === 'string' ? req.body.label.slice(0, 100) : 'Manual Checkpoint';

  const latestSnap = await pgPool.query<{ state: Buffer; last_update_id: string }>(
    `SELECT state, last_update_id FROM board_snapshots WHERE board_id = $1 ORDER BY id DESC LIMIT 1`,
    [req.params.id]
  );
  const state = latestSnap.rows[0]?.state ?? Buffer.alloc(0);
  const lastUpdateId = Number(latestSnap.rows[0]?.last_update_id || 0);

  const created = await pgPool.query(
    `INSERT INTO board_snapshots (board_id, state, last_update_id, label, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, board_id, last_update_id, label, created_by, created_at`,
    [req.params.id, state, lastUpdateId, label, req.user!.userId]
  );
  res.status(201).json({ version: created.rows[0] });
});

// Comments & Mentions
app.get('/boards/:id/comments', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'viewer');
  if (!role) return;
  const r = await pgPool.query(
    `SELECT c.*, u.name AS author_name, u.avatar_color
     FROM comments c
     JOIN users u ON u.id = c.author_id
     WHERE c.board_id = $1
     ORDER BY c.created_at ASC`,
    [req.params.id]
  );
  res.json({ comments: r.rows });
});

app.post('/boards/:id/comments', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'commenter');
  if (!role) return;
  const parsed = z
    .object({
      objectId: z.string().min(1).max(120),
      body: z.string().min(1).max(2000),
      parentId: z.string().uuid().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const ins = await pgPool.query(
    `INSERT INTO comments (board_id, object_id, parent_id, author_id, body)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [req.params.id, parsed.data.objectId, parsed.data.parentId ?? null, req.user!.userId, parsed.data.body]
  );
  const comment = ins.rows[0];

  const mentions = Array.from(new Set(parsed.data.body.match(/@([\w.-]+)/g) || []));
  for (const m of mentions) {
    const handle = m.slice(1).toLowerCase();
    const uRes = await pgPool.query<{ id: string }>(
      `SELECT id FROM users WHERE LOWER(name) LIKE $1 OR LOWER(email) LIKE $1 LIMIT 1`,
      [`%${handle}%`]
    );
    if (uRes.rows[0] && uRes.rows[0].id !== req.user!.userId) {
      await pgPool.query(
        `INSERT INTO notifications (user_id, board_id, comment_id, message)
         VALUES ($1, $2, $3, $4)`,
        [uRes.rows[0].id, req.params.id, comment.id, `${req.user!.name} mentioned you: ${parsed.data.body.slice(0, 120)}`]
      );
    }
  }

  res.status(201).json({ comment });
});

app.patch('/comments/:commentId/resolve', requireAuth, async (req: AuthRequest, res) => {
  const resolved = Boolean(req.body?.resolved ?? true);
  const r = await pgPool.query(
    `UPDATE comments SET resolved = $1 WHERE id = $2 RETURNING *`,
    [resolved, req.params.commentId]
  );
  if (!r.rows[0]) {
    res.status(404).json({ error: 'Comment not found' });
    return;
  }
  res.json({ comment: r.rows[0] });
});

// Notifications
app.get('/notifications', requireAuth, async (req: AuthRequest, res) => {
  const r = await pgPool.query(
    `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [req.user!.userId]
  );
  res.json({ notifications: r.rows });
});

app.post('/notifications/read', requireAuth, async (req: AuthRequest, res) => {
  await pgPool.query(`UPDATE notifications SET is_read = TRUE WHERE user_id = $1`, [req.user!.userId]);
  res.json({ ok: true });
});

// Async AI Jobs
app.post('/boards/:id/ai-jobs', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'editor');
  if (!role) return;
  const parsed = z
    .object({
      jobType: z.enum(['cluster', 'diagram', 'summary', 'critique']),
      prompt: z.string().max(4000).optional(),
      nodesText: z.array(z.string()).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }

  const jobRow = await pgPool.query<{ id: string }>(
    `INSERT INTO ai_jobs (board_id, user_id, job_type, status, progress, stage)
     VALUES ($1, $2, $3, 'queued', 0, 'Queued')
     RETURNING id`,
    [req.params.id, req.user!.userId, parsed.data.jobType]
  );
  const jobId = jobRow.rows[0].id;

  await aiQueue.add(
    parsed.data.jobType,
    {
      jobId,
      boardId: req.params.id,
      userId: req.user!.userId,
      jobType: parsed.data.jobType,
      prompt: parsed.data.prompt || '',
      nodesText: parsed.data.nodesText || [],
    },
    { jobId }
  );

  res.status(202).json({ jobId, status: 'queued' });
});

app.get('/ai-jobs/:jobId', requireAuth, async (req: AuthRequest, res) => {
  const r = await pgPool.query(`SELECT * FROM ai_jobs WHERE id = $1`, [req.params.jobId]);
  if (!r.rows[0]) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  res.json({ job: r.rows[0] });
});


// Automated evaluation & CRDT object hooks (controlled via ENABLE_EVAL_HOOKS)
const ENABLE_EVAL_HOOKS = process.env.ENABLE_EVAL_HOOKS !== 'false';
const SYNC_BASE_URL = (
  process.env.SYNC_URL ||
  (process.env.RENDER ? 'https://mirro-sync-1.onrender.com' : `http://127.0.0.1:${Number(process.env.SYNC_1_PORT || 4002)}`)
).replace(/\/+$/, '');

async function forwardToSync(syncPath: string, init: RequestInit = {}): Promise<{ status: number; data: unknown }> {
  const delays = [1500, 3000, 5000];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fetch(`${SYNC_BASE_URL}${syncPath}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': JWT_SECRET,
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      if ([502, 503, 504].includes(res.status) && attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    } catch (err) {
      if (attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      return { status: 502, data: { error: String(err) } };
    }
  }
  return { status: 502, data: { error: 'Sync service unavailable' } };
}

app.post('/api/eval/session', async (_req, res) => {
  if (!ENABLE_EVAL_HOOKS) {
    res.status(404).json({ error: 'Eval hooks disabled' });
    return;
  }
  const tag = crypto.randomUUID().slice(0, 8);
  const passwordHash = await bcrypt.hash('EvalPass123!', 4);
  const roles: Array<{ role: Role; name: string; color: string }> = [
    { role: 'owner', name: 'Eval Owner', color: '#6366f1' },
    { role: 'editor', name: 'Eval Editor', color: '#10b981' },
    { role: 'commenter', name: 'Eval Commenter', color: '#f59e0b' },
    { role: 'viewer', name: 'Eval Viewer', color: '#06b6d4' },
  ];

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const created: Record<Role, { id: string; token: string }> = {} as Record<Role, { id: string; token: string }>;
    for (const r of roles) {
      const email = `eval-${r.role}-${tag}@mirro.local`;
      const uRes = await client.query<{ id: string; email: string; name: string }>(
        `INSERT INTO users (email, name, password_hash, avatar_color)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name`,
        [email, r.name, passwordHash, r.color]
      );
      const u = uRes.rows[0];
      created[r.role] = {
        id: u.id,
        token: signToken({ userId: u.id, email: u.email, name: u.name }),
      };
    }

    const wsRes = await client.query<{ id: string }>(
      `INSERT INTO workspaces (name, owner_id) VALUES ($1, $2) RETURNING id`,
      [`Eval Workspace ${tag}`, created.owner.id]
    );
    await client.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [wsRes.rows[0].id, created.owner.id]
    );

    const bRes = await client.query<{ id: string }>(
      `INSERT INTO boards (workspace_id, title, created_by) VALUES ($1, $2, $3) RETURNING id`,
      [wsRes.rows[0].id, `Eval Board ${tag}`, created.owner.id]
    );
    const boardId = bRes.rows[0].id;

    for (const r of roles) {
      await client.query(
        `INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, $3)`,
        [boardId, created[r.role].id, r.role]
      );
    }

    await client.query('COMMIT');
    res.status(201).json({
      board_id: boardId,
      owner_token: created.owner.token,
      editor_token: created.editor.token,
      commenter_token: created.commenter.token,
      viewer_token: created.viewer.token,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: String(err) });
  } finally {
    client.release();
  }
});

app.get('/api/boards/:boardId/objects', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'viewer');
  if (!role) return;
  const boardId = String(req.params.boardId);
  const out = await forwardToSync(`/internal/boards/${encodeURIComponent(boardId)}/objects`);
  res.status(out.status).json(out.data);
});

app.post('/api/boards/:boardId/objects', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'editor');
  if (!role) return;
  const boardId = String(req.params.boardId);
  const out = await forwardToSync(`/internal/boards/${encodeURIComponent(boardId)}/objects`, {
    method: 'POST',
    body: JSON.stringify(req.body || {}),
  });
  res.status(out.status).json(out.data);
});

app.patch('/api/boards/:boardId/objects/:objectId', requireAuth, async (req: AuthRequest, res) => {
  const role = await requireBoardRole(req, res, 'editor');
  if (!role) return;
  const boardId = String(req.params.boardId);
  const objectId = String(req.params.objectId);
  const out = await forwardToSync(
    `/internal/boards/${encodeURIComponent(boardId)}/objects/${encodeURIComponent(objectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req.body || {}),
    }
  );
  res.status(out.status).json(out.data);
});
app.listen(PORT, () => {
  console.log(`[api] Listening on :${PORT}`);
});

