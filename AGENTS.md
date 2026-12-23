<!-- Managed by agent: keep commands and paths aligned with the repository. Maintain AGENTS.md only; do not generate CLAUDE.md or GEMINI.md. -->
<!-- Last updated: 2026-12-22 -->

# waste-movement-spreadsheet-proc

JavaScript ES modules. One process serves Hapi and long-polls SQS. There is no TypeScript build step.

**Precedence:** the closest `AGENTS.md` wins for its directory. Explicit user instructions take precedence.

## Commands

Run from the repository root with the Node version in [.nvmrc](./.nvmrc). Scripts are in [package.json](./package.json).

| Task      | Command                                     |
| --------- | ------------------------------------------- |
| Install   | `npm ci`                                    |
| Dev       | `npm run start:docker`                      |
| Stop      | `npm run stop:docker`                       |
| Host dev  | `npm run dev`                               |
| One test  | `npm test -- src/routes/auth-check.test.js` |
| All tests | `npm test`                                  |
| Format    | `npm run format:check`                      |
| Lint      | `npm run lint`                              |

`npm run start:docker` starts this service with Floci, MongoDB, and waste-movement-backend. `npm run dev` is the host watcher when those containers are already running. See [README.md](./README.md).

`npm test` runs Vitest in UTC with coverage. `mongodb-memory-server` binds a local port; run it outside a sandbox if startup fails.

## Where to make changes

- **Routes:** [src/plugins/router.js](./src/plugins/router.js). [GET /health](./src/routes/health.js) stays unauthenticated. [GET /auth-check](./src/routes/auth-check.js) requires strategy `api-key-auth` and returns `{ message: 'success' }`. It exists so a valid `x-auth-token` can be accepted and a missing one rejected. [GET /organisations/{orgId}/uploads/{referenceNumber}](./src/routes/upload-status.js) uses the same strategy and returns `{ status, attempt, filename, processedFileAvailable }`, plus `downloadPath` when `{s3Key}-processed` exists. Unknown references and another organisation's reference return 404. Do not stream the processed file from this route. [GET /organisations/{orgId}/uploads/{referenceNumber}/file](./src/routes/download-file.js) uses the same strategy and streams `{s3Key}-processed`. Unknown references, another organisation's reference, and a missing processed file return 404.
- **Auth:** [src/plugins/auth.js](./src/plugins/auth.js). `x-auth-token` or `Authorization: Basic` (password segment). Keys come from env vars starting with `WASTE_CLIENT_AUTH_`, loaded by `updateClientAuthKeys` in [src/config.js](./src/config.js).
- **Worker:** [src/backgroundProcessor.js](./src/backgroundProcessor.js) long-polls `SPREADSHEET_PROCESSOR_JOBS_SQS_QUEUE`. On dequeue it writes a `spreadsheets` row, including `attempt` from `ApproximateReceiveCount` (1 when that attribute is missing), parses the workbook in the sandbox, POSTs a create or PUTs an update to waste-movement-backend `/bulk/{referenceNumber}/movements/receive`, writes `{s3Key}-processed`, then sends Gov Notify. Decrypt email and name only inside that send. Delete the message after success or a permanent failure. Leave it on the queue when the error is `TransientApiError`. Receives 1 and 2 run the job. Receive 3 stores `attempt` 3, marks the upload failed, and does not parse.
- **Startup:** [src/index.js](./src/index.js) calls `createServer()` before `startWorker({ db: server.db })`, then `startServer(server)`. Server creation loads the TLS context used by MongoDB. The worker uses that Mongo client.
- **Config:** [src/config.js](./src/config.js). CDP sets `ENVIRONMENT`, `MONGO_URI`, `MONGO_DATABASE`, `SPREADSHEET_PROCESSOR_JOBS_SQS_QUEUE`, `SPREADSHEET_PROCESSOR_S3_BUCKET`, and `WASTE_CLIENT_AUTH_*`. Leave `SQS_ENDPOINT` and `S3_ENDPOINT` unset in CDP. Local defaults point at Floci on `127.0.0.1:4566`. Bulk upload, Notify templates, and `ENCRYPTION_KEY` have defaults that let an idle process boot when the env vars are unset. `GOV_NOTIFY_KEY` stays unset until a job must send mail.
- **Local AWS:** Floci, not LocalStack. [compose/floci/start.d/10-setup-resources.sh](./compose/floci/start.d/10-setup-resources.sh) creates bucket and queue `spreadsheet-jobs`. Compose points the app at `http://floci:4566` and at `http://waste-movement-backend:3002` with the local Basic credentials. MongoDB runs as a single-node replica set so waste-movement-backend can use it.

## Testing conventions

Keep tests beside the code as `*.test.js`. Route tests use `createServer()`, `server.initialize()`, and `server.inject()` without listening. Set `WASTE_CLIENT_AUTH_*` and call `updateClientAuthKeys()` before the request. Import [src/config.js](./src/config.js) after the Mongo memory server sets `MONGO_URI`.

**Changelog:** no tracked changelog file. PRs record the change in the description and git history.

## Boundaries

### Always

- Leave `GET /health` open for CDP.
- Register the auth plugin on the real server.
- Create the server before the worker.

### Ask first

- Dependencies and CDP workflow edits.

### Never

- Commit live `ENCRYPTION_KEY`, `GOV_NOTIFY_KEY`, or waste-movement-backend credentials. Local compose and `.env.example` use the same dummy Basic password as waste-organisation-backend.
- Add a frontend flag or allowlist change.
- Swap Floci for LocalStack.

## Scoped AGENTS.md

For CI and Sonar, read [.github/workflows/AGENTS.md](./.github/workflows/AGENTS.md).
