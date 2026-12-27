# 1) Safety check: confirm .env.example exists and no real .env is tracked or in git history
Write-Host "=== Repo Safety Check ===" -ForegroundColor Cyan
Write-Host ".env.example exists:" (Test-Path ".env.example")
Write-Host "Tracked .env files:" ((git ls-files | Select-String '(^|/)(\.env)$') -join ", ")
Write-Host "Git history .env hits:" ((git log --all --full-history --name-only --pretty=format: -- "**/.env" ".env" | Where-Object { $_ }) -join ", ")

# 2) Create ARCHITECTURE.md if missing
if (-not (Test-Path "ARCHITECTURE.md")) {
@'
# Mirro — System Architecture

## 1. High-Level Diagram

```text
Browser (React + TypeScript + Vite + Yjs)
   │  HTTPS (REST) & WSS (Yjs binary sync)
   ▼
┌─────────────────────────────────┐
│      mirro-gateway (Render)     │  Single entry point, CORS, HTTP proxy,
└───────┬──────────────────┬──────┘  WebSocket round-robin routing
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
│  (Groq LLM API)  │     │ (Users, Boards, RBAC, │
└──────────────────┘     │  Yjs State, Comments, │
                         │  Versions, AI Jobs)   │
                         └───────────────────────┘