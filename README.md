# Mirro — Real-Time Collaborative System Design Whiteboard

Mirro is a distributed, real-time collaborative whiteboard built for designing and reviewing software architectures. Multiple users can edit the same canvas simultaneously with conflict-free CRDT synchronization, save versioned snapshots, leave design notes, and trigger asynchronous AI system design critiques.

## Live Deployment

- **Frontend (Vercel):** https://mirro-self.vercel.app
- **API Gateway Health (Render):** https://mirro-gateway.onrender.com/health
- **Repository:** https://github.com/Aakankshakasture/mirro

> **Note for Evaluators (Render Free Tier Cold Starts):** Backend microservices are hosted on Render's free tier (`singapore` region) and automatically spin down after 15 minutes of inactivity. If the first login, WebSocket connection, or AI job takes ~30–50 seconds (or returns a temporary `502`), please wait a moment and refresh once the instances wake up. Visiting `/health` pre-warms the Gateway and API.

---

## Architecture Overview

Mirro uses a multi-service architecture deployed across **Vercel** (frontend CDN), **Render** (5 Node.js/TypeScript services), **Neon Postgres**, **Redis Cloud**, and **Groq**—all co-located in `ap-southeast-1` / `singapore` for low latency.

```text
Browser (React + Vite + Yjs)
        │
        ▼ HTTPS / WSS
┌───────────────────────────┐
│   mirro-gateway (Render)  │  HTTP proxy + WebSocket router
└──────┬──────────────┬─────┘
       │ /api         │ /ws (Yjs binary protocol)
       ▼              ▼
┌─────────────┐  ┌──────────────────────────┐
│  mirro-api  │  │ mirro-sync-1 / sync-2    │◄──► Redis Cloud Pub/Sub
└──────┬──────┘  └────────────┬─────────────┘     (Cross-node CRDT sync)
       │                      │
       │ BullMQ Queue         │ Yjs Snapshot + Update Compaction
       ▼                      ▼
┌─────────────────┐    ┌──────────────────┐
│ mirro-ai-worker │    │   Neon Postgres  │
│  (Groq LLM API) │    │  (Boards, Notes, │
└─────────────────┘    │  Versions, Yjs)  │
                       └──────────────────┘