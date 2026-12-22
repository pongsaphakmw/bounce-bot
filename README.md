# Bounce Bot

Bounce Bot is a self-hosted platform for persistent AI bots that finish the work you give them.

It is a fork of [Rakazo](https://github.com/elie222/rakazo), the open source platform for AI
teammates with their own memory, routines, apps, and computer. Bounce Bot keeps all of that and
adds tools for long, multi-part work: goals a bot keeps working toward until a check says they are
met, a work plan for each request, a quieter Auto approval mode, and a choice of web search
providers.

Run it on your own machine or server, with your own model.

> **Status:** Bounce Bot is an early fork. There are no Bounce Bot release images, desktop builds,
> or app store apps yet, so run it from source (see [Getting started](#getting-started)). The
> published installer and images in this repository still pull upstream Rakazo.

## What Bounce Bot adds

- **Goals.** Type `/goal` and a condition in a bot's chat, such as
  `/goal Every page linked from the home page loads without an error.` The bot restates what it
  understood and asks you to confirm, then works turn after turn. After each turn a separate check
  decides whether the condition holds. An optional `verify:` line adds a shell command that must
  pass on the bot's computer. Goals pause on their own at 50 turns, when nothing moves, or when the
  bot needs you. The bot's panel lists its goals, and each goal has an activity log of the runs and
  tool calls made for it. See [Goals](./docs/goals.md) ([ไทย](./docs/th-TH/goals.md)).
- **Work plans.** A bot works out the full scope of a multi-part request and keeps a checklist for
  it with the `work_plan` tool. If it ends a turn with steps still open, it is reminded of them, and
  the working line shows plan progress.
- **Why a run ended.** Each run records an end reason (completed, stuck, tool-call limit, empty
  reply, silent after tools, or failed). Five loop-guard stops in a row pause a routine, the same
  way five identical failures do.
- **Quieter Auto approvals.** In Auto mode, when the approval model wants to ask, the action is
  refused first with the model's reason, so the bot can try a safer way or tell you what it needs.
  You get an approval card only when the same tool is refused again in that run, or for actions
  that always ask. See [Approvals](./docs/approvals.md).
- **Any decision model as the approval model.** The approval model picker also lists the decision
  models your own connected provider serves (OpenRouter today), including free ones. Backup
  approval models are tried when the first checker cannot decide. See [Models](./docs/models.md)
  and [Self-hosted models](./docs/self-host-models.md).
- **Web search providers.** Besides the providers Rakazo supports, a deployment can use Firecrawl or
  SerpAPI, alone or in a fallback chain. Each user can also connect their own search keys and order
  their providers under **Settings → Tools**. Bots can read those settings with the
  `web_search_settings` tool. See [Tools and integrations](./docs/self-host-integrations.md).
- **Charts everywhere.** A chart a bot renders is also stored as a picture, so connected messaging
  apps and the mobile app show it. A built-in Visuals skill tells bots when a diagram, a chart, or a
  page fits best.
- **Default MCP OAuth clients.** `MCP_OAUTH_DEFAULT_CLIENTS` sets pre-registered OAuth clients for
  the whole deployment, so users can sign in to MCP servers whose provider has no dynamic client
  registration without entering client credentials per server.
- **Completion evals.** A new eval suite measures whether a bot finishes every doable part of a
  multi-part request and says which part it could not do. Eval judges can be decision models. See
  [Agent verification](./docs/agent-verification.md).
- **Bounce Bot branding.** The product is called Bounce Bot in the apps and emails, with its own
  icons, and the web app serves privacy policy and terms of service pages at `/privacy` and
  `/terms`.

### In progress

- **Calendar (Labs)** is being built on the
  [`feat/calendar`](https://github.com/pongsaphakmw/bounce-bot/tree/feat/calendar) branch and is
  not on `main` yet.

## Features from Rakazo

Everything Rakazo offers is still here:

- Routines
- Memory
- Computer and browser use
- Private or shared team computers
- Sandboxes in Docker, the cloud, or on your own machine
- Group chats
- Delegation and subagents
- Dashboards and docs you can share by link
- Voice chat and calls
- Any model, with your own keys
- Thousands of app integrations, plus MCP

The screenshots below are from upstream Rakazo. Bounce Bot has the same interface apart from its
name and icons.

<table>
<tr>
<td width="50%" valign="top">

### Every bot gets a computer

A browser, terminal, files, and a full desktop. Watch it work, take control to sign in, and hand it back.

<img src="./docs/screenshots/readme/computer.png" alt="A bot's Team Computer with a browser open" width="100%">

</td>
<td width="50%" valign="top">

### Bots that work together

Put bots in a group and @mention them. They split the work, check each other, and report back.

<img src="./docs/screenshots/readme/groups.png" alt="A group chat where three bots answer a request together" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Routines

Run a bot on a schedule, from an email, or from a webhook, and see every run.

<img src="./docs/screenshots/readme/routines.png" alt="An active weekday routine with its run history beside the bot's chat" width="100%">

</td>
<td width="50%" valign="top">

### Pages

Bots build live dashboards and documents you can open full screen, share, and ask about.

<img src="./docs/screenshots/readme/pages.png" alt="A full-screen growth dashboard a bot built" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Connected apps

Gmail, Slack, GitHub, Notion, Linear and thousands more, plus your own MCP servers and OpenAPI tools.

<img src="./docs/screenshots/readme/integrations.png" alt="The integrations catalog" width="100%">

</td>
<td width="50%" valign="top">

### On every device

Web, desktop, iPhone, iPad, and Android clients, all talking to the same server.

<img src="./docs/screenshots/readme/mobile.png" alt="The bot list and a chat on iPhone" width="100%">

</td>
</tr>
</table>

## Getting started

### Local development (source checkout)

You need Node.js 24.15.0 or newer in the 24.x line, or Node.js 26+; pnpm 12; and Docker.
Node.js 25.x is not supported.

```bash
git clone https://github.com/pongsaphakmw/bounce-bot.git
cd bounce-bot
cp .env.example .env
```

Set `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` to two values from `openssl rand -hex 16`,
then put them in `DATABASE_MIGRATION_URL` and `DATABASE_URL`. The app connects as its own
`rakazo_app` login, which row-level security applies to; migrations run as the owner
([database roles](docs/self-host-configuration.md#database-roles)). Set `BETTER_AUTH_SECRET`,
`ENCRYPTION_KEY`, and `SCREEN_PROXY_SECRET` to independent long random values. Docker sandboxes
also need a dedicated `SANDBOX_SUPERVISOR_TOKEN`. You can also set `OPENROUTER_API_KEY`, or connect
a supported model provider during onboarding.

For host-side development with Docker Desktop, set `SANDBOX_CONTROL_VIA_LOOPBACK=true` in `.env`.

```bash
pnpm install
pnpm sandbox:build
pnpm dev
```

`pnpm dev` uses the Postgres in `DATABASE_URL` when it accepts a connection. Otherwise it starts a
local `rakazo-dev-postgres` container with Docker, or a local Postgres cluster when Docker is not
available. It applies migrations and generates the Prisma client before starting. When the default
ports are taken it moves to the next free block and prints the URL; set `WEB_PORT` and `API_PORT`
to choose ports yourself.

Open the printed URL ([http://127.0.0.1:5173](http://127.0.0.1:5173) by default), create an
account, connect a model, and create your first bot.

### Docker Compose from source (single machine)

To run the full stack in containers built from this checkout, fill in `.env` as above, then:

```bash
pnpm sandbox:build
docker compose --env-file .env -f infra/compose/docker-compose.yml up --build
```

Compose runs Postgres, the sandbox supervisor, the API, the worker, and the web app. Bot computers
are sibling containers on separate per-bot networks. See
[Docker Compose (single machine)](./docs/self-host.md#docker-compose-single-machine) for details.

### Published images

`infra/compose/install-images.sh` and `infra/compose/docker-compose.images.yml` still download
upstream Rakazo's files and images (`ghcr.io/elie222/rakazo/...`). They install Rakazo, not Bounce
Bot, so they include nothing listed under [What Bounce Bot adds](#what-bounce-bot-adds).

## Configuring Bounce Bot features

Set these on both the API and the worker. They are listed, commented out, in
[`.env.example`](./.env.example).

**Web search.** Pick one provider, or a comma-separated fallback chain in priority order:

```bash
WEB_PROVIDER=brave,firecrawl,serpapi,keyless-http
BRAVE_API_KEY=
FIRECRAWL_API_KEY=
SERPAPI_API_KEY=
# Append keyless-http, used when the configured providers are busy or time out:
WEB_FALLBACK_KEYLESS=true
```

Optional overrides are `BRAVE_SEARCH_BASE_URL`, `FIRECRAWL_BASE_URL` (default
`https://api.firecrawl.dev`), and `SERPAPI_ENGINE` (default `google`). A user who connects their own
keys under **Settings → Tools** uses their own chain; everyone else uses the deployment's.

**Default MCP OAuth clients.** A JSON object keyed by each authorization server's issuer URL:

```bash
MCP_OAUTH_DEFAULT_CLIENTS={"https://auth.example.com":{"clientId":"your-client-id","clientSecret":"your-client-secret","authorizationParams":"access_type=offline&prompt=consent"}}
```

A server that sets its own client under **Advanced** keeps it.

**Goals, work plans, and approvals** need no extra configuration. Set approvals to **Auto** under
**Settings → Approvals**, and choose the **Approval model** with your other models.

## Desktop and mobile

The Electron and Expo apps in `apps/` are clients of the same API as the web app. With the
development stack running, launch the desktop app with:

```bash
pnpm --filter @rakazo/desktop dev
```

Choose **Existing instance** and enter `http://127.0.0.1:5173`. Mobile build instructions are in
[docs/mobile-release.md](./docs/mobile-release.md). The apps in the App Store and Google Play are
upstream Rakazo, not Bounce Bot.

## Naming

Bounce Bot changed the name people see in the apps and emails. Internal names still say Rakazo:
package scopes (`@rakazo/*`), environment variables (`RAKAZO_*`), Docker image and container
names, and much of the documentation. Read "Rakazo" in those places as Bounce Bot.

The translated READMEs ([简体中文](./README.zh-CN.md), [日本語](./README.ja.md),
[ไทย](./README.th-TH.md), [Tiếng Việt](./README.vi-VN.md)) still describe upstream Rakazo.

## Development

```text
apps/       web, api, worker, desktop, mobile, and public website
packages/   domain, contracts, persistence, adapters, UI, and test tooling
infra/      local services and computer images
docs/       architecture, operations, and release guides
```

Common checks:

```bash
pnpm lint
pnpm check
pnpm checks
pnpm test
pnpm test:integration
pnpm test:e2e
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the development workflow and test matrix, and
[AGENTS.md](./AGENTS.md) for the conventions coding agents follow in this repository.

## Documentation

- [Goals](./docs/goals.md)
- [Approvals](./docs/approvals.md)
- [Models](./docs/models.md)
- [Self-hosting](./docs/self-host.md)
- [Self-host configuration](./docs/self-host-configuration.md)
- [Self-host secrets](./docs/self-host-secrets.md)
- [Sign-in and accounts](./docs/self-host-accounts.md)
- [Self-hosted models](./docs/self-host-models.md)
- [Tools and integrations](./docs/self-host-integrations.md)
- [Computer providers](./docs/self-host-sandbox-providers.md)
- [Docker computers](./docs/self-host-docker-computers.md)
- [Storage and encryption](./docs/self-host-storage.md)
- [Production deployment](./docs/self-host-production.md)
- [Backup and restore](./docs/self-host-backups.md)
- [Upgrading](./docs/self-host-upgrading.md)
- [Logs and monitoring](./docs/self-host-observability.md)
- [Computer runtime and isolation](./docs/computer-runtime.md)
- [Agent verification and evals](./docs/agent-verification.md)
- [Bots that manage bots](./docs/fleet-management.md)

Thai guides are in [docs/th-TH](./docs/th-TH/).

## Stack

- TypeScript
- React 19, Vite, and Tailwind CSS
- Electron and Expo
- Hono and oRPC
- PostgreSQL and Prisma
- Better Auth
- Graphile Worker
- Pi
- Docker, E2B, Daytona, CreateOS, and Boat
- Composio, Pipedream Connect, MCP, and OpenAPI integrations

## Contributing

Issues and pull requests are welcome on
[pongsaphakmw/bounce-bot](https://github.com/pongsaphakmw/bounce-bot). Please read
[CONTRIBUTING.md](./CONTRIBUTING.md) first. Don't report security problems in a public issue;
contact the maintainer privately instead. Problems that also affect upstream Rakazo belong in
[elie222/rakazo](https://github.com/elie222/rakazo).

## Credits and license

Bounce Bot is built on [Rakazo](https://github.com/elie222/rakazo) by Elie Steinbock and the Rakazo
contributors. Thank you to them for the platform this fork stands on.

Bounce Bot, like Rakazo, is licensed under the [Apache License 2.0](./LICENSE). Third-party notices
are in [NOTICE](./NOTICE). This repository changes Rakazo's code; the commit history shows what was
changed and when.
