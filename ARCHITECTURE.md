# Mirro — System Architecture

## 1. High-Level Diagram

```text
Browser (React + TypeScript + Vite + Yjs)
   │  HTTPS (REST) & WSS (Yjs binary sync)
   ▼
┌─────────────────────────────────┐
│      mirro-gateway (Render)     │  Single entry point, CORS, HTTP proxy,
└───────┬──────────────────┬──────┘  WebSocket routing across sync nodes
        │ /auth, /boards   │ /ws?boardId=...&token=...
        ▼                  ▼
┌──────────────┐   ┌───────────────────────────────┐
│  mirro-api   │   │  mirro-sync-1 & mirro-sync-2  │◄──► Redis Cloud Pub/Sub
│ (JWT + REST) │   │ (Yjs CRDT + y-protocols/lib0) │     (Cross-node broadcasts)
└──────┬───────┘   └──────────────┬────────────────┘
       │ BullMQ Job Queue         │ Snapshot + Update Compaction
       ▼                          ▼
┌──────────────────┐     ┌───────────────────────┐
│ mirro-ai-worker  │     │     Neon Postgres     │
│  (Groq LLM API)  │     │ (Users, Workspaces,   │
└──────────────────┘     │  Boards, RBAC, Yjs,   │
                         │  Comments, Versions,  │
                         │  Notifications, Jobs) │
                         └───────────────────────┘
```

## 2. Data Model (PostgreSQL)

- **`users`**: User accounts (`id`, `email`, bcrypt `password_hash`, `name`, `avatar_color`).
- **`workspaces` & `boards`**: Workspace grouping, board metadata (`title`, `share_token`, `share_role`), and role-based access (`owner`, `editor`, `commenter`, `viewer`).
- **Yjs Persistence (updates & snapshots)**: Binary CRDT document updates stored per board with periodic snapshot compaction (`COMPACTION_THRESHOLD`) to keep board reload latency low.
- **`versions`**: Saved named checkpoints (`POST /boards/:id/versions`, `GET /boards/:id/versions`).
- **`comments`**: Board and object-anchored discussion notes with resolution state (`PATCH /comments/:commentId/resolve`).
- **`notifications`**: Activity alerts and read state tracking (`GET /notifications`, `POST /notifications/read`).
- **`ai_jobs`**: Async LLM job tracking (`job_type`, `status`, `progress`, `stage`, JSON `result`, `error`) executed via BullMQ on Redis.

## 3. Key Architectural Trade-Offs

- **CRDT (Yjs) vs. Operational Transformation (OT):** Yjs CRDTs merge concurrent edits deterministically without a centralized lock server and recover cleanly from brief disconnects, trading off periodic binary snapshot compaction overhead.
- **Horizontally Scaled Sync Nodes + Redis Pub/Sub vs. Sticky Sessions:** Running two sync instances (`mirro-sync-1`, `mirro-sync-2`) bridged over Redis Pub/Sub lets users connected to different nodes collaborate on the same board in real time without sticky load-balancer sessions.
- **Asynchronous BullMQ AI Worker vs. Synchronous HTTP LLM Calls:** Offloading Groq API calls to `mirro-ai-worker` via Redis/BullMQ keeps API responses fast and prevents gateway timeouts, trading synchronous responses for lightweight job status polling (`GET /ai-jobs/:jobId`).
- **Co-Located Free-Tier Cloud (`singapore` / `ap-southeast-1`) & Cold Starts:** Co-locating Render services, Neon Postgres, and Redis Cloud yields ~1ms WebSocket RTT once warm. To mitigate Render's 15-minute free-tier sleep window, the frontend fires a silent `/health` warm-up ping on load and automatically retries transient `502`/`503`/`504` responses during login.
