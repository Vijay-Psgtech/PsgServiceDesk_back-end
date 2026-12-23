# Service Desk API

The JavaScript API and `apps/mobile/src/legacy-app/` are the production source of truth until migration acceptance checks pass. The package also retains a separate TypeScript API foundation and route-group UI migration. The default `dev` and `start` scripts run the JavaScript API used by mobile and web. Use `dev:v1` and `start:v1` only to work on the migration; those servers are not compatible with the current app. The root `.env.example` for this package contains only settings read by the active JavaScript API.

## Active JavaScript API checks

The default `test` command runs only the active JavaScript API tests. From the repository root, use `pnpm test:api:js` for that suite and `pnpm test:api:e2e` for its HTTP end-to-end suite. The E2E suite starts a temporary MongoDB instance and checks tenant isolation, authenticated ticket creation, status changes, cross-department linking, and linked-ticket status tracking through Express. It does not connect to the configured development or production MongoDB database. Run the separate TypeScript migration tests only with `pnpm --filter @servicedesk/api test:v1`.

## TypeScript authentication API migration (not used by the current app)

The active API exposes `/api/v1/auth` registration, login, refresh, logout, password recovery, email verification, and current-user routes. Self-registration always creates a requester in `DEFAULT_INSTITUTION`; clients cannot choose a role. Login and recovery accept the shared `empId` field as either an employee ID or email address.

Access tokens are short-lived JWTs signed with `JWT_ACCESS_SECRET`. Refresh tokens are opaque, rotated, and stored only as SHA-256 hashes. Password reset and email verification tokens are random, single-use values stored only as hashes. Configure `SMTP_URL`, `SMTP_FROM`, and `AUTH_PUBLIC_URL` to deliver verification and recovery links. Email delivery is disabled with an explicit server warning when SMTP is not configured in development; production startup requires SMTP and an HTTPS public URL.

## Environment and signing key

Run `pnpm install` from the repository root, then copy `Back end/api/.env.example` to `Back end/api/.env` for local use. Keep `.env` out of version control and deployment artifacts. Generate a unique signing key with:

```bash
node -e "console.log(require('node:crypto').randomBytes(64).toString('base64url'))"
```

Supply that value as `JWT_SECRET` through a secret manager in production. The API refuses to start with short, low-diversity, or known placeholder signing keys. Rotating the key invalidates all existing login tokens; rotate it immediately if it may have been exposed.

## MongoDB setup and SQLite migration

The API stores application records in MongoDB. Set `MONGODB_URI` and `MONGODB_DB` in the backend environment; keep Atlas credentials in a secret manager and never put them in the Expo app. The API reuses one MongoDB client, detects whether its server supports transactions, and creates the required indexes during startup. Replica sets and sharded clusters use transactions for multi-document writes. Standalone MongoDB servers are supported for development, where writes run without transaction atomicity and the API logs a warning. Production startup requires a replica set or sharded cluster and fails fast if transactions are unavailable. Monitor connection counts, pool checkout failures, wait time, and request latency under real traffic; keep the driver’s default pool sizing until measurements show a need to change it.

Employee IDs are unique per institution and are enforced by a MongoDB unique index. On first access to an institution database, the API upgrades the legacy non-unique index. If existing duplicate normalized IDs are found, index setup fails with an actionable error instead of choosing or deleting an account; resolve the duplicates before serving that institution.

### Multiple institutions

Set `INSTITUTIONS` to a JSON array of unique lowercase IDs, display names, and IANA time zones, and set `DEFAULT_INSTITUTION` to one of those IDs. The `timezone` field defaults to `UTC` for existing entries. For example:

```env
INSTITUTIONS=[{"id":"north-campus","name":"North Campus","timezone":"Asia/Kolkata"},{"id":"south-campus","name":"South Campus","timezone":"Asia/Dubai"}]
DEFAULT_INSTITUTION=north-campus
```

The checked-in environment template and local runtime environment use placeholder names; replace those entries with the actual institutions before seeding or deployment.

The app lists these institutions on the sign-in screen. Each institution gets a separate MongoDB database: the default institution uses `MONGODB_DB` (preserving existing data), and other institutions use `<MONGODB_DB>_<institution-id>`. All application data, catalogs, accounts, and uploaded attachments stay within that institution’s database. Ensure the MongoDB user has read/write access to each database. Run `pnpm seed` from the repository root after adding institutions to initialize each database and create its initial administrator. Configure the front-end API origin once; users select their institution before signing in. The API rejects unconfigured institution IDs and sessions issued for a different institution. Leave dates, work-session day summaries, and leave coverage use the configured institution time zone. The legacy API ensures indexes when an institution database is first accessed. A 40-tenant configuration/isolation test does not establish production throughput or availability; validate expected workload, MongoDB limits, backups, and recovery separately. To migrate existing SQLite data, set `DEFAULT_INSTITUTION` to the institution that should receive it and run the migration; the SQLite migration targets the default database only.

