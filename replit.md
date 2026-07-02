# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server locally

## Discord Bot

A Discord bot is integrated into the API server (`artifacts/api-server/src/bot.ts`) using `discord.js`. It starts alongside the Express server.

**Commands:** `!ping`, `!hello`, `!help`, `!info`, `!time`, `!roll`, `!flip`, `!echo`, `!setprefix`

**Prefix persistence:** Each server's prefix is stored in the `bot_settings` PostgreSQL table (keyed by guild ID) and cached in memory. Requires `DISCORD_BOT_TOKEN` secret and `DATABASE_URL`.

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.
