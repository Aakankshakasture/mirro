import http from 'http';
﻿import path from 'path';
import { Worker, Job } from 'bullmq';
import Redis from 'ioredis';
import { Pool } from 'pg';
import OpenAI from 'openai';
import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const DATABASE_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const PRIMARY_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
const FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || 'qwen/qwen3.8-27b';

if (!DATABASE_URL) throw new Error('Missing DATABASE_URL in .env');
if (!REDIS_URL) throw new Error('Missing REDIS_URL in .env');
if (!GROQ_API_KEY) throw new Error('Missing GROQ_API_KEY in .env');

const pgPool = new Pool({
  connectionString: DATABASE_URL.replace('&channel_binding=require', ''),
  ssl: { rejectUnauthorized: false },
});

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });

const groq = new OpenAI({
  apiKey: GROQ_API_KEY,
  baseURL: 'https://api.groq.com/openai/v1',
});

interface AiJobPayload {
  jobId: string;
  boardId: string;
  userId: string;
  jobType: 'cluster' | 'diagram' | 'summary' | 'critique';
  prompt: string;
  nodesText: string[];
}

const ResultSchema = z.object({
  title: z.string(),
  summary: z.string(),
  clusters: z
    .array(
      z.object({
        label: z.string(),
        items: z.array(z.string()),
      })
    )
    .optional(),
  nodes: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        kind: z.string(),
      })
    )
    .optional(),
  edges: z
    .array(
      z.object({
        from: z.string(),
        to: z.string(),
        label: z.string().optional(),
      })
    )
    .optional(),
  findings: z
    .array(
      z.object({
        severity: z.enum(['low', 'medium', 'high']),
        area: z.string(),
        recommendation: z.string(),
      })
    )
    .optional(),
});

async function updateJobStatus(
  jobId: string,
  status: 'queued' | 'processing' | 'completed' | 'failed',
  progress: number,
  stage: string,
  result?: unknown,
  error?: string
): Promise<void> {
  await pgPool.query(
    `UPDATE ai_jobs
     SET status = $2,
         progress = $3,
         stage = $4,
         result = COALESCE($5::jsonb, result),
         error = $6,
         updated_at = NOW()
     WHERE id = $1`,
    [jobId, status, progress, stage, result ? JSON.stringify(result) : null, error ?? null]
  );
}

async function callGroqJson(systemPrompt: string, userPrompt: string) {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  try {
    const resp = await groq.chat.completions.create({
      model: PRIMARY_MODEL,
      messages,
      temperature: 0.2,
      response_format: { type: 'json_object' },
    });
    return JSON.parse(resp.choices[0]?.message?.content || '{}');
  } catch {
    const fallbackResp = await groq.chat.completions.create({
      model: FALLBACK_MODEL,
      messages,
      temperature: 0.2,
      response_format: { type: 'json_object' },
    });
    return JSON.parse(fallbackResp.choices[0]?.message?.content || '{}');
  }
}

const worker = new Worker<AiJobPayload>(
  'mirro-ai-jobs',
  async (job: Job<AiJobPayload>) => {
    const { jobId, jobType, prompt, nodesText } = job.data;

    await updateJobStatus(jobId, 'processing', 15, 'Hydrating board context');
    await job.updateProgress(15);

    const systemPrompt = [
      'You are Mirro AI Facilitator, a staff-level system design and whiteboard copilot.',
      'Return strictly valid JSON matching this schema:',
      '{ "title": string, "summary": string, "clusters": [{"label": string, "items": [string]}], "nodes": [{"id": string, "label": string, "kind": string}], "edges": [{"from": string, "to": string, "label": string}], "findings": [{"severity": "low"|"medium"|"high", "area": string, "recommendation": string}] }',
    ].join('\n');

    const userPrompt = [
      `Job Type: ${jobType}`,
      `Prompt: ${prompt || 'Analyze the current whiteboard'}`,
      `Canvas Items: ${nodesText.length ? nodesText.join(' | ') : '(none provided)'}`,
    ].join('\n');

    await updateJobStatus(jobId, 'processing', 55, `Running ${jobType} via Groq`);
    await job.updateProgress(55);

    const raw = await callGroqJson(systemPrompt, userPrompt);
    const parsed = ResultSchema.safeParse(raw);
    const finalResult = parsed.success
      ? parsed.data
      : {
          title: `AI ${jobType}`,
          summary: typeof raw?.summary === 'string' ? raw.summary : 'Completed with raw output.',
          raw,
        };

    await updateJobStatus(jobId, 'processing', 90, 'Saving structured result');
    await job.updateProgress(90);

    await updateJobStatus(jobId, 'completed', 100, 'Completed', finalResult);
    return finalResult;
  },
  { connection: redis, concurrency: 2 }
);

worker.on('failed', async (job, err) => {
  if (!job) return;
  console.error(`[ai-worker] Job ${job.data.jobId} failed:`, err);
  await updateJobStatus(job.data.jobId, 'failed', 100, 'Failed', undefined, err.message);
});

worker.on('ready', () => {
  console.log(`[ai-worker] Ready (primary=${PRIMARY_MODEL}, fallback=${FALLBACK_MODEL})`);
});

const WORKER_PORT = Number(process.env.PORT || 4004);
http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, service: 'ai-worker' }));
}).listen(WORKER_PORT, () => {
  console.log('[ai-worker] Health server listening on :' + WORKER_PORT);
});
