import hapiPino from 'hapi-pino'

import { logDestination, loggerOptions } from '#/plugins/logger-options.js'

export const requestLogger = {
  plugin: hapiPino,
  options: {
    ...loggerOptions(),
    stream: logDestination
  }
}
