# Mirro — Real-Time Collaborative System Design Whiteboard

Mirro is a distributed, real-time collaborative whiteboard for designing and reviewing software architectures. Multiple users can edit the same canvas simultaneously via conflict-free CRDT sync, manage board access with share tokens, leave design notes, save version checkpoints, and run asynchronous AI system design reviews.

## Live Deployment

- **Frontend (Vercel):** https://mirro-self.vercel.app
- **API Gateway Health (Render):** https://mirro-gateway.onrender.com/health
- **Architecture Details:** [ARCHITECTURE.md](./ARCHITECTURE.md)

> **Note for Evaluators (Render Free-Tier Cold Starts):** Backend microservices run on Render's free tier (`singapore` region) and spin down after 15 minutes of inactivity. The login screen automatically warms `/health` and retries transient `502` responses while instances boot (~30–50 seconds on a cold start).

---

## Test Login (For Evaluators)

- **URL:** https://mirro-self.vercel.app
- **Email:** `demo@mirro.app`
- **Password:** `MirroDemo123!`
- *(You can also create a new account directly via the **Register** tab.)*

---

## Setup & Local Development

1. **Clone the repository:**
   ```bash
   git clone [https://github.com/Aakankshakasture/mirro.git](https://github.com/Aakankshakasture/mirro.git)
   cd mirro
   ```

2. **Configure environment variables (`.env.example`):**
   Copy `.env.example` to `.env` in the repository root and set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, and `GROQ_API_KEY`.

3. **Initialize the PostgreSQL database:**
   Run the SQL schema files in `database/` against your Postgres instance.

4. **Install dependencies and run locally:**
   Install dependencies in `frontend/` and each microservice under `services/` (`api`, `sync`, `ai-worker`, `gateway`), start the backend services, and run `npm run dev` in `frontend/`.

5. **Cloud Blueprint:**
   Backend deployment is defined in `render.yaml` using a shared `mirro-shared` environment group; `frontend/` deploys to Vercel with `VITE_API_URL` pointing to `mirro-gateway`.

---

## Feature Status

- [x] JWT authentication (`/auth/register`, `/auth/login`, `/auth/me`) with cold-start auto-wake and retry
- [x] Horizontally scaled real-time Yjs CRDT sync (`mirro-sync-1` + `mirro-sync-2` over Redis Cloud Pub/Sub)
- [x] Interactive system design canvas (Sticky, Service, DB, Cache, Queue blocks, edges, Undo/Redo, zoom/Fit, responsive mobile drawers)
- [x] Workspaces, board CRUD, and role-based sharing (`/boards/join/:shareToken`)
- [x] Persistent Notes/Comments (`/boards/:id/comments`, `/comments/:commentId/resolve`) and Version History (`/boards/:id/versions`)
- [x] Notifications (`/notifications`, `/notifications/read`)
- [x] Asynchronous AI jobs (`/boards/:id/ai-jobs`, `/ai-jobs/:jobId`) for Critique, Diagram Generation, Note Clustering, and Executive Summary via BullMQ + Groq
- [ ] Live multi-user cursor awareness and PNG/SVG export (planned next)

---

## AI Usage Log

- **Tools used:** Gemini (architecture review, Render/Vercel multi-service deployment debugging, cold-start auto-retry, responsive drawer/zoom UX patches, and documentation drafting).
- **Human verification:** All cloud configurations (Neon Postgres, Redis Cloud, Groq, Render, Vercel), local TypeScript/Vite builds, and live production end-to-end tests (multi-tab CRDT sync, persistence across reloads, AI worker completion, mobile and Incognito checks) were executed and verified directly by the author.
