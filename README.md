# waste-movement-spreadsheet-proc

Hapi API and SQS worker in one process. The worker long-polls the spreadsheet jobs queue. For each message it writes an upload row, parses the workbook, submits it to waste-movement-backend, stores `{s3Key}-processed`, sends Gov Notify, and deletes the message. A transient waste-movement-backend or Notify error leaves the message on the queue.

- [Prerequisites](#prerequisites)
- [Run it locally](#run-it-locally)
  - [Check it](#check-it)
  - [Put a message on the queue](#put-a-message-on-the-queue)
  - [Poll upload status](#poll-upload-status)
  - [Run the process on the host](#run-the-process-on-the-host)
- [Tests and production mode](#tests-and-production-mode)
- [API endpoints](#api-endpoints)
- [Development helpers](#development-helpers)
  - [MongoDB Locks](#mongodb-locks)
  - [Proxy](#proxy)
- [Docker](#docker)
  - [Development image](#development-image)
  - [Production image](#production-image)
  - [Docker Compose](#docker-compose)
  - [Dependabot](#dependabot)
  - [SonarCloud](#sonarcloud)
- [Licence](#licence)
  - [About the licence](#about-the-licence)

## Prerequisites

- [Node.js](http://nodejs.org/) from [.nvmrc](./.nvmrc) (`nvm use`)
- [Docker](https://www.docker.com/)
- The AWS CLI is not required on the host. Compose includes the Floci image, which has the CLI.

## Run it locally

Run the service with Floci, MongoDB, and waste-movement-backend in Docker. From the repo root:

```bash
nvm use
npm ci
npm run start:docker
```

The app container mounts `./src` and reloads when those files change. It listens on port 3001 and polls `http://floci:4566/000000000000/spreadsheet-jobs`. Compose sets `WASTE_CLIENT_AUTH_LOCAL=local-dev-key` and points bulk upload at `http://waste-movement-backend:3002`. Floci creates that queue and the `spreadsheet-jobs` bucket from [compose/floci/start.d/10-setup-resources.sh](./compose/floci/start.d/10-setup-resources.sh), and Compose waits until both exist and Mongo is a primary before starting this container.

`GOV_NOTIFY_KEY` is not in the repo. Export it in the shell before `npm run start:docker` when you want a job to send mail. Without it, a job still parses and submits, then fails when it tries to send.

Optional git hooks: `npm run setup:husky`.

Stop everything with `npm run stop:docker`. Follow the service logs with `docker compose logs -f waste-movement-spreadsheet-proc`.

### Check it

The log line `Worker started. Polling for jobs...` means the worker is polling.

```bash
curl http://localhost:3001/health
curl -H 'x-auth-token: local-dev-key' http://localhost:3001/auth-check
```

`/health` returns `{ "message": "success" }` with no token. `/auth-check` returns the same body for that key, and `403` with `no valid auth token` when the header is missing or wrong. Any environment variable whose name starts with `WASTE_CLIENT_AUTH_` is an accepted key.

### Put a message on the queue

Send from the Floci container. The queue URL inside that container is `http://127.0.0.1:4566`.

Upload a workbook, then send one create message and one update message. `encryptedEmail` and `encryptedName` are the three-part AES-GCM arrays this service decrypts immediately before Notify. The local `ENCRYPTION_KEY` in [.env.example](./.env.example) is the key those arrays must match.

```bash
docker compose exec floci aws s3 cp /tmp/create.xlsx s3://spreadsheet-jobs/create.xlsx
docker compose exec floci aws sqs send-message \
  --endpoint-url http://127.0.0.1:4566 \
  --queue-url http://127.0.0.1:4566/000000000000/spreadsheet-jobs \
  --message-body '{"orgId":"org-1","referenceNumber":"ref-create","uploadId":"upload-create","uploadType":"create","s3Bucket":"spreadsheet-jobs","s3Key":"create.xlsx","filename":"create.xlsx","encryptedEmail":["..."],"encryptedName":["..."],"hasError":false}'
```

Use `uploadType` `update` and a different `s3Key` for the update. A message with `"hasError": true` sends the failed email and does not parse.

The service log should show `GRAFANA_REPORT >> spreadsheet_submission_processed` and then `Message deleted from queue`. The upload row in the `spreadsheets` collection ends as `succeeded` or `failed`. The processed workbook is `s3://spreadsheet-jobs/<s3Key>-processed`.

### Poll upload status

With the stack already running from [Run it locally](#run-it-locally), this script runs three create jobs: `test-resources/valid-spreadsheet.xlsx` succeeds, `test-resources/example-spreadsheet.xlsx` fails parsing, and `test-resources/example-spreadsheet-3.xlsx` parses and then fails submission. Each case starts polling the status endpoint before the message is queued, so a 404 can appear before the stored statuses. A one-row workbook often finishes in a few seconds, so send the message only after the poll loop is running.

```bash
nvm use
npm run status:local
```

The script uses organisation `0e21c477-8853-4589-990c-aa782b7431ee`, which is the local waste-movement-backend organisation in [compose.yml](./compose.yml), and `x-auth-token: local-dev-key`. Each run uses a new `referenceNumber`. `GOV_NOTIFY_KEY` is not required for this check: a successful submit is stored as `succeeded` before the email is sent.

A finished success response looks like `{ "status": "succeeded", "attempt": 1, "filename": "valid-spreadsheet.xlsx", "processedFileAvailable": true, "downloadPath": "/organisations/{orgId}/uploads/{referenceNumber}/file" }`. The parse-failure workbook fails local validation and must reach `failed` without `submitting`. The submission-failure workbook passes local validation and must still reach `failed` after the bulk API rejects it. The processor writes `failed` before `{s3Key}-processed`, so the script keeps polling until `processedFileAvailable` is true. After that, it follows `downloadPath`, writes the workbook to a temp file, checks that the download is a non-empty xlsx, and deletes that file.

### Run the process on the host

Use this when you want the Node process on the host. Start Floci and MongoDB, then the watcher:

```bash
cp .env.example .env
docker compose up floci mongodb waste-movement-backend waste-tracking-id-backend -d
npm run dev
```

`.env` is gitignored. `.env.example` holds the same local key and dummy AWS credentials. `npm run dev` loads `.env` when it exists. The convict defaults match this layout: MongoDB at `mongodb://127.0.0.1:27017/`, and the queue at `http://127.0.0.1:4566/000000000000/spreadsheet-jobs`.

## Tests and production mode

```bash
npm test
npm start
```

`npm test` runs Vitest in UTC with coverage. `npm start` runs the production entrypoint and still loads `.env` when it exists. Other scripts are in [package.json](./package.json).

## API endpoints

| Endpoint                                                    | Description                                                                                                                                                 |
| :---------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                               | Health check. Unauthenticated so CDP health checks succeed.                                                                                                 |
| `GET /auth-check`                                           | Returns `{ message: 'success' }` when `x-auth-token` or `Authorization: Basic` is valid.                                                                    |
| `GET /organisations/{orgId}/uploads/{referenceNumber}`      | Returns `{ status, attempt, filename, processedFileAvailable }` for that organisation. Adds `downloadPath` when `{s3Key}-processed` exists. 404 if unknown. |
| `GET /organisations/{orgId}/uploads/{referenceNumber}/file` | Streams the `{s3Key}-processed` workbook. 404 if the reference is unknown, belongs to another organisation, or the processed file does not exist.           |

## Development helpers

### MongoDB Locks

If you require a write lock for Mongo you can acquire it via `server.locker` or `request.locker`:

```javascript
async function doStuff(server) {
  const lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  try {
    // do stuff
  } finally {
    await lock.free()
  }
}
```

Keep it small and atomic.

You may use **using** for the lock resource management.
Note test coverage reports do not like that syntax.

```javascript
async function doStuff(server) {
  await using lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  // do stuff

  // lock automatically released
}
```

Helper methods are also available in `/src/helpers/mongo-lock.js`.

### Proxy

We are using forward-proxy which is set up by default. Services are automatically configured with the proxy environment variables when deployed.

Node.js 24 uses these variables to route outbound HTTP(S) requests through the proxy:

NODE_USE_ENV_PROXY=1
HTTPS_PROXY=...
NO_PROXY=...

No additional proxy configuration is required in the service.

## Docker

Build:

```bash
docker build --no-cache --tag waste-movement-spreadsheet-proc .
```

Run:

```bash
docker run -e PORT=3001 -p 3001:3001 waste-movement-spreadsheet-proc
```

### Docker Compose

[compose.yml](./compose.yml) runs Floci, Redis, MongoDB, and this service. Day-to-day local running is in [Run it locally](#run-it-locally).

| Variable                               | Purpose                                                                                                      |
| :------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `ENVIRONMENT`                          | CDP environment. `local` outside CDP.                                                                        |
| `MONGO_URI`, `MONGO_DATABASE`          | Tenant MongoDB. Host default is `mongodb://127.0.0.1:27017/` and database `waste-movement-spreadsheet-proc`. |
| `SPREADSHEET_PROCESSOR_JOBS_SQS_QUEUE` | Processor jobs queue. Host default is the Floci `spreadsheet-jobs` queue on port 4566.                       |
| `SQS_ENDPOINT`                         | Floci URL. Leave unset in CDP; the platform injects the regional endpoint.                                   |
| `SPREADSHEET_PROCESSOR_S3_BUCKET`      | Spreadsheet bucket. Local default `spreadsheet-jobs`. Nothing reads it yet.                                  |
| `AWS_REGION`                           | Defaults to `eu-west-2`.                                                                                     |
| `WASTE_CLIENT_AUTH_*`                  | API keys. Each variable with this prefix is an accepted key.                                                 |

### Dependabot

We have added an example dependabot configuration file to the repository. You can enable it by renaming
the [.github/example.dependabot.yml](.github/example.dependabot.yml) to `.github/dependabot.yml`

### SonarCloud

Instructions for setting up SonarCloud can be found in [sonar-project.properties](./sonar-project.properties)

## Licence

THIS INFORMATION IS LICENSED UNDER THE CONDITIONS OF THE OPEN GOVERNMENT LICENCE found at:

<http://www.nationalarchives.gov.uk/doc/open-government-licence/version/3>

The following attribution statement MUST be cited in your products and applications when using this information.

> Contains public sector information licensed under the Open Government license v3

### About the licence

The Open Government Licence (OGL) was developed by the Controller of Her Majesty's Stationery Office (HMSO) to enable
information providers in the public sector to license the use and re-use of their information under a common open
licence.

It is designed to encourage use and re-use of information freely and flexibly, with only a few conditions.
