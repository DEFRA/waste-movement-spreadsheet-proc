import process from 'node:process'

import { startWorker } from '#/backgroundProcessor.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { startServer } from '#/common/helpers/start-server.js'
import { createServer } from '#/server.js'

// createServer loads the TLS context used by MongoDB before the worker starts.
const server = await createServer()

startWorker().catch((error) => {
  const logger = createLogger()
  logger.info('Worker failed')
  logger.error(error)
  process.exitCode = 1
})

await startServer(server)

process.on('unhandledRejection', (error) => {
  const logger = createLogger()
  logger.info('Unhandled rejection')
  logger.error(error)
  process.exitCode = 1
})
