import { pino } from 'pino'
import { ecsFormat } from '@elastic/ecs-pino-format'
import { setAuditDestination } from '@defra/cdp-auditing'
import { config } from '#/config.js'
import { getTraceId } from '@defra/hapi-tracing'

const logConfig = config.get('log')
const serviceName = config.get('serviceName')
const serviceVersion = config.get('serviceVersion')

const formatters = {
  ecs: {
    ...ecsFormat({
      serviceVersion,
      serviceName
    })
  },
  'pino-pretty': { transport: { target: 'pino-pretty' } }
}

export const loggerOptions = (traceId) => ({
  enabled: logConfig.isEnabled,
  ignorePaths: ['/health'],
  redact: {
    paths: logConfig.redact,
    remove: true
  },
  level: logConfig.level,
  ...formatters[logConfig.format],
  nesting: true,
  mixin() {
    const mixinValues = {}
    const id = traceId || getTraceId()
    if (id) {
      mixinValues.trace = { id }
    }
    return mixinValues
  }
})

export const logDestination =
  logConfig.format === 'ecs'
    ? pino.destination({ fd: 1, sync: false })
    : undefined

if (logDestination) {
  setAuditDestination(logDestination)
}
