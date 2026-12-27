import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import {
  Activity, Bot, CheckCircle2, FolderKanban, History, LogOut,
  MessageSquare, Plus, Redo2, Share2, Sparkles, Trash2, Undo2,
} from 'lucide-react';

type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
interface User { id: string; email: string; name: string; avatar_color: string; }
interface Board { id: string; title: string; share_token: string; share_role: string; role?: Role; }
interface CanvasNode { id: string; label: string; kind: 'sticky' | 'service' | 'db' | 'cache' | 'queue'; x: number; y: number; color: string; }
interface CanvasEdge { id: string; from: string; to: string; label?: string; }
interface CommentItem { id: string; object_id: string; body: string; resolved: boolean; created_at: string; author_name: string; avatar_color: string; }
interface VersionItem { id: number; label: string; created_at: string; }
interface RemoteCursor { clientId: number; name: string; color: string; x: number; y: number; }
interface AiJob {
  id: string; job_type: 'cluster' | 'diagram' | 'summary' | 'critique';
  status: 'queued' | 'processing' | 'completed' | 'failed'; progress: number; stage: string;
  result?: { title?: string; summary?: string; nodes?: Array<{ id: string; label: string; kind: string }>; edges?: Array<{ from: string; to: string; label?: string }>; findings?: Array<{ severity: string; area: string; recommendation: string }>; };
  error?: string;
}

