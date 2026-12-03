# wacrm — Self-Hosted WhatsApp API Broadcast & Outreach Automation Platform

> Internal customer outreach, bulk template broadcasting, and AI-powered reply automation system built on Next.js 16, Supabase, and the official Meta WhatsApp Cloud API.

[![Next.js 16](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)](https://nextjs.org)
[![Supabase](https://img.shields.io/badge/Supabase-Postgres%20%2B%20Auth-3ecf8e?logo=supabase)](https://supabase.com)
[![Meta Cloud API](https://img.shields.io/badge/WhatsApp-Meta%20Cloud%20API-25D366?logo=whatsapp)](https://developers.facebook.com/docs/whatsapp/cloud-api)

`wacrm` is a private, self-hosted customer outreach and bulk messaging platform engineered to run high-deliverability WhatsApp Business API campaigns, automate inbound lead qualification, and manage two-way conversations without third-party SaaS markups or per-seat fees.

## Core Capabilities

- **Bulk Template Broadcasting:** Launch targeted outbound campaigns using Meta-approved message templates with per-recipient variable substitution (`{{1}}`, `{{2}}`), audience segmentation, and real-time sent, delivered, and read tracking.
- **Contact Management & Deduplication:** Bulk CSV import, custom fields, behavioral tagging, and automatic phone-number normalization/deduplication for clean outreach lists.
- **Visual Outreach Automations:** Trigger automated follow-up sequences based on inbound replies, keyword matches, new contact additions, or schedules—complete with conditional branches, wait steps, tag updates, and outbound webhooks.
- **Shared Multi-Agent Inbox:** Unified team inbox on the official WhatsApp Business API with conversation assignment, status tracking, internal notes, and multi-WABA support.
- **AI Reply Assistant & Knowledge Base:** Bring-your-own-key integration (OpenAI / Anthropic, encrypted at rest) supporting one-click AI-drafted responses and automated FAQ/product replies powered by Postgres full-text search and `pgvector` semantic retrieval, with configurable per-conversation caps and instant human handoff.
- **Sales Pipeline (Kanban):** Visual deal tracking directly linked to active WhatsApp conversations to monitor outreach-to-conversion velocity.
- **Analytics & Outreach Telemetry:** Real-time dashboard tracking broadcast delivery rates, response times, daily message volume, and pipeline value.
- **REST API & MCP Integration:** Scoped, revocable API keys (`/api/v1`) and a local MCP server (`mcp-server/`) for connecting external lead scrapers, CRMs, and AI workflows.

## Architecture & Security

- **Frontend & API:** Next.js 16 (App Router, Server Actions), React 19, TypeScript, Tailwind CSS v4.
- **Database & Auth:** Supabase (PostgreSQL, Row-Level Security on every table, Storage, Auth).
- **Messaging Layer:** Official Meta WhatsApp Business Cloud API with HMAC-verified webhooks.
- **Security Controls:** AES-256-GCM encryption for stored API keys and Meta tokens, strict Content Security Policy (CSP), and endpoint rate limiting.

## Local Setup & Deployment

```bash
# Clone private repository
git clone <private-repo-url>
cd wacrm

# Install dependencies
npm install

# Configure environment variables (Supabase URL/Keys, Meta Cloud API credentials, Encryption Key)
cp .env.local.example .env.local

# Run development server
npm run dev
```

## Verification & Testing

```bash
npm run typecheck   # TypeScript strict check
npm run lint        # ESLint verification
npm test            # Full Vitest suite
npm run build       # Production Next.js build
```