To preserve the existing SQLite data, set `SQLITE_SOURCE` to the existing database file and run from the backend directory:

```bash
pnpm --filter @servicedesk/api migrate:mongodb
```

The migration preserves numeric IDs and password hashes, copies ticket history and attachment files that are present in `UPLOAD_DIR`, and can be rerun without overwriting documents already in MongoDB. It does not modify or delete the SQLite database or uploaded files. Keep both as backups and verify the MongoDB data before retiring them. Missing local attachment files are reported and their metadata remains imported. Migrated attachment bytes remain in MongoDB; new uploads use the configured S3-compatible storage described below.

For a new MongoDB database, initialize the catalogs and create the first administrator with:

```bash
pnpm seed
```

Before running the seed, set `INITIAL_ADMIN_EMP_ID`, `INITIAL_ADMIN_NAME`, `INITIAL_ADMIN_EMAIL`, and `INITIAL_ADMIN_PASSWORD` in the backend environment. Use a unique password of at least 12 characters and supply it through your deployment secret manager in production. By default, the seed does not create shared sample accounts. It creates the configured administrator in each institution only if that employee ID does not already exist, so rerunning the seed does not reset an existing password. After logging in, use **People and access** to create user and agent accounts.

For local UI testing only, the seed can optionally create these demo accounts in each institution:

| Role          | Employee ID      | Email                         |
| ------------- | ---------------- | ----------------------------- |
| Administrator | `DEMO-ADMIN`     | `demo.admin@example.test`     |
| Agent         | `DEMO-AGENT`     | `demo.agent@example.test`     |
| Requester     | `DEMO-REQUESTER` | `demo.requester@example.test` |

Opt in by setting `NODE_ENV=development`, `DEMO_USERS_ENABLED=true`, and `DEMO_USERS_PASSWORD` to a password of at least 12 characters, then run `pnpm seed`. For example, in PowerShell:

```powershell
$env:NODE_ENV = "development"
$env:DEMO_USERS_ENABLED = "true"
$env:DEMO_USERS_PASSWORD = "replace-with-a-local-password"
pnpm seed
```

Replace the example password with a private local password of at least 12 characters. The seed refuses to create demo accounts outside development and creates only the reserved demo IDs. On each enabled development seed, it synchronizes those demo accounts to `DEMO_USERS_PASSWORD`; the initial administrator password is not reset for an existing account. It creates sample tickets in open, in-progress, and waiting states, a linked Electrical ticket, a comment, a pending agent leave request, a completed work session awaiting review, a sample password-reset request, notifications, and activity/audit history. Reports use this data automatically. Attachments and push-device registrations require real storage and device tokens, so the seed leaves those integrations untouched. Do not use demo credentials in production.

If any initial administrator setting is missing or invalid, the seed reports the required variable names and exits before connecting to MongoDB. If the configured employee ID already belongs to a non-admin account in an institution, seeding stops with a conflict instead of silently treating that account as an administrator or promoting it.

If this database was seeded by an older version, change the password of every old sample account—especially `ADMIN`—before exposing the API publicly. The new seed does not replace passwords on existing accounts.

The TypeScript API foundation serves `/health` and `/api/v1/*` for migration work only. The current app uses `pnpm dev:api` or `pnpm start:api` and the JavaScript API. Work sessions are institution-scoped and support one active session per user, ticket links, automatic stop, correction requests, administrator review, and report export.

## Login and password recovery

Login returns the same response for unknown employee IDs and incorrect passwords. Reset requests also return a generic response and are rate limited. When SMTP is configured, the active JavaScript API sends a single-use reset link to the account email. Links expire after `PASSWORD_RESET_TTL_MINUTES` (default 60); new passwords require at least 12 characters, and successful reset invalidates existing sessions. Configure `SMTP_URL`, `SMTP_FROM`, and `AUTH_PUBLIC_URL`. Production startup requires SMTP and an HTTPS public URL. Administrator reset remains available as a fallback.

Browser sessions use an HttpOnly cookie with origin checks on state-changing requests. Native apps continue to use bearer tokens in platform secure storage. Deploy browser and API origins over HTTPS; configure exact CORS origins.

## Native push notifications

Signed-in native clients can register an Expo push token at `/api/notifications/push-token`; tokens are scoped to the authenticated user and institution and removed on sign-out. Ticket and leave notifications are durably queued with their in-app records and dispatched through Expo's push service with retries. Push previews contain only a generic update message; opening a ticket notification routes the user to the authorized ticket in the app. Configure a physical-device EAS build with APNs/FCM credentials and set `EXPO_PUBLIC_EAS_PROJECT_ID` in the front-end build environment. Web clients and simulators do not register device tokens.

