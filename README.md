# Notion AI Chat Assistant

A Next.js web app that lets NavGurukul team members ask questions about the organisation's Notion workspace in plain language. Notion pages are synced into PostgreSQL (with `pgvector`). Each question is answered either directly from structured data (SQL) or by retrieving relevant page chunks and asking OpenAI to answer from them (RAG). Answers stream back into a chat UI.

## ✨ Features

- **Google sign-in, NavGurukul only**: Sign-in uses NextAuth with Google. Only `@navgurukul.org` accounts get in, or the domain set in `ALLOWED_EMAIL_DOMAIN`.
- **Two answer paths**:
  - **SQL path**: Answers structured questions directly from the database, such as who owns a project, team rosters, recent activity and starter prompts.
  - **RAG path**: Answers open questions with hybrid (vector + full-text) search, MMR diversity and an evidence gate, then OpenAI writes an answer from the retrieved context.
- **Conversation-aware**: Follow-up questions are rewritten using the chat history ("who owns it?"). An LLM intent classifier picks the answer path, and clarification and correction handling cover vague or corrected questions.
- **Chat history**: Chats are saved per user. You can rename and delete them, regenerate a single response, rate responses, and see timestamps.
- **Chat sharing**: Read-only share links that any signed-in NavGurukul user can open. You can reshare or stop sharing at any time. See [docs/chat-sharing.md](docs/chat-sharing.md).
- **Notion sync**: Syncs run incrementally and in the background (every 4 hours by default). There is also a cron endpoint and a manual sync for knowledge-base managers.
- **Cost report** (admins only): `/cost-report` shows LLM usage and compute cost.
- **Light and dark themes**, a responsive mobile layout and accessible modals.
- **Usage limits**: Each user is rate-limited per minute, and LLM generations have a daily cap per user and for the whole app.

## 🏗 How it works

```
Notion ──sync──▶ chunk + embed ──▶ PostgreSQL + pgvector
                                          ▲
User ─▶ /api/chat ─▶ auth + rate limit ─▶ resolve intent
                                          ├─ SQL path ─▶ direct answer
                                          └─ RAG path ─▶ hybrid search ─▶ OpenAI ─▶ streamed answer
```

For the full flow, see [wiki/Architecture.md](wiki/Architecture.md).

| Folder | What's in it |
| --- | --- |
| `src/app` | Pages (chat, login, shared chat, cost report) and API routes (`chat`, `chats`, `shared`, `sync`, `cron/sync`, `cost-report`) |
| `src/lib/chat` | Chat pipeline: routing, SQL and RAG answers, streaming, history store, sharing |
| `src/lib/query` | Intent detection, entity resolution, query normalisation |
| `src/lib/rag` | Hybrid and semantic search, context building |
| `src/lib/sql` | Structured answers (activity, team roster, formatting) |
| `src/lib/ingestion` | Notion sync, chunking, background scheduler |
| `src/lib/db` | Postgres pool, schema setup, sync metadata |
| `scripts/` | Sync, evaluation, diagnostics and migration scripts |
| `wiki/`, `docs/` | Longer documentation |

## 🚀 Getting started

### Prerequisites

- Node.js 20+
- A PostgreSQL database with the `pgvector` extension (Neon or AWS RDS both work)
- A Google OAuth client ID and secret
- A Notion internal integration token, with the integration shared to the pages you want indexed
- An OpenAI API key

### Setup

```bash
git clone https://github.com/navgurukul/notion-chat-app.git
cd notion-chat-app
npm install
cp .env.example .env.local   # then fill in the values
```

The minimum `.env.local` values:

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth |
| `NEXTAUTH_SECRET`, `NEXTAUTH_URL` | NextAuth session signing and base URL |
| `DATABASE_URL` | Postgres connection string |
| `NOTION_TOKEN` | Notion integration token |
| `OPENAI_API_KEY` | Chat and embeddings |
| `EMBEDDINGS_ENABLED` | `true` to create vectors during sync. With `false`, only full-text search is used. |

Optional settings:

- `ALLOWED_EMAIL_DOMAIN`: The email domain allowed to sign in.
- `OPENAI_CHAT_MODEL`: The chat model. The default is `gpt-4o-mini`.
- `SYNC_INTERVAL_HOURS` and `ENABLE_AUTO_SYNC`: How often the background sync runs, and whether it runs at all.
- `CRON_SECRET`: Protects `/api/cron/sync`.
- `MAX_LLM_GENERATIONS_PER_USER_PER_DAY` and `MAX_LLM_GENERATIONS_PER_APP_PER_DAY`: Daily LLM caps. The defaults are 50 per user and 500 for the app.
- Retrieval tuning (`HYBRID_*`, `MMR_*`, `CHUNK_*` and others): These are documented in [.env.example](.env.example) and [wiki/Configuration.md](wiki/Configuration.md).

### Run

```bash
npm run sync:notion   # first-time load of Notion into Postgres
npm run dev           # http://localhost:3000
```

The database schema is created automatically on first connection.

## 📜 Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` / `build` / `start` | Next.js dev server, production build, production server |
| `npm run lint` | ESLint |
| `npm run sync:notion` | Incremental Notion → Postgres sync |
| `npm run sync:notion:full` | Full re-sync, refetching all page content |
| `npm run sync:cron` | Standalone sync scheduler process |
| `npm run verify:chat-routes` | Offline routing regression check (no DB or OpenAI needed) |
| `npm run eval`, `eval:retrieval`, `eval:faithfulness`, `eval:isolation` | RAG evaluation against `eval/golden-dataset.json` |
| `npm run diag:latency` (and `2`, `3`) | Latency diagnostics |
| `npm run warm:cache` | Load the database tables into Postgres memory (`pg_prewarm`) |
| `npm run migrate:rds` | Copy data from one Postgres (e.g. Neon) to AWS RDS (`RDS_DATABASE_URL`) |

## ☁️ Deployment

- **AWS Amplify**: [amplify.yml](amplify.yml) runs `npm ci && npm run build`.
- **Vercel**: [vercel.json](vercel.json) calls `/api/cron/sync` every 4 hours.

If you use an external cron instead, send `Authorization: Bearer $CRON_SECRET` to `/api/cron/sync`. When the app runs as a long-lived Node server, the built-in scheduler in `src/instrumentation.ts` also syncs on the `SYNC_INTERVAL_HOURS` interval.

**Access control**: Knowledge-base managers can trigger a sync and open the cost report. They are listed in `src/lib/shared/access.ts`.

## 🛠 Tech stack

- [Next.js 16](https://nextjs.org/) (App Router), React 19, Tailwind CSS 4
- [NextAuth.js](https://next-auth.js.org/) with Google
- PostgreSQL + `pgvector` via `pg`
- [OpenAI](https://platform.openai.com/docs/api-reference) (`gpt-4o-mini`, `text-embedding-3-small`)
- [@notionhq/client](https://www.npmjs.com/package/@notionhq/client)

## 📚 More docs

- [wiki/Home.md](wiki/Home.md): Overview, installation, configuration, authentication flow and architecture
- [wiki/RetrievalBenchmarks.md](wiki/RetrievalBenchmarks.md): Retrieval evaluation results
- [docs/chat-sharing.md](docs/chat-sharing.md): How chat sharing works

## 📜 License

GPL-3.0. See [LICENSE](LICENSE).
