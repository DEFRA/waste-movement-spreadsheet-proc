import { pino } from 'pino'

import { logDestination, loggerOptions } from '#/plugins/logger-options.js'

const logger = pino(loggerOptions(), logDestination)

export function createLogger(traceId) {
  if (!traceId) {
    return logger
  }
  return pino(loggerOptions(traceId), logDestination)
}