## Attachment storage

New ticket attachments are streamed from temporary disk files to a private S3-compatible bucket; MongoDB stores attachment metadata, not the new file bytes. Set `S3_BUCKET` and `S3_REGION`; optionally set `S3_ENDPOINT` and `S3_FORCE_PATH_STYLE` for an S3-compatible provider. Supply `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` through the deployment secret manager when the provider does not use the runtime's default credentials. Grant the API only the required bucket read/write/delete permissions, keep public access disabled, and enable the provider's encryption and backup/versioning features as required by your retention policy. The object key is institution-prefixed, and downloads verify the requesting institution before reading it.

Uploads are limited to five files of up to 5 MB each per request, and the API checks PNG, JPEG, or PDF file signatures rather than trusting the browser MIME type. If S3 is not configured, upload requests fail explicitly with HTTP 503; existing MongoDB-backed attachments remain readable. This change does not migrate existing MongoDB attachment bytes to object storage. Plan and verify a separate, resumable migration before moving a large existing attachment collection.

## Request catalog administration

Administrators can manage departments, categories, services, and ticket priorities from the app's Request catalog screen. Ticket statuses are fixed and read-only: `open`, `in_progress`, `waiting`, `resolved`, and `closed`. The workflow is `open` → `in_progress` or `waiting` → `resolved` → `closed`; requesters may reopen their own resolved tickets, and administrators may reopen closed tickets. Tickets are not auto-closed. Existing tickets with legacy custom statuses are retained; an assigned agent or administrator can move them to `in_progress` or `waiting` to enter the standard workflow.

## Resolver ticket workflow

Agents (resolvers) can create tickets, assign tickets in their department to themselves or another department agent, and follow work by searching for a numeric ticket ID or ticket code. Administrators can assign a ticket to any available agent, including across departments; direct reassignment requires a 3–500 character explanation. Automatic assignment selects an agent in the ticket's department with the lowest priority-weighted active workload: low = 1, medium = 2, high = 3, critical = 4; custom or missing priorities default to 2. Ticket count and stable user ID break ties. Department-scoped database leases serialize concurrent automatic assignments across API instances. If no eligible resolver is available, the ticket stays unassigned and administrators receive an alert. Reassignment notes are recorded in ticket history and included in notifications to the current and previous resolver.

Resolvers and administrators can create a linked ticket for a different department from a ticket they can access. The linked work uses the same priority-weighted assignment rule, and the requesting and receiving teams are added as ticket participants so they can follow progress in their raised, assigned, or department dashboard queues. The dashboard has a dedicated linked-ticket section, and ticket detail pages show the parent and related department tickets. Dashboard, ticket detail, and administrator link status refresh automatically while open. The reason for the link appears in both ticket histories; the receiving resolver, relevant ticket participants, and administrators are notified of link creation and subsequent status, assignment, or comment updates. Administrators can review the source and linked ticket statuses, departments, link note, and ticket details in **People and access**.

Requesters can confirm the resolution of their own resolved tickets or reopen them to `open`; no other requester status transitions are allowed. Reopening clears the prior confirmation. Assigned agents and administrators can move active tickets through the standard workflow. Closing preserves the ticket's resolution timestamp; reopening clears it.

## Resolver leave

Agents can open **Resolver leave** from the dashboard and request time off using `YYYY-MM-DD` dates and 24-hour `HH:mm` times in the institution's time zone. The interval is continuous from the selected start date/time through the end date/time, even across multiple dates. Nonexistent local times during daylight-saving transitions are rejected. Requests stay pending until an administrator approves or declines them; a decline requires a short reason, and the resolver is notified of the decision. Requests that pass their end time without review expire and notify the resolver and administrators. Resolvers can withdraw pending or approved leave before it starts. Administrators can review all requests and cancel approved or active leave. The app sends in-app notifications when requests are submitted, approved, declined, withdrawn, expired, started, cancelled, or completed.

The API processes leave transitions at startup and checks on a one-minute schedule; failed checks are retried after one minute. Coverage and return work is limited to batches of 50 tickets, with per-ticket progress persisted so interrupted work resumes safely. On the start time, each unresolved ticket assigned to the resolver is moved to the least-loaded available agent in that ticket's department using priority-weighted workload. Requesters, administrators, the resolver on leave, and the covering agent receive in-app ticket notifications. Ticket lists and details identify the resolver who is away and show the covering resolver. If there is no available agent, the ticket remains assigned and administrators are notified that coverage is needed. Manual and automatic assignments exclude resolvers whose leave is currently active.

