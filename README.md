# Freshbos

Freshbos is open-source, self-hosted invoicing and accounting for freelancers
and small businesses. It runs on your own Cloudflare account (Workers, a
SQLite-backed Durable Object and R2), so your financial data stays in a
database that you own, and the free tier is enough for most small businesses.

If you are moving off FreshBooks, Freshbos can import your existing data. That
is optional: Freshbos works on its own from an empty database.

Built with TanStack Start (React, TanStack Router/Query), Vite, Drizzle and
SQLite on Cloudflare Workers.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wesbos/freshbos)

**Or have your AI agent install it.** Paste this into Claude Code, Codex, Cursor or any coding agent:

```text
Install Freshbos for me: https://github.com/wesbos/freshbos
Follow its AGENTS.md: deploy it to my Cloudflare account and walk me through setup.
If anything is unclear, broken or missing, draft an issue for that repo and
ask me before filing it (search first; never include keys, passwords or my
financial data).
```

![The Freshbos dashboard: outstanding invoices and a profit and loss chart](docs/screenshots/dashboard.png)

A short tour: create an invoice, share it, see what the client sees, then
check the profit and loss report ([MP4 version](docs/tour.mp4)).

![Tour: dashboard, new invoice, share link, client portal, reports](docs/tour.gif)

All screenshots use fictional demo data from `pnpm run seed:demo` (see
[Development](#development)).

## Features

- Clients and contacts
- Estimates, and invoices with line items, taxes, discounts and partial payments
- A client portal: share a private link so clients can view, accept or pay
- Client accounts at `/portal`: clients sign in with an emailed link to see all their documents, pay several invoices in one Stripe Checkout, and remove their saved card. Invite a client from their page (More Actions → Send Portal Invite)
- Payments, recorded by hand or through Stripe Checkout (if you configure Stripe)
- Expenses with receipt uploads, and recurring expenses created on schedule ([docs/recurring-expenses.md](docs/recurring-expenses.md))
- Projects and time tracking
- Reports and basic accounting
- Email for invoices and estimates over SMTP (almost any provider), Cloudflare Email Service, Resend or Postmark (optional)
- Recurring invoices that are issued and emailed on schedule, and can charge the client's saved card, FreshBooks-style ([docs/recurring-invoices.md](docs/recurring-invoices.md))
- AI categorization of expenses with decision models: Cloudflare Workers AI (no API key), OpenAI, Jev, Gemini and more ([docs/ai-categorization.md](docs/ai-categorization.md))
- Receipt scanning (merchant, date, total, tax and currency read from a photo or PDF) and receipts emailed in through Cloudflare Email Routing ([docs/receipts.md](docs/receipts.md))
- Team sign-in with optional two-factor authentication (an authenticator app, plus backup codes), set up under **Your account**
- Bank feeds through Plaid (optional)
- Import from FreshBooks (optional)
- Built-in [MCP server](docs/mcp.md) (`/api/mcp`) for AI assistants: add it to Claude (web, desktop and mobile) with sign-in (OAuth), or use personal access tokens (read-only or read-write) in Claude Code, Cursor and others

Features that depend on outside services (email, Stripe, Plaid) stay off until
you configure them. Freshbos never pretends something was sent or paid.

## Screenshots

Click a thumbnail for the full-size image.

<table>
  <tr>
    <td align="center"><a href="docs/screenshots/onboarding.png"><img src="docs/screenshots/onboarding.png" width="260" alt="First-run setup"></a><br>First-run setup</td>
    <td align="center"><a href="docs/screenshots/dashboard.png"><img src="docs/screenshots/dashboard.png" width="260" alt="Dashboard"></a><br>Dashboard</td>
    <td align="center"><a href="docs/screenshots/invoices.png"><img src="docs/screenshots/invoices.png" width="260" alt="Invoices"></a><br>Invoices</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/invoice-detail.png"><img src="docs/screenshots/invoice-detail.png" width="260" alt="Invoice"></a><br>Invoice</td>
    <td align="center"><a href="docs/screenshots/client-portal.png"><img src="docs/screenshots/client-portal.png" width="260" alt="Client portal (what your client sees)"></a><br>Client portal (what your client sees)</td>
    <td align="center"><a href="docs/screenshots/estimates.png"><img src="docs/screenshots/estimates.png" width="260" alt="Estimates"></a><br>Estimates</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/expenses.png"><img src="docs/screenshots/expenses.png" width="260" alt="Expenses"></a><br>Expenses</td>
    <td align="center"><a href="docs/screenshots/time-tracking.png"><img src="docs/screenshots/time-tracking.png" width="260" alt="Time tracking"></a><br>Time tracking</td>
    <td align="center"><a href="docs/screenshots/project.png"><img src="docs/screenshots/project.png" width="260" alt="Projects"></a><br>Projects</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/report-profit-loss.png"><img src="docs/screenshots/report-profit-loss.png" width="260" alt="Profit and loss report"></a><br>Profit and loss report</td>
    <td align="center"><a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" width="260" alt="Settings"></a><br>Settings</td>
  </tr>
</table>

## Run it locally

Prerequisites: Node.js 22.23+, 24.22+ or 26.12+ (what the `cf` CLI supports;
`.nvmrc` pins the version we test with) and [pnpm](https://pnpm.io/installation). You don't need a Cloudflare account to run Freshbos locally.

```sh
git clone https://github.com/wesbos/freshbos.git
cd freshbos
pnpm install
cp .dev.vars.example .dev.vars   # optional: local settings and secrets
pnpm run dev
```

Open <http://localhost:5173>. `pnpm run dev` (`cf dev`, which runs `vp dev`)
runs the real Worker (API and Durable Object) inside workerd through the
Cloudflare Vite plugin, with hot reload. Local data is stored in
`.cloudflare/state/`; delete that folder to start over with an empty database.
(Before the move to `cf` it was `.wrangler/state/`, which is no longer read; to keep
that data, run `mkdir -p .cloudflare && mv .wrangler/state .cloudflare/state` while
`.cloudflare/state/` doesn't exist yet.)
On first visit you create your business and the owner account (see
[First-run setup](#first-run-setup)).

## Deploy to your Cloudflare account

### One click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wesbos/freshbos)

The button copies this repository into your GitHub account, then builds and
deploys the Worker with
[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/). The
first deploy creates the Durable Object and the R2 bucket.

When the deploy finishes, add two secrets: in the Cloudflare dashboard, open
the Worker → **Settings → Variables and Secrets → Add** and choose type
**Secret** (secrets survive redeploys; plain variables are replaced by the ones
in `cloudflare.config.ts`). The button doesn't ask for them, because it skips
secret prompts for repositories that use the `cf` CLI.

- `SETTINGS_ENCRYPTION_KEY`: 32+ random characters (`openssl rand -base64 32`).
  Keep a copy somewhere safe.
- `SETUP_TOKEN`: 12+ random characters (`openssl rand -hex 16`). The
  first-run setup wizard asks for it.

Then open the `*.workers.dev` URL and complete the first-run setup with your
`SETUP_TOKEN`. Add `APP_URL` (that URL, or your custom domain) the same way,
also as a **Secret**, so links in emails point to the right place.

Every push to your copy's `main` branch deploys again.

### Updating

Freshbos ships as [releases](https://github.com/wesbos/freshbos/releases), and owners see a banner in the app when a new one is out. Full instructions: [docs/updating.md](docs/updating.md).

Your copy includes an **Update Freshbos** GitHub Action. Every Monday it checks
for a new Freshbos release and opens a pull request with the changes. Merge it,
and Workers Builds deploys the update; database migrations run automatically.
Your own changes to your copy are kept. Run it any time from your repository's
**Actions** tab → **Update Freshbos** → **Run workflow**.

GitHub doesn't let Actions open pull requests in new repositories by default.
Until you turn on **Settings → Actions → General → Allow GitHub Actions to create
and approve pull requests**, the action opens an issue with a one-click link to
the pull request instead.

To update by hand (or when the action reports a conflict with your changes):

```sh
git clone <your copy> && cd <your copy>
npm run update:freshbos   # commits the update; fix any conflicts it lists first
git push                  # Workers Builds deploys it
```

### From the command line

1. Log in to Cloudflare (a free account works):

   ```sh
   pnpm exec cf auth login
   ```

2. Optionally adjust `cloudflare.config.ts`. The first deploy creates the
   `freshbos-receipts` R2 bucket for uploaded files (receipts, logos,
   attachments); change the `FILES` bucket `name` to use another one. No card
   for R2? Remove the `FILES` binding: files are then stored in the database
   instead. Change the Worker `name` to pick your own `*.workers.dev`
   subdomain.

3. Build and deploy (`cf deploy` builds first):

   ```sh
   pnpm run deploy
   ```

4. Set secrets (all optional; see [Configuration](#configuration)). Each
   command asks for the value and creates a new Worker version with it:

   ```sh
   pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text   # e.g. openssl rand -base64 32
   pnpm exec cf workers secrets update SETUP_TOKEN --type secret_text               # e.g. openssl rand -hex 16 (see step 5)
   ```

5. Open the URL `cf deploy` printed and complete the first-run setup at `/`.
   The URL is public, so the wizard asks for proof that you run the
   deployment: your `SETUP_TOKEN` if you set one, otherwise a one-time setup
   code that the Worker prints to its log. To see it, run
   `pnpm exec cf observability tail --worker freshbos` in another terminal, reload
   the setup page and copy the code. Then set `APP_URL` to that URL (or your
   custom domain) in `cloudflare.config.ts` (`APP_URL:
   bindings.text("https://...")` under `env`) and deploy again, so links in
   emails point to the right place.

Upgrading is the same: `git pull` (or `npm run update:freshbos` in a copy
without this repository's history), `pnpm install`, `pnpm run deploy`. Database schema
migrations run inside the Durable Object automatically. Coming from a version
that deployed with Wrangler? See
[Moving from Wrangler to the cf CLI](docs/updating.md#moving-from-wrangler-to-the-cf-cli-one-time).

See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) for custom domains,
backups and moving an existing database.

## Configuration

Configuration comes from the Worker's environment: plain settings as
`bindings.text()` entries under `env` in `cloudflare.config.ts`, secrets with
`pnpm exec cf workers secrets update NAME --type secret_text`, and `.dev.vars` for
local development (`pnpm run dev`). Every variable is optional and is validated
on the first request; an invalid value fails with a clear error in the Worker
logs (`pnpm exec cf observability tail --worker freshbos`).

| Variable                                                          | Kind   | Purpose                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                         | var    | Public URL, e.g. `https://books.example.com`. Used for links in emails, share links and Stripe redirects                                                                                                                                                                                    |
| `ENVIRONMENT`                                                     | var    | `development` locally (relaxes origin checks, shows error details). Anything else is production                                                                                                                                                                                             |
| `ALLOWED_ORIGINS`                                                 | var    | Extra origins allowed to call the API with credentials (comma separated)                                                                                                                                                                                                                    |
| `APP_EVENTS_RETENTION_DAYS`                                       | var    | Days to keep the activity log. Default 365, `0` keeps it forever                                                                                                                                                                                                                            |
| `SETTINGS_ENCRYPTION_KEY`                                         | secret | 32+ characters. Encrypts secrets saved in Settings (SMTP password, API keys), live bank credentials and the FreshBooks import's client secret and tokens. Required to connect a bank through SimpleFIN or Plaid, and to connect FreshBooks in production                                    |
| `EMAIL_PROVIDER`                                                  | var    | `smtp` (default), `cloudflare`, `resend` or `postmark`. Overrides the choice in Settings → Email                                                                                                                                                                                            |
| `EMAIL_API_KEY`                                                   | secret | Resend API key or Postmark server token                                                                                                                                                                                                                                                     |
| `EMAIL_FROM` / `SMTP_FROM`                                        | var    | Sender address. Defaults to the business email in Settings                                                                                                                                                                                                                                  |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | secret | SMTP server. Can also be set in Settings → Email                                                                                                                                                                                                                                            |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                      | secret | Stripe Checkout ("Pay now") on the client portal, and charging saved cards for recurring invoices. Both are required, and Stripe must be switched on in Settings → Payments. Webhook: `/api/webhooks/stripe` (see [Stripe](#stripe) for the events). Can also be set in Settings → Payments |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`                                 | secret | Plaid bank feeds. Can also be set in Settings → Payments                                                                                                                                                                                                                                    |
| `PLAID_ENV`                                                       | var    | `sandbox` (default) or `production`                                                                                                                                                                                                                                                         |
| `PLAID_COUNTRY_CODES`                                             | var    | Countries for Plaid Link, comma separated (e.g. `US,CA`). Defaults to the business country                                                                                                                                                                                                  |
| `SIMPLEFIN_ALLOWED_HOSTS`                                         | var    | Hosts a SimpleFIN access URL may point at. Default `simplefin.org,*.simplefin.org`                                                                                                                                                                                                          |
| `FRESHBOS_ENCRYPTION_KEY`                                         | secret | Optional, 32+ characters. An older, separate key for bank credentials; when unset they use `SETTINGS_ENCRYPTION_KEY`                                                                                                                                                                        |
| `SETUP_TOKEN`                                                     | secret | 12+ characters. The first-run setup wizard asks for it. Without it, a deployed Worker asks for a one-time code printed to its log (`pnpm exec cf observability tail --worker freshbos`)                                                                                                     |
| `ADMIN_SEED_TOKEN`                                                | secret | 16+ characters. Enables `/api/admin/*`, used to load an imported database. Those endpoints don't exist without it                                                                                                                                                                           |

Email: choose a provider in Settings → Email (or with `EMAIL_PROVIDER`).

- **SMTP** works with almost any email provider (Gmail, Fastmail, Amazon SES,
  Mailgun, SendGrid, Postmark, Resend…). It runs on Workers through Cloudflare
  TCP sockets, on port 587 (STARTTLS) or 465 (TLS); Cloudflare blocks port 25.
- **Cloudflare Email Service** sends through the Worker's `EMAIL` binding, with
  no API key. Onboard your From address's domain in the Cloudflare dashboard
  under Email Service → Email Sending (it must use Cloudflare DNS). Sending to
  customers needs the Workers Paid plan.
- **Resend** or **Postmark** over their HTTP APIs, with `EMAIL_API_KEY` or the
  key entered in Settings.

Without any email configuration, sending is disabled and the app says so;
nothing is marked as sent.

### Stripe

Payments are recorded only from Stripe's signed webhook. In the Stripe
dashboard, add a webhook endpoint at `<APP_URL>/api/webhooks/stripe` and send it
these events:

| Event                                      | Used for                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `checkout.session.completed`               | "Pay now" payments, and saving the card of clients on automatic billing |
| `checkout.session.async_payment_succeeded` | "Pay now" payments that clear later (bank debits)                       |
| `payment_intent.succeeded`                 | Saved cards charged for recurring invoices                              |
| `payment_intent.payment_failed`            | A saved-card charge that failed after Stripe accepted it                |
| `payment_method.detached`                  | A saved card removed in Stripe, so Freshbos stops charging it           |
| `charge.refunded`                          | Refunds, including ones made in the Stripe dashboard                    |
| `refund.updated`                           | A refund that finishes, or fails, after it was started                  |

A standard secret key (`sk_live_…`) can do everything. With a restricted key
(`rk_live_…`), give it **Write** on Checkout Sessions, Customers,
PaymentIntents, PaymentMethods and Refunds. "Pay now" alone needs only Checkout
Sessions.

Owners and admins can refund a Stripe payment, in full or in part, from the
invoice's payments or the Payments list (**Refund**). The payment's amount drops
by what was refunded and the invoice goes back to Partially Paid, Sent or
Overdue, as in FreshBooks.

Saved cards stay in Stripe. Freshbos keeps Stripe's customer and card IDs, plus
the card brand, last 4 digits and expiry so you can see which card is on file.
See [docs/recurring-invoices.md](docs/recurring-invoices.md#charging-a-saved-card-automatically).

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

## First-run setup

A fresh install has no users and no default password. The first time you open
Freshbos, it shows a setup wizard where you:

1. Enter your business details: name, country, currency and timezone.
2. Create the owner account (email and password).
3. Optionally import from FreshBooks (Settings → Import from FreshBooks, any time later).

After setup, the wizard is disabled. The owner and admins add other people by
inviting them. There is no open sign-up.

Every page works with an empty database, so you can start by adding your first
client and sending an invoice.

## Importing from FreshBooks (optional)

The easiest way is in the app: Settings → Import from FreshBooks. See
[docs/importing-from-freshbooks.md](docs/importing-from-freshbooks.md). The
steps below are the advanced/offline command-line path.

Import runs locally from a development checkout. It reads your FreshBooks
account into a local SQLite file (`./data/freshbos.sqlite`), which you then
load into your deployed Worker. The local tools read `.env` (copy
`.env.example`). The Worker never reads it: the deployed one has no access to
it, and `pnpm run dev` only passes the keys set in `.dev.vars` to the local
Worker.

1. Create an app in the FreshBooks developer portal
   (<https://my.freshbooks.com/#/developer>) and set its redirect URI.
2. Put `FRESHBOOKS_CLIENT_ID`, `FRESHBOOKS_CLIENT_SECRET` and
   `FRESHBOOKS_REDIRECT_URI` in `.env`.
3. Authorize, and save the token under `data/`:

   ```sh
   pnpm run freshbooks:auth-url            # open the printed URL and approve
   pnpm run freshbooks:token --code=CODE   # exchange the code from the redirect
   ```

4. Export a read-only snapshot, download attached files, import, and validate.
   The account and business IDs are discovered automatically; when the login
   has several businesses, the export lists them and asks you to set
   `FRESHBOOKS_BUSINESS_ID` in `.env`:

   ```sh
   pnpm run freshbooks:export      # add --only=clients,invoices for a subset
   pnpm run freshbooks:files
   pnpm run freshbooks:import
   pnpm run freshbooks:validate
   ```

5. Load the result into your Worker. Set the same `ADMIN_SEED_TOKEN` on the
   Worker (`pnpm exec cf workers secrets update ADMIN_SEED_TOKEN --type secret_text`)
   and in `.env`, deploy,
   then:

   ```sh
   pnpm run cf:export-seed --seed-url https://freshbos.<your-subdomain>.workers.dev
   ```

   Seed a fresh deployment, before running the setup wizard. Imported users
   have no Freshbos password, so the wizard then asks for a one-time setup
   code that the Worker prints to its log (`pnpm exec cf observability tail
   --worker freshbos`, then reload the page). Enter the owner's email from the
   import to claim that account. Afterwards remove the seed token so the
   seeding endpoints disappear: `pnpm exec cf workers secrets delete
   ADMIN_SEED_TOKEN`.

Every imported record keeps its raw FreshBooks JSON in `source_records`. The
core resources are also normalized into the app's own tables. Snapshots under
`data/` contain your private financial data: never commit them.

## Backups

The Durable Object holds your data and uploaded files are in your R2 bucket.
With `ADMIN_SEED_TOKEN` set on the Worker, `pnpm run backup` exports every
table to a SQL file plus a script that downloads the files from R2, and
`pnpm run restore` loads such a backup back in:

```sh
ADMIN_SEED_TOKEN=... pnpm run backup --url https://books.example.com
ADMIN_SEED_TOKEN=... pnpm run restore --url https://books.example.com --file backups/freshbos-<time>/database.sql --yes
```

See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md#backups) for what is
and isn't covered.

## Development

```sh
pnpm install
pnpm run dev          # app + API + Durable Object in workerd, http://localhost:5173
```

How the API is built (TanStack Start server routes calling the database
Durable Object over Workers RPC) is described in
[docs/api-architecture.md](docs/api-architecture.md).

Run the checks before you open a pull request:

```sh
pnpm run check       # Worker types, then vp check (lint and type checks)
pnpm test
pnpm run build
```

The toolchain is [Vite+](https://viteplus.dev). The scripts call its `vp` CLI
from `node_modules`, so a global install is optional; with one, `vp check`,
`vp test` and `vp preview` work directly.

To try the app with data in it, fill an empty install with fictional demo
data (a business, clients, a year of invoices, payments, estimates, expenses, a
project with time entries and a team invite). It uses the public API only and
refuses to run on an install that is already set up:

```sh
FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev   # a throwaway, empty database
pnpm run seed:demo http://localhost:5173         # prints the demo login
```

Set `SEED_DEMO_PASSWORD` to choose the demo password, and `SETUP_TOKEN` if the
install asks for one. The screenshots in this README are taken from that data.

`pnpm run smoke http://localhost:5173` runs an end-to-end smoke test against
a running instance with an empty database (`FRESHBOS_PERSIST_DIR=/tmp/fb pnpm
run dev` gives you a throwaway one). CI (`.github/workflows/ci.yml`) runs
`pnpm run check` (Worker types, then `vp check`), tests, the build,
`cf deploy --dry-run --prebuilt` and the smoke test against both `cf dev` and
`vp preview`.

Worker types are generated from `cloudflare.config.ts` into
`.cloudflare/types/` (git-ignored). `pnpm run check` and `pnpm run dev`
regenerate them; after changing bindings you can also run
`pnpm run cf-typegen`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## License

[MIT](LICENSE)
