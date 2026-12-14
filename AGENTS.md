<!-- Managed by agent: keep commands and paths aligned with the repository. Maintain AGENTS.md only; do not generate CLAUDE.md or GEMINI.md. -->
<!-- Last updated: 2026-12-10 -->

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

`npm run start:docker` starts this service with Floci and MongoDB. `npm run dev` is the host watcher when those containers are already running. See [README.md](./README.md).

`npm test` runs Vitest in UTC with coverage. `mongodb-memory-server` binds a local port; run it outside a sandbox if startup fails.

## Where to make changes

- **Routes:** [src/plugins/router.js](./src/plugins/router.js). [GET /health](./src/routes/health.js) stays unauthenticated. [GET /auth-check](./src/routes/auth-check.js) requires strategy `api-key-auth` and returns `{ message: 'success' }`. It exists so a valid `x-auth-token` can be accepted and a missing one rejected. Do not add a spreadsheet or status API here.
- **Auth:** [src/plugins/auth.js](./src/plugins/auth.js). `x-auth-token` or `Authorization: Basic` (password segment). Keys come from env vars starting with `WASTE_CLIENT_AUTH_`, loaded by `updateClientAuthKeys` in [src/config.js](./src/config.js).
- **Worker:** [src/backgroundProcessor.js](./src/backgroundProcessor.js) long-polls, logs the message body, and deletes the message. It does not parse a spreadsheet.
- **Startup:** [src/index.js](./src/index.js) calls `createServer()` before `startWorker()`, then `startServer(server)`. Server creation loads the TLS context used by MongoDB.
- **Config:** [src/config.js](./src/config.js). CDP sets `ENVIRONMENT`, `MONGO_URI`, `MONGO_DATABASE`, `SPREADSHEET_PROCESSOR_JOBS_SQS_QUEUE`, `SPREADSHEET_PROCESSOR_S3_BUCKET`, and `WASTE_CLIENT_AUTH_*`. Leave `SQS_ENDPOINT` unset in CDP. Local default queue is `http://127.0.0.1:4566/000000000000/spreadsheet-jobs`. `SPREADSHEET_PROCESSOR_S3_BUCKET` is configured only; nothing reads S3 yet.
- **Local AWS:** Floci, not LocalStack. [compose/floci/start.d/10-setup-resources.sh](./compose/floci/start.d/10-setup-resources.sh) creates bucket and queue `spreadsheet-jobs`. Compose points the app at `http://floci:4566`.

## Testing conventions

Keep tests beside the code as `*.test.js`. Route tests use `createServer()`, `server.initialize()`, and `server.inject()` without listening. Set `WASTE_CLIENT_AUTH_*` and call `updateClientAuthKeys()` before the request. Import [src/config.js](./src/config.js) after the Mongo memory server sets `MONGO_URI`.

**Changelog:** no tracked changelog file. PRs record the change in the description and git history.

## Boundaries

### Always

- Leave `GET /health` open for CDP.
- Register the auth plugin on the real server.
- Create the server before the worker.

### Ask first

- Dependencies, CDP workflow edits, and anything that parses a spreadsheet or calls Notify.

### Never

- Add `ENCRYPTION_KEY`, waste-movement-backend credentials, or frontend flag and allowlist changes.
- Swap Floci for LocalStack.
- Commit secrets.

## Scoped AGENTS.md

For CI and Sonar, read [.github/workflows/AGENTS.md](./.github/workflows/AGENTS.md).