Unresolved covered tickets are returned to the original resolver after the leave end time. Resolved tickets keep their assignment history but no longer display the resolver as on leave. If an administrator cancels active leave, the same return behavior runs in bounded batches. A manual reassignment during leave ends automatic coverage for that ticket, so the system does not overwrite the administrator's later decision. Consecutive leave periods preserve the original coverage relationship. Concurrent leave submissions for the same resolver are serialized, including when MongoDB is running without transaction support.

## Operational reports

Administrators can export one CSV containing five datasets from **Operations**: ticket/SLA outcomes, leave coverage, staffing workload, work sessions, and audit activity. The export accepts an inclusive institution-local date range and retrieves rows in pages of 500; exports over 10,000 rows per dataset are rejected with a prompt to narrow the date range. The API report endpoints are `GET /api/admin/reports/{tickets-sla|leave-coverage|staffing|work-sessions|audit}` with `from`, `to`, `page`, and `limit` query parameters. Staffing scores use the same priority weights as automatic assignment. Audit rows include ticket activity, leave state changes, and timesheet review decisions.

Administrative user, reset-request, linked-ticket, leave, notification, and work-session lists accept `page` and `limit` and return a total with pagination metadata. Shared list endpoints default to 50 records per page and cap page size at 200; the app fetches agent directory pages when it needs a complete directory. Agent workload counts are grouped in one database aggregation rather than one query per agent.

## Active ticket SLA

The active JavaScript API accepts `TICKET_SLA_POLICIES` as a JSON object keyed by `low`, `medium`, `high`, and `critical`, with `responseTargetHours` and `resolutionTargetHours`. Optional overrides use keys such as `high:category:6` or `high:service:7`; service overrides take precedence over category and base-priority policy. Targets are wall-clock hours. At-risk notices use `SLA_AT_RISK_THRESHOLD_PERCENT` (default 80); the existing `TICKET_SLA_CHECK_INTERVAL_MS` controls the sweep. The first public agent comment meets the response target. When an agent moves a ticket to `waiting`, they choose requester, internal, or third-party; requester waiting pauses outstanding response and resolution clocks until the ticket leaves that state. Existing `expectedClosingDays` remains a fallback for tickets without a configured resolution target.

Production startup requires response and resolution targets for all four standard priorities. Values in `.env.example` are illustrative; replace them with approved institutional targets before production. The current active implementation uses wall-clock time. Business-hours calendars, holidays, and per-service/category SLA overrides are not implemented yet; do not describe these targets as business-hours SLAs. The TypeScript API has separate SLA models and jobs and remains migration work.
## Live updates

The API provides an authenticated, institution-scoped WebSocket at `/api/realtime`. Mobile and web clients use it to receive payload-free invalidation events after successful API writes, then refetch authorized data for the currently open screen. Connections reconnect with backoff and refresh on app foreground; when disconnected, data refreshes again on focus or foreground rather than polling. WebSocket ping/pong is used only to detect stale connections. The API does not poll the push queue: successful writes dispatch queued pushes immediately, and retry attempts are scheduled for each queued item's next eligible time. Leave-schedule processing also dispatches notifications it creates.

## Production recovery checks

Use a managed replica-set deployment with automated snapshots or point-in-time recovery. Back up every institution database, not only `MONGODB_DB`; tenant databases are named `<MONGODB_DB>_<institution-id>`. Back up/version the attachment bucket separately because new attachment bytes are outside MongoDB. Before release, restore a database snapshot and attachment sample into an isolated environment, verify tenant login, ticket/comment/attachment reads, and run the API test suite. Record restore time and recovery point against the organization's recovery targets. Set `BACKUP_RESTORE_VERIFIED_AT` and `ATTACHMENT_RESTORE_VERIFIED_AT` to the UTC dates of the latest successful database and attachment restore drills. The active API's `/api/health/ready` endpoint returns 503 in production if MongoDB is disconnected, transaction support is unavailable, or either restore date is missing or older than 90 days. These dates are operator attestations; they do not replace provider-side backup monitoring or an actual restore drill.

## Production transport

Terminate TLS at the API service or a trusted reverse proxy, and configure the client’s `EXPO_PUBLIC_API_URL` with that HTTPS origin. Set `CORS_ORIGINS` to a comma-separated list of exact HTTPS origins for the deployed web client (for example, `https://desk.example.com`). Production startup rejects a missing list, non-HTTPS origins, and URLs containing paths or query strings. Native clients do not send browser `Origin` headers and remain able to call the API; CORS is not an authentication control.

Never expose production login or bearer-token traffic over plain HTTP. Keep local `.env`, SQLite migration backups, and user data private and out of source control.