const TOKEN_KEY = 'mirro_jwt';
const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 9)}`;

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || '');
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authStatus, setAuthStatus] = useState('');
  const [mobilePanel, setMobilePanel] = useState<'none' | 'tools' | 'right'>('none');
  const [boards, setBoards] = useState<Board[]>([]); const [activeBoardId, setActiveBoardId] = useState('');
  const [boardRole, setBoardRole] = useState<Role>('owner');
  const [newBoardTitle, setNewBoardTitle] = useState(''); const [shareJoinInput, setShareJoinInput] = useState('');
  const [nodes, setNodes] = useState<CanvasNode[]>([]); const [edges, setEdges] = useState<CanvasEdge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [connectFromId, setConnectFromId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const dragOffset = useRef({ dx: 0, dy: 0 });
  const [tab, setTab] = useState<'ai' | 'comments' | 'versions'>('ai');
  const [comments, setComments] = useState<CommentItem[]>([]); const [commentBody, setCommentBody] = useState('');
  const [versions, setVersions] = useState<VersionItem[]>([]); const [versionLabel, setVersionLabel] = useState('');
  const [aiType, setAiType] = useState<'cluster' | 'diagram' | 'summary' | 'critique'>('critique');
  const [aiPrompt, setAiPrompt] = useState('Review this system design for bottlenecks, SPOFs, and Redis/Postgres scaling.');
  const [aiJob, setAiJob] = useState<AiJob | null>(null); const [aiBusy, setAiBusy] = useState(false);
  const [wsStatus, setWsStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [toast, setToast] = useState('');
  const ydocRef = useRef<Y.Doc | null>(null);
  const undoRef = useRef<Array<{ nodes: CanvasNode[]; edges: CanvasEdge[] }>>([]);
  const redoRef = useRef<Array<{ nodes: CanvasNode[]; edges: CanvasEdge[] }>>([]);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const awarenessRef = useRef<awarenessProtocol.Awareness | null>(null);
  const [cursors, setCursors] = useState<RemoteCursor[]>([]);
  const lastCursorSentRef = useRef(0);
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const viewportRef = useRef<HTMLElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const canEdit = boardRole === 'owner' || boardRole === 'editor';
  const canComment = canEdit || boardRole === 'commenter';
  const showToast = (m: string) => { setToast(m); window.setTimeout(() => setToast(''), 3000); };

  const apiFetch = async (path: string, init: RequestInit = {}, onRetry?: (attempt: number) => void) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const apiBase = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
    const delays = [3000, 5000, 7000, 8000, 10000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const res = await fetch(`${apiBase}${path}`, { ...init, headers });
        if ([502, 503, 504].includes(res.status) && attempt < delays.length) {
          onRetry?.(attempt + 1);
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        return data;
      } catch (err) {
        if (err instanceof TypeError && attempt < delays.length) {
          onRetry?.(attempt + 1);
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        throw err;
      }
    }
    throw new Error('Server is still waking up. Please try again in a few seconds.');
  };

  useEffect(() => {
    const apiBase = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
    fetch(`${apiBase}/health`).catch(() => {});
  }, []);

  useEffect(() => {
    if (!token) return;
    let alive = true;
    (async () => {
      try {
        const me = await apiFetch('/auth/me'); if (!alive) return; setUser(me.user);
        const list = await apiFetch('/boards'); if (!alive) return;
        setBoards(list.boards || []);
        if (list.boards?.length && !activeBoardId) setActiveBoardId(list.boards[0].id);
      } catch { localStorage.removeItem(TOKEN_KEY); setToken(''); setUser(null); }
    })();
    return () => { alive = false; };
  }, [token]);

  useEffect(() => {
    if (user && awarenessRef.current) {
      awarenessRef.current.setLocalStateField('user', { name: user.name, color: user.avatar_color || '#6366f1' });
    }
  }, [user]);

  useEffect(() => {
    if (!token || !activeBoardId) return;
    let disposed = false;
    const MSG_SYNC = 0;
    const MSG_AWARENESS = 1;
    const CACHE_KEY = `mirro_ydoc_${activeBoardId}`;
    const toBuf = (u: Uint8Array) => {
      const copy = new Uint8Array(u.byteLength);
      copy.set(u);
      return copy.buffer;
    };
    const u8ToB64 = (u: Uint8Array) => {
      let s = '';
      for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
      return btoa(s);
    };
    const b64ToU8 = (b: string) => {
      const s = atob(b);
      const u = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
      return u;
    };

    const ydoc = new Y.Doc(); ydocRef.current = ydoc;
    const awareness = new awarenessProtocol.Awareness(ydoc); awarenessRef.current = awareness;
    awareness.setLocalStateField('user', {
      name: userRef.current?.name || 'Collaborator',
      color: userRef.current?.avatar_color || '#6366f1',
    });

    const yNodes = ydoc.getMap<CanvasNode>('nodes'); const yEdges = ydoc.getMap<CanvasEdge>('edges');
    const syncY = () => { if (!disposed) { setNodes(Array.from(yNodes.values())); setEdges(Array.from(yEdges.values())); } };
    yNodes.observe(syncY); yEdges.observe(syncY);

    try {
      const cached = localStorage.getItem(CACHE_KEY);
      if (cached) Y.applyUpdate(ydoc, b64ToU8(cached), 'local-cache');
    } catch { /* ignore invalid cache */ }
    syncY();

    apiFetch(`/boards/${activeBoardId}`).then((d) => !disposed && setBoardRole(d.role || 'viewer')).catch(() => {});
    Promise.all([apiFetch(`/boards/${activeBoardId}/comments`), apiFetch(`/boards/${activeBoardId}/versions`)])
      .then(([c, v]) => { if (!disposed) { setComments(c.comments || []); setVersions(v.versions || []); } }).catch(() => {});

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const apiUrl = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
    const wsBase = (import.meta.env.VITE_WS_URL || (apiUrl ? apiUrl.replace(/^http/, 'ws') : `${proto}://${window.location.host}`)).replace(/\/+$/, '');
    const wsUrl = `${wsBase}/ws?boardId=${encodeURIComponent(activeBoardId)}&token=${encodeURIComponent(token)}`;

    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let saveTimer: number | null = null;
    let retryMs = 1000;

    const sendAwareness = (clientIds: number[]) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || clientIds.length === 0) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, clientIds));
      ws.send(toBuf(encoding.toUint8Array(enc)));
    };

    const syncCursors = () => {
      if (disposed) return;
      const list: RemoteCursor[] = [];
      awareness.getStates().forEach((st: Record<string, unknown>, clientId: number) => {
        if (clientId === ydoc.clientID) return;
        const cur = st?.cursor as { x?: number; y?: number } | undefined;
        const usr = st?.user as { name?: string; color?: string } | undefined;
        if (cur && typeof cur.x === 'number' && typeof cur.y === 'number') {
          list.push({ clientId, name: usr?.name || 'Collaborator', color: usr?.color || '#6366f1', x: cur.x, y: cur.y });
        }
      });
      setCursors(list);
    };

    const onAwarenessUpdate = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      syncCursors();
      if (origin !== 'remote') sendAwareness(added.concat(updated, removed));
    };
    awareness.on('update', onAwarenessUpdate);

    const scheduleSave = () => {
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        try { localStorage.setItem(CACHE_KEY, u8ToB64(Y.encodeStateAsUpdate(ydoc))); } catch { /* ignore quota */ }
      }, 250);
    };

    const connect = () => {
      if (disposed) return;
      if (reconnectTimer !== null) { window.clearTimeout(reconnectTimer); reconnectTimer = null; }
      const tStart = performance.now();
      setWsStatus('connecting');
      const socket = new WebSocket(wsUrl);
      socket.binaryType = 'arraybuffer';
      ws = socket;

      socket.onopen = () => {
        if (disposed || ws !== socket) return;
        retryMs = 1000;
        setWsStatus('connected');
        setRttMs(Math.round(performance.now() - tStart));
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeSyncStep1(encoder, ydoc);
        socket.send(toBuf(encoding.toUint8Array(encoder)));
        sendAwareness([ydoc.clientID]);
      };

      socket.onmessage = (e) => {
        if (disposed || !(e.data instanceof ArrayBuffer)) return;
        const t0 = performance.now();
        const decoder = decoding.createDecoder(new Uint8Array(e.data));
        const msgType = decoding.readVarUint(decoder);
        if (msgType === MSG_SYNC) {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_SYNC);
          syncProtocol.readSyncMessage(decoder, encoder, ydoc, 'remote');
          if (encoding.length(encoder) > 1 && socket.readyState === WebSocket.OPEN) {
            socket.send(toBuf(encoding.toUint8Array(encoder)));
          }
          setRttMs(Math.max(1, Math.round(performance.now() - t0)));
        } else if (msgType === MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(decoder);
          awarenessProtocol.applyAwarenessUpdate(awareness, update, 'remote');
        }
      };

      socket.onclose = () => {
        if (disposed || ws !== socket) return;
        setWsStatus('disconnected');
        reconnectTimer = window.setTimeout(() => {
          retryMs = Math.min(8000, Math.round(retryMs * 1.5));
          connect();
        }, retryMs);
      };

      socket.onerror = () => { socket.close(); };
    };

    const onUpdate = (u: Uint8Array, origin: unknown) => {
      scheduleSave();
      if (origin !== 'remote' && origin !== 'local-cache' && ws && ws.readyState === WebSocket.OPEN) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeUpdate(encoder, u);
        ws.send(toBuf(encoding.toUint8Array(encoder)));
      }
    };

    const onOnline = () => {
      if (!disposed && (!ws || ws.readyState === WebSocket.CLOSED)) {
        retryMs = 1000;
        connect();
      }
    };

    ydoc.on('update', onUpdate);
    window.addEventListener('online', onOnline);
    connect();

    return () => {
      disposed = true;
      window.removeEventListener('online', onOnline);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      awarenessProtocol.removeAwarenessStates(awareness, [ydoc.clientID], 'local');
      awareness.off('update', onAwarenessUpdate);
      ydoc.off('update', onUpdate);
      ws?.close();
      awareness.destroy();
      ydoc.destroy();
      awarenessRef.current = null;
      setCursors([]);
    };
  }, [token, activeBoardId]);


  useEffect(() => {
    if (!aiJob || aiJob.status === 'completed' || aiJob.status === 'failed' || !token) return;
    const id = window.setInterval(async () => {
      try {
        const d = await apiFetch(`/ai-jobs/${aiJob.id}`); setAiJob(d.job);
        if (d.job.status === 'completed' || d.job.status === 'failed') { setAiBusy(false); showToast(d.job.status === 'completed' ? `AI ${d.job.job_type} ready` : (d.job.error || 'AI failed')); }
      } catch { setAiBusy(false); }
    }, 1500);
    return () => window.clearInterval(id);
  }, [aiJob, token]);

  const commitGraph = (nextNodes: CanvasNode[], nextEdges: CanvasEdge[], recordUndo = true) => {
    if (!canEdit || !ydocRef.current) return;
    if (recordUndo) { undoRef.current.push({ nodes: [...nodes], edges: [...edges] }); redoRef.current = []; }
    const ydoc = ydocRef.current;
    const prevNodeIds = new Set(nodes.map((n) => n.id));
    const nextNodeIds = new Set(nextNodes.map((n) => n.id));
    const prevEdgeIds = new Set(edges.map((e) => e.id));
    const nextEdgeIds = new Set(nextEdges.map((e) => e.id));
    ydoc.transact(() => {
      const yNodes = ydoc.getMap<CanvasNode>('nodes'); const yEdges = ydoc.getMap<CanvasEdge>('edges');
      prevNodeIds.forEach((id) => { if (!nextNodeIds.has(id)) yNodes.delete(id); });
      prevEdgeIds.forEach((id) => { if (!nextEdgeIds.has(id)) yEdges.delete(id); });
      nextNodes.forEach((n) => {
        const cur = yNodes.get(n.id);
        if (!cur || cur.x !== n.x || cur.y !== n.y || cur.label !== n.label || cur.color !== n.color || cur.kind !== n.kind) {
          yNodes.set(n.id, n);
        }
      });
      nextEdges.forEach((e) => {
        const cur = yEdges.get(e.id);
        if (!cur || cur.from !== e.from || cur.to !== e.to || cur.label !== e.label) {
          yEdges.set(e.id, e);
        }
      });
    }, 'local');
  };

  const handleCursorMove = (e: React.PointerEvent<HTMLElement>) => {
    const now = performance.now();
    if (now - lastCursorSentRef.current < 40) return;
    const el = canvasRef.current;
    const aw = awarenessRef.current;
    if (!el || !aw) return;
    lastCursorSentRef.current = now;
    const rect = el.getBoundingClientRect();
    aw.setLocalStateField('cursor', {
      x: Math.round((e.clientX - rect.left) / zoom),
      y: Math.round((e.clientY - rect.top) / zoom),
    });
  };

  const handleUndo = () => { const p = undoRef.current.pop(); if (!p) return; redoRef.current.push({ nodes: [...nodes], edges: [...edges] }); commitGraph(p.nodes, p.edges, false); };
  const handleRedo = () => { const n = redoRef.current.pop(); if (!n) return; undoRef.current.push({ nodes: [...nodes], edges: [...edges] }); commitGraph(n.nodes, n.edges, false); };

  const addNode = (kind: CanvasNode['kind']) => {
    if (!canEdit) return;
    const colors: Record<CanvasNode['kind'], string> = { sticky: '#fef08a', service: '#dbeafe', db: '#dcfce7', cache: '#fee2e2', queue: '#f3e8ff' };
    const labels: Record<CanvasNode['kind'], string> = { sticky: 'Note', service: 'API Gateway', db: 'Neon Postgres', cache: 'Redis Cloud', queue: 'BullMQ Queue' };
    const node: CanvasNode = { id: uid('n'), label: labels[kind], kind, x: 120 + ((nodes.length * 46) % 420), y: 110 + ((nodes.length * 38) % 280), color: colors[kind] };
    commitGraph([...nodes, node], edges); setSelectedNodeId(node.id);
  };

  const deleteSelectedNode = () => {
    if (!canEdit || !selectedNodeId) return;
    commitGraph(nodes.filter((n) => n.id !== selectedNodeId), edges.filter((e) => e.from !== selectedNodeId && e.to !== selectedNodeId));
    setSelectedNodeId(null);
  };

  const handleNodePointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (connectFromId && connectFromId !== node.id && canEdit) { commitGraph(nodes, [...edges, { id: uid('e'), from: connectFromId, to: node.id, label: 'calls' }]); setConnectFromId(null); return; }
    setSelectedNodeId(node.id); if (!canEdit) return;
    const rect = canvasRef.current?.getBoundingClientRect(); if (!rect) return;
    dragOffset.current = { dx: ((e.clientX - rect.left) / zoom) - node.x, dy: ((e.clientY - rect.top) / zoom) - node.y };
    setDraggingId(node.id);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent) => {
    if (!draggingId || !canEdit || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const target = nodes.find((n) => n.id === draggingId);
    if (target && ydocRef.current) {
      ydocRef.current.getMap<CanvasNode>('nodes').set(draggingId, {
        ...target,
        x: Math.max(16, Math.round(((e.clientX - rect.left) / zoom) - dragOffset.current.dx)),
        y: Math.max(16, Math.round(((e.clientY - rect.top) / zoom) - dragOffset.current.dy)),
      });
    }
  };

  const handleCanvasPointerUp = () => { if (draggingId) { undoRef.current.push({ nodes: [...nodes], edges: [...edges] }); setDraggingId(null); } };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authBusy) return;
    setAuthError(''); setAuthStatus(''); setAuthBusy(true);
    try {
      const data = await apiFetch(
        authMode === 'login' ? '/auth/login' : '/auth/register',
        { method: 'POST', body: JSON.stringify(authMode === 'login' ? { email, password } : { email, name: name || 'Engineer', password }) },
        (attempt) => setAuthStatus(`Waking Render server... retrying (${attempt}/5)`),
      );
      localStorage.setItem(TOKEN_KEY, data.token); setToken(data.token); setUser(data.user);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false); setAuthStatus('');
    }
  };

  const handleCreateBoard = async () => {
    if (!newBoardTitle.trim()) return;
    const data = await apiFetch('/boards', { method: 'POST', body: JSON.stringify({ title: newBoardTitle.trim() }) });
    setBoards((prev) => [data.board, ...prev]); setActiveBoardId(data.board.id); setNewBoardTitle(''); showToast('Board created');
  };

  const handleJoinShare = async () => {
    if (!shareJoinInput.trim()) return;
    const data = await apiFetch(`/boards/join/${shareJoinInput.trim()}`, { method: 'POST' });
    const list = await apiFetch('/boards'); setBoards(list.boards || []); setActiveBoardId(data.boardId); setShareJoinInput(''); showToast(`Joined as ${data.role}`);
  };

  const handleAddComment = async () => {
    if (!commentBody.trim() || !activeBoardId || !canComment) return;
    await apiFetch(`/boards/${activeBoardId}/comments`, { method: 'POST', body: JSON.stringify({ objectId: selectedNodeId || 'board', body: commentBody.trim() }) });
    const cRes = await apiFetch(`/boards/${activeBoardId}/comments`); setComments(cRes.comments || []); setCommentBody('');
  };

  const handleCreateVersion = async () => {
    if (!activeBoardId || !canEdit) return;
    await apiFetch(`/boards/${activeBoardId}/versions`, { method: 'POST', body: JSON.stringify({ label: versionLabel.trim() || 'Checkpoint' }) });
    const vRes = await apiFetch(`/boards/${activeBoardId}/versions`); setVersions(vRes.versions || []); setVersionLabel(''); showToast('Checkpoint saved');
  };

  const handleRunAiJob = async () => {
    if (!activeBoardId || !canEdit) return;
    setAiBusy(true);
    const data = await apiFetch(`/boards/${activeBoardId}/ai-jobs`, { method: 'POST', body: JSON.stringify({ jobType: aiType, prompt: aiPrompt, nodesText: nodes.map((n) => `${n.kind}:${n.label}`) }) });
    setAiJob({ id: data.jobId, job_type: aiType, status: 'queued', progress: 0, stage: 'Queued' });
  };

  const applyAiDiagramToCanvas = () => {
    const res = aiJob?.result; if (!res?.nodes?.length || !canEdit) return;
    const genNodes: CanvasNode[] = res.nodes.map((n, i) => ({
      id: n.id || uid('ai'), label: n.label,
      kind: n.kind === 'db' || n.kind === 'cache' || n.kind === 'queue' || n.kind === 'sticky' ? n.kind : 'service',
      x: 90 + (i % 3) * 240, y: 90 + Math.floor(i / 3) * 165, color: '#dbeafe',
    }));
    const valid = new Set(genNodes.map((n) => n.id));
    const genEdges: CanvasEdge[] = (res.edges || []).filter((e) => valid.has(e.from) && valid.has(e.to)).map((e, i) => ({ id: `ai_e_${i}`, from: e.from, to: e.to, label: e.label || 'sync' }));
    commitGraph([...nodes, ...genNodes], [...edges, ...genEdges]); showToast('Applied AI nodes');
  };

  const activeBoard = useMemo(() => boards.find((b) => b.id === activeBoardId) || null, [boards, activeBoardId]);
  const selectedNode = useMemo(() => nodes.find((n) => n.id === selectedNodeId) || null, [nodes, selectedNodeId]);

  const buildBoardSvg = () => {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const pad = 40;
    const minX = nodes.length ? Math.min(...nodes.map((n) => n.x)) - pad : 0;
    const minY = nodes.length ? Math.min(...nodes.map((n) => n.y)) - pad : 0;
    const maxX = nodes.length ? Math.max(...nodes.map((n) => n.x + 160)) + pad : 800;
    const maxY = nodes.length ? Math.max(...nodes.map((n) => n.y + 80)) + pad : 500;
    const w = Math.max(400, maxX - minX);
    const h = Math.max(300, maxY - minY);
    const lines = edges.map((e) => {
      const a = nodes.find((n) => n.id === e.from);
      const b = nodes.find((n) => n.id === e.to);
      if (!a || !b) return '';
      return `<line x1="${a.x - minX + 80}" y1="${a.y - minY + 32}" x2="${b.x - minX + 80}" y2="${b.y - minY + 32}" stroke="#64748b" stroke-width="2" />`;
    }).join('');
    const rects = nodes.map((n) => {
      const x = n.x - minX;
      const y = n.y - minY;
      return `<g transform="translate(${x},${y})"><rect width="160" height="68" rx="12" fill="${esc(n.color)}" stroke="#475569" stroke-width="1.5" /><text x="10" y="20" font-family="system-ui,sans-serif" font-size="10" font-weight="700" fill="#334155">${esc(n.kind.toUpperCase())}</text><text x="10" y="42" font-family="system-ui,sans-serif" font-size="12" font-weight="600" fill="#0f172a">${esc(n.label.slice(0, 22))}</text></g>`;
    }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#0f172a" />${lines}${rects}</svg>`;
  };

  const handleExport = (fmt: 'svg' | 'png' | 'pdf') => {
    const slug = (activeBoard?.title || 'mirro-board').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const svg = buildBoardSvg();
    if (fmt === 'svg') {
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
      const a = document.createElement('a'); a.href = url; a.download = `${slug}.svg`; a.click();
      URL.revokeObjectURL(url); showToast('Exported SVG');
      return;
    }
    if (fmt === 'png') {
      const img = new Image();
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
      img.onload = () => {
        const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
        const ctx = cv.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0);
          const a = document.createElement('a'); a.href = cv.toDataURL('image/png'); a.download = `${slug}.png`; a.click();
          showToast('Exported PNG');
        }
        URL.revokeObjectURL(url);
      };
      img.src = url;
      return;
    }
    const w = window.open('', '_blank', 'width=960,height=700');
    if (!w) { showToast('Allow popups to export PDF'); return; }
    w.document.write(`<!doctype html><html><head><title>${activeBoard?.title || 'Mirro Board'}</title><style>body{margin:0;background:#0f172a;display:flex;justify-content:center;align-items:center;min-height:100vh}svg{max-width:100%;height:auto}</style></head><body>${svg}<script>window.onload=function(){window.print();};</script></body></html>`);
    w.document.close();
    showToast('Opened PDF print dialog');
  };

  const applyTemplate = (tpl: 'retro' | 'journey') => {
    if (!canEdit) return;
    if (tpl === 'retro') {
      const tNodes: CanvasNode[] = [
        { id: uid('t'), kind: 'sticky', label: 'Went Well: CRDT Sync', x: 80, y: 90, color: '#dcfce7' },
        { id: uid('t'), kind: 'sticky', label: 'Went Well: Fast Deploy', x: 80, y: 190, color: '#dcfce7' },
        { id: uid('t'), kind: 'sticky', label: 'Improve: Cold Starts', x: 290, y: 90, color: '#fee2e2' },
        { id: uid('t'), kind: 'sticky', label: 'Improve: Load Tests', x: 290, y: 190, color: '#fee2e2' },
        { id: uid('t'), kind: 'sticky', label: 'Action: Add Caching', x: 500, y: 90, color: '#fef08a' },
        { id: uid('t'), kind: 'sticky', label: 'Action: Monitor RTT', x: 500, y: 190, color: '#fef08a' },
      ];
      commitGraph([...nodes, ...tNodes], edges);
      showToast('Added Retro template');
    } else {
      const ids = [uid('j'), uid('j'), uid('j'), uid('j')];
      const tNodes: CanvasNode[] = [
        { id: ids[0], kind: 'sticky', label: '1. Discover & Land', x: 70, y: 140, color: '#fef08a' },
        { id: ids[1], kind: 'service', label: '2. Sign Up & Auth', x: 280, y: 140, color: '#dbeafe' },
        { id: ids[2], kind: 'service', label: '3. Design on Canvas', x: 490, y: 140, color: '#dcfce7' },
        { id: ids[3], kind: 'queue', label: '4. AI Review & Share', x: 700, y: 140, color: '#f3e8ff' },
      ];
      const tEdges: CanvasEdge[] = [
        { id: uid('e'), from: ids[0], to: ids[1], label: 'next' },
        { id: uid('e'), from: ids[1], to: ids[2], label: 'next' },
        { id: uid('e'), from: ids[2], to: ids[3], label: 'next' },
      ];
      commitGraph([...nodes, ...tNodes], [...edges, ...tEdges]);
      showToast('Added User Journey template');
    }
    setMobilePanel('none');
  };
  const clampZoom = (z: number) => Math.min(1.75, Math.max(0.35, Number(z.toFixed(2))));
  const { worldW, worldH } = useMemo(() => {
    let maxW = 2000;
    let maxH = 1400;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.x + 360 > maxW) maxW = n.x + 360;
      if (n.y + 260 > maxH) maxH = n.y + 260;
    }
    return { worldW: maxW, worldH: maxH };
  }, [nodes]);

  const [vpBox, setVpBox] = useState({ left: 0, top: 0, width: 1600, height: 1000 });
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    let raf = 0;
    const syncBox = () => {
      raf = 0;
      setVpBox({ left: vp.scrollLeft, top: vp.scrollTop, width: vp.clientWidth || 1600, height: vp.clientHeight || 1000 });
    };
    const onScrollOrResize = () => { if (!raf) raf = requestAnimationFrame(syncBox); };
    syncBox();
    vp.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vp.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [token, user, activeBoardId]);

  const nodeById = useMemo(() => {
    const m = new Map<string, CanvasNode>();
    for (let i = 0; i < nodes.length; i++) m.set(nodes[i].id, nodes[i]);
    return m;
  }, [nodes]);

  const visibleNodes = useMemo(() => {
    if (nodes.length < 100) return nodes;
    const pad = 300;
    const minX = vpBox.left / zoom - pad;
    const minY = vpBox.top / zoom - pad;
    const maxX = (vpBox.left + vpBox.width) / zoom + pad;
    const maxY = (vpBox.top + vpBox.height) / zoom + pad;
    return nodes.filter((n) => n.id === selectedNodeId || n.id === draggingId || (n.x + 180 >= minX && n.x <= maxX && n.y + 100 >= minY && n.y <= maxY));
  }, [nodes, vpBox, zoom, selectedNodeId, draggingId]);

  const visibleEdges = useMemo(() => {
    const pad = 300;
    const minX = vpBox.left / zoom - pad;
    const minY = vpBox.top / zoom - pad;
    const maxX = (vpBox.left + vpBox.width) / zoom + pad;
    const maxY = (vpBox.top + vpBox.height) / zoom + pad;
    const cull = edges.length >= 100;
    const out: Array<{ id: string; x1: number; y1: number; x2: number; y2: number }> = [];
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const a = nodeById.get(e.from);
      const b = nodeById.get(e.to);
      if (!a || !b) continue;
      if (cull) {
        if (Math.max(a.x, b.x) + 160 < minX || Math.min(a.x, b.x) > maxX || Math.max(a.y, b.y) + 80 < minY || Math.min(a.y, b.y) > maxY) continue;
      }
      out.push({ id: e.id, x1: a.x + 80, y1: a.y + 32, x2: b.x + 80, y2: b.y + 32 });
    }
    return out;
  }, [edges, nodeById, vpBox, zoom]);
  const handleFitView = () => {
    const vp = viewportRef.current;
    if (!vp || nodes.length === 0) { setZoom(1); return; }
    const minX = Math.min(...nodes.map((n) => n.x));
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + 160));
    const maxY = Math.max(...nodes.map((n) => n.y + 80));
    const pad = 48;
    const nextZoom = clampZoom(Math.min(1, vp.clientWidth / Math.max(200, maxX - minX + pad * 2), vp.clientHeight / Math.max(200, maxY - minY + pad * 2)));
    setZoom(nextZoom);
    requestAnimationFrame(() => vp.scrollTo({ left: Math.max(0, (minX - pad) * nextZoom), top: Math.max(0, (minY - pad) * nextZoom), behavior: 'smooth' }));
  };

  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom((z) => clampZoom(z + (e.deltaY < 0 ? 0.1 : -0.1)));
      }
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [token, user]);

  if (!token || !user) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <form onSubmit={handleAuthSubmit} className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 shadow-xl">
          <div className="flex items-center justify-between">
            <div><h1 className="text-2xl font-bold tracking-tight">Mirro</h1><p className="text-xs text-slate-400">Real-Time System Design Whiteboard</p></div>
            <div className="flex gap-1 rounded-lg bg-slate-800 p-1 text-xs">
              <button type="button" onClick={() => setAuthMode('login')} className={`px-2.5 py-1 rounded-md ${authMode === 'login' ? 'bg-indigo-600 text-white' : 'text-slate-300'}`}>Login</button>
              <button type="button" onClick={() => setAuthMode('register')} className={`px-2.5 py-1 rounded-md ${authMode === 'register' ? 'bg-indigo-600 text-white' : 'text-slate-300'}`}>Register</button>
            </div>
          </div>
          {authMode === 'register' && <input type="text" placeholder="Full name" value={name} onChange={(e) => setName(e.target.value)} className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm" required />}
          <input type="email" placeholder="Email address" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm" required />
          <input type="password" placeholder="Password (min 6 chars)" value={password} onChange={(e) => setPassword(e.target.value)} className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm" required />
          {authStatus && <p className="text-xs text-amber-400">{authStatus}</p>}
          {authError && <p className="text-xs text-rose-400">{authError}</p>}
          <button type="submit" disabled={authBusy} className="w-full rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed py-2 text-sm font-medium">{authBusy ? (authStatus ? 'Waking server...' : 'Signing in...') : (authMode === 'login' ? 'Sign In' : 'Create Account')}</button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-[100dvh] w-screen overflow-hidden flex flex-col bg-slate-950 text-slate-100">
      <header className="h-14 border-b border-slate-800 bg-slate-900 px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-3">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <button type="button" onClick={() => setMobilePanel((p) => (p === 'tools' ? 'none' : 'tools'))} className={`lg:hidden p-1.5 rounded-md border ${mobilePanel === 'tools' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-800 border-slate-700 text-slate-200'}`} title="Toggle tools"><FolderKanban className="w-4 h-4" /></button>
          <span className="font-bold text-indigo-400 tracking-tight">MIRRO</span>
          <select value={activeBoardId} onChange={(e) => setActiveBoardId(e.target.value)} className="rounded-md bg-slate-800 border border-slate-700 px-2 sm:px-2.5 py-1 text-sm max-w-[115px] sm:max-w-[220px]">
            {boards.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
          </select>
          <span className="hidden sm:inline-block text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300 uppercase">{boardRole}</span>
        </div>
        <div className="hidden md:flex items-center gap-3 text-xs bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5">
          <span className="flex items-center gap-1.5"><Activity className="w-3.5 h-3.5 text-emerald-400" />WS: <strong className={wsStatus === 'connected' ? 'text-emerald-400' : 'text-amber-400'}>{wsStatus}</strong></span>
          <span className="text-slate-600">|</span><span>RTT: {rttMs !== null ? `${rttMs}ms` : '--'}</span>
          <span className="text-slate-600">|</span><span>Nodes: {nodes.length} &middot; Edges: {edges.length}</span>
        </div>
        <div className="flex items-center gap-1.5 sm:gap-2">
          {activeBoard && <button onClick={() => { navigator.clipboard?.writeText(activeBoard.share_token || ''); showToast('Share token copied'); }} className="flex items-center gap-1 text-xs bg-slate-800 hover:bg-slate-700 px-2 sm:px-2.5 py-1.5 rounded-md"><Share2 className="w-3.5 h-3.5" /><span className="hidden sm:inline"> Share</span></button>}
          <button type="button" onClick={() => setMobilePanel((p) => (p === 'right' ? 'none' : 'right'))} className={`lg:hidden flex items-center gap-1 text-xs px-2 py-1.5 rounded-md border ${mobilePanel === 'right' ? 'bg-indigo-600 border-indigo-500 text-white' : 'bg-slate-800 border-slate-700 text-slate-200'}`} title="Toggle AI and Notes"><Bot className="w-3.5 h-3.5" /><span className="hidden xs:inline">AI</span></button>
          <span className="text-xs text-slate-300 hidden sm:inline">{user.name}</span>
          <button onClick={() => { localStorage.removeItem(TOKEN_KEY); setToken(''); setUser(null); }} className="p-1.5 rounded-md hover:bg-slate-800 text-slate-400" title="Sign out"><LogOut className="w-4 h-4" /></button>
        </div>
      </header>
      <div className="flex-1 flex min-h-0 relative">
        {mobilePanel !== 'none' && <div onClick={() => setMobilePanel('none')} className="fixed inset-0 top-14 bg-slate-950/60 z-20 lg:hidden" />}
        <aside className={`${mobilePanel === 'tools' ? 'flex fixed inset-y-0 top-14 left-0 z-30 shadow-2xl bg-slate-900' : 'hidden'} lg:static lg:flex lg:z-auto lg:shadow-none w-64 lg:w-60 border-r border-slate-800 lg:bg-slate-900/70 p-3 flex-col gap-4 overflow-y-auto`}>
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-400 flex items-center gap-1.5"><FolderKanban className="w-3.5 h-3.5" /> New Board</div>
            <div className="flex gap-1.5">
              <input value={newBoardTitle} onChange={(e) => setNewBoardTitle(e.target.value)} placeholder="Board title" className="flex-1 min-w-0 rounded bg-slate-950 border border-slate-700 px-2 py-1 text-xs" />
              <button onClick={handleCreateBoard} className="p-1.5 rounded bg-indigo-600 hover:bg-indigo-500"><Plus className="w-3.5 h-3.5" /></button>
            </div>
            <div className="flex gap-1.5">
              <input value={shareJoinInput} onChange={(e) => setShareJoinInput(e.target.value)} placeholder="Join share token" className="flex-1 min-w-0 rounded bg-slate-950 border border-slate-700 px-2 py-1 text-xs" />
              <button onClick={handleJoinShare} className="px-2 rounded bg-slate-800 hover:bg-slate-700 text-xs">Join</button>
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-slate-400">Canvas Blocks</div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              {(['sticky', 'service', 'db', 'cache', 'queue'] as const).map((kind) => (
                <button key={kind} disabled={!canEdit} onClick={() => { addNode(kind); setMobilePanel('none'); }} className="rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-2 py-1.5 text-left capitalize">+ {kind}</button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-slate-400">Templates</div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <button type="button" disabled={!canEdit} onClick={() => applyTemplate('retro')} className="rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-2 py-1.5 text-left">Retro</button>
              <button type="button" disabled={!canEdit} onClick={() => applyTemplate('journey')} className="rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-2 py-1.5 text-left">User Journey</button>
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-slate-400">Export</div>
            <div className="grid grid-cols-3 gap-1.5 text-xs">
              <button type="button" onClick={() => handleExport('png')} className="rounded bg-slate-800 hover:bg-slate-700 py-1.5 text-center">PNG</button>
              <button type="button" onClick={() => handleExport('svg')} className="rounded bg-slate-800 hover:bg-slate-700 py-1.5 text-center">SVG</button>
              <button type="button" onClick={() => handleExport('pdf')} className="rounded bg-slate-800 hover:bg-slate-700 py-1.5 text-center">PDF</button>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button onClick={handleUndo} disabled={!canEdit} className="flex-1 flex items-center justify-center gap-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 py-1.5 text-xs"><Undo2 className="w-3.5 h-3.5" /> Undo</button>
            <button onClick={handleRedo} disabled={!canEdit} className="flex-1 flex items-center justify-center gap-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 py-1.5 text-xs"><Redo2 className="w-3.5 h-3.5" /> Redo</button>
            <button onClick={deleteSelectedNode} disabled={!canEdit || !selectedNodeId} className="p-1.5 rounded bg-rose-950 hover:bg-rose-900 text-rose-300 disabled:opacity-40" title="Delete selected"><Trash2 className="w-3.5 h-3.5" /></button>
          </div>
          {selectedNode && (
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5 space-y-2 text-xs">
              <div className="font-semibold text-slate-300">Selected Node</div>
              <input disabled={!canEdit} value={selectedNode.label} onChange={(e) => commitGraph(nodes.map((n) => (n.id === selectedNode.id ? { ...n, label: e.target.value } : n)), edges, false)} className="w-full rounded bg-slate-900 border border-slate-700 px-2 py-1" />
              <button onClick={() => setConnectFromId(connectFromId === selectedNode.id ? null : selectedNode.id)} className={`w-full rounded py-1 ${connectFromId === selectedNode.id ? 'bg-amber-600 text-white' : 'bg-slate-800 hover:bg-slate-700'}`}>
                {connectFromId === selectedNode.id ? 'Click target node...' : 'Connect edge'}
              </button>
            </div>
          )}
        </aside>
        <div className="flex-1 relative min-w-0 min-h-0 flex flex-col">
          <div className="md:hidden absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5 text-[11px] bg-slate-900/90 border border-slate-800 rounded-md px-2 py-1 pointer-events-none">
            <Activity className="w-3 h-3 text-emerald-400" />
            <strong className={wsStatus === 'connected' ? 'text-emerald-400' : 'text-amber-400'}>{wsStatus}</strong>
          </div>
          <main ref={viewportRef} onPointerMove={(e) => { handleCanvasPointerMove(e); handleCursorMove(e); }} onPointerUp={handleCanvasPointerUp} onPointerCancel={handleCanvasPointerUp} className={`flex-1 relative overflow-auto select-none ${draggingId ? 'touch-none' : ''} bg-[radial-gradient(#1e293b_1px,transparent_1px)] [background-size:20px_20px]`}>
            <div style={{ width: Math.round(worldW * zoom), height: Math.round(worldH * zoom), position: 'relative' }}>
              <div ref={canvasRef} style={{ width: worldW, height: worldH, transform: `scale(${zoom})`, transformOrigin: '0 0' }} className="relative">
                <svg className="absolute inset-0 w-full h-full pointer-events-none">
                  {visibleEdges.map((e) => (
                    <line key={e.id} x1={e.x1} y1={e.y1} x2={e.x2} y2={e.y2} stroke="#64748b" strokeWidth={2} />
                  ))}
                </svg>
                {visibleNodes.map((node) => (
                  <div key={node.id} onPointerDown={(e) => handleNodePointerDown(e, node)} style={{ transform: `translate(${node.x}px, ${node.y}px)`, backgroundColor: node.color }} className={`absolute top-0 left-0 w-40 min-h-[64px] rounded-xl p-2.5 text-slate-900 shadow-lg cursor-grab active:cursor-grabbing touch-none select-none border-2 ${selectedNodeId === node.id ? 'border-indigo-500' : 'border-transparent'}`}>
                    <div className="text-[10px] font-bold uppercase opacity-70">{node.kind}</div>
                    <div className="text-xs font-semibold break-words">{node.label}</div>
                  </div>
                ))}
                {cursors.map((c) => (
                  <div key={c.clientId} style={{ transform: `translate(${c.x}px, ${c.y}px)` }} className="absolute top-0 left-0 pointer-events-none z-20 transition-transform duration-75">
                    <div className="w-2.5 h-2.5 rounded-full border-2 border-white shadow" style={{ backgroundColor: c.color }} />
                    <div className="mt-0.5 ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold text-white whitespace-nowrap shadow" style={{ backgroundColor: c.color }}>{c.name}</div>
                  </div>
                ))}
              </div>
            </div>
          </main>
          <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-lg bg-slate-900/95 border border-slate-700 p-1 text-xs shadow-lg">
            <button type="button" onClick={() => setZoom((z) => clampZoom(z - 0.15))} className="px-2 py-1 rounded hover:bg-slate-800 text-slate-200 font-bold" title="Zoom out">-</button>
            <button type="button" onClick={() => setZoom(1)} className="px-2 py-1 rounded hover:bg-slate-800 text-slate-300 min-w-[46px] text-center" title="Reset zoom">{Math.round(zoom * 100)}%</button>
            <button type="button" onClick={() => setZoom((z) => clampZoom(z + 0.15))} className="px-2 py-1 rounded hover:bg-slate-800 text-slate-200 font-bold" title="Zoom in">+</button>
            <button type="button" onClick={handleFitView} className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-indigo-300 font-medium" title="Fit diagram to screen">Fit</button>
          </div>
          {toast && <div className="fixed bottom-14 left-1/2 -translate-x-1/2 z-20 rounded-lg bg-slate-800 border border-slate-700 px-4 py-2 text-xs text-slate-100 shadow-lg flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-emerald-400" />{toast}</div>}
        </div>
        <aside className={`${mobilePanel === 'right' ? 'flex fixed inset-y-0 top-14 right-0 z-30 shadow-2xl bg-slate-900' : 'hidden'} lg:static lg:flex lg:z-auto lg:shadow-none w-[min(20rem,88vw)] lg:w-80 border-l border-slate-800 lg:bg-slate-900/70 flex-col`}>
          <div className="grid grid-cols-3 border-b border-slate-800 text-xs">
            <button onClick={() => setTab('ai')} className={`py-2.5 flex items-center justify-center gap-1 ${tab === 'ai' ? 'bg-slate-800 text-indigo-400 font-semibold' : 'text-slate-400'}`}><Bot className="w-3.5 h-3.5" /> AI</button>
            <button onClick={() => setTab('comments')} className={`py-2.5 flex items-center justify-center gap-1 ${tab === 'comments' ? 'bg-slate-800 text-indigo-400 font-semibold' : 'text-slate-400'}`}><MessageSquare className="w-3.5 h-3.5" /> Notes ({comments.length})</button>
            <button onClick={() => setTab('versions')} className={`py-2.5 flex items-center justify-center gap-1 ${tab === 'versions' ? 'bg-slate-800 text-indigo-400 font-semibold' : 'text-slate-400'}`}><History className="w-3.5 h-3.5" /> History</button>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
            {tab === 'ai' && (
              <>
                <div className="flex gap-1.5">
                  <select value={aiType} onChange={(e) => setAiType(e.target.value as typeof aiType)} className="flex-1 rounded bg-slate-950 border border-slate-700 px-2 py-1.5">
                    <option value="critique">System Design Critique</option><option value="diagram">Generate Diagram</option>
                    <option value="cluster">Cluster Notes</option><option value="summary">Executive Summary</option>
                  </select>
                  <button disabled={aiBusy || !canEdit} onClick={handleRunAiJob} className="px-3 rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 flex items-center gap-1 font-medium"><Sparkles className="w-3.5 h-3.5" /> Run</button>
                </div>
                <textarea rows={3} value={aiPrompt} onChange={(e) => setAiPrompt(e.target.value)} className="w-full rounded bg-slate-950 border border-slate-700 p-2" />
                {aiJob && (
                  <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
                    <div className="flex items-center justify-between"><span className="font-semibold uppercase text-indigo-300">{aiJob.status} ({aiJob.progress}%)</span><span className="text-slate-400">{aiJob.stage}</span></div>
                    {aiJob.result?.summary && <p className="text-slate-200 leading-relaxed">{aiJob.result.summary}</p>}
                    {aiJob.result?.findings?.map((f, i) => <div key={i} className="rounded bg-slate-900 p-2 border border-slate-800"><div className="font-semibold text-amber-300 uppercase">{f.severity} · {f.area}</div><div className="text-slate-300 mt-0.5">{f.recommendation}</div></div>)}
                    {aiJob.result?.nodes?.length ? <button onClick={applyAiDiagramToCanvas} className="w-full rounded bg-emerald-600 hover:bg-emerald-500 py-1.5 font-medium">Apply {aiJob.result.nodes.length} AI Nodes to Canvas</button> : null}
                  </div>
                )}
              </>
            )}
            {tab === 'comments' && (
              <>
                <div className="flex gap-1.5">
                  <input disabled={!canComment} value={commentBody} onChange={(e) => setCommentBody(e.target.value)} placeholder="Add note or @mention..." className="flex-1 rounded bg-slate-950 border border-slate-700 px-2 py-1.5" />
                  <button disabled={!canComment} onClick={handleAddComment} className="px-3 rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40">Post</button>
                </div>
                <div className="space-y-2">{comments.map((c) => <div key={c.id} className="rounded bg-slate-950 border border-slate-800 p-2.5"><div className="flex items-center justify-between text-[11px] text-slate-400"><span className="font-semibold text-slate-200">{c.author_name}</span><span>{c.object_id}</span></div><p className="mt-1 text-slate-200">{c.body}</p></div>)}</div>
              </>
            )}
            {tab === 'versions' && (
              <>
                <div className="flex gap-1.5">
                  <input disabled={!canEdit} value={versionLabel} onChange={(e) => setVersionLabel(e.target.value)} placeholder="Checkpoint label" className="flex-1 rounded bg-slate-950 border border-slate-700 px-2 py-1.5" />
                  <button disabled={!canEdit} onClick={handleCreateVersion} className="px-3 rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40">Save</button>
                </div>
                <div className="space-y-1.5">{versions.map((v) => <div key={v.id} className="rounded bg-slate-950 border border-slate-800 p-2 flex items-center justify-between"><span className="font-medium text-slate-200">{v.label}</span><span className="text-[11px] text-slate-500">#{v.id}</span></div>)}</div>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
