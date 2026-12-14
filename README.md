# waste-movement-spreadsheet-proc

Hapi API and SQS worker in one process. The worker long-polls the spreadsheet jobs queue, logs the message body, and deletes the message. It does not parse a spreadsheet yet.

- [Prerequisites](#prerequisites)
- [Run it locally](#run-it-locally)
  - [Check it](#check-it)
  - [Put a message on the queue](#put-a-message-on-the-queue)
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
- The AWS CLI, only if you want to put a message on the local queue

## Run it locally

Run the service with Floci and MongoDB in Docker. From the repo root:

```bash
nvm use
npm ci
npm run start:docker
```

The app container mounts `./src` and reloads when those files change. It listens on port 3001 and polls `http://floci:4566/000000000000/spreadsheet-jobs`. Compose sets `WASTE_CLIENT_AUTH_LOCAL=local-dev-key`. Floci creates that queue and the `spreadsheet-jobs` bucket from [compose/floci/start.d/10-setup-resources.sh](./compose/floci/start.d/10-setup-resources.sh), and Compose waits until both exist and Mongo accepts connections before starting this container.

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

Floci is published on the host at port 4566. Send from the host to that URL; it is the same queue the container polls.

```bash
AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=eu-west-2 \
  aws sqs send-message \
  --endpoint-url http://127.0.0.1:4566 \
  --queue-url http://127.0.0.1:4566/000000000000/spreadsheet-jobs \
  --message-body '{"smoke":true}'
```

The service log should show `Received queue message: {"smoke":true}` and then `Message deleted from queue`. The worker does not parse the body.

### Run the process on the host

Use this when you want the Node process on the host. Start Floci and MongoDB, then the watcher:

```bash
cp .env.example .env
docker compose up floci mongodb -d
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

| Endpoint          | Description                                                                              |
| :---------------- | :--------------------------------------------------------------------------------------- |
| `GET /health`     | Health check. Unauthenticated so CDP health checks succeed.                              |
| `GET /auth-check` | Returns `{ message: 'success' }` when `x-auth-token` or `Authorization: Basic` is valid. |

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
