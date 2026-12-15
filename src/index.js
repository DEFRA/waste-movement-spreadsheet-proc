import process from 'node:process'

import { startWorker } from '#/backgroundProcessor.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { startServer } from '#/common/helpers/start-server.js'
import { config } from '#/config.js'
import { createServer } from '#/server.js'

if (process.env.NODE_ENV !== 'test') {
  process.env.TZ = config.get('bulkUpload.spreadsheetTimezone')
}

// createServer loads the TLS context used by MongoDB before the worker starts.
const server = await createServer()

// The worker polls until the process exits, so it must not be awaited.
// eslint-disable-next-line no-void -- Sonar requires void for this floating promise
void startWorker({ db: server.db })

await startServer(server)

process.on('unhandledRejection', (error) => {
  const logger = createLogger()
  logger.info('Unhandled rejection')
  logger.error(error)
  process.exitCode = 1
})
