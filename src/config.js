import convict from 'convict'
import convictFormatWithValidator from 'convict-format-with-validator'

import { convictValidateMongoUri } from '#/common/helpers/convict/validate-mongo-uri.js'

convict.addFormat(convictValidateMongoUri)
convict.addFormats(convictFormatWithValidator)

const isProduction = process.env.NODE_ENV === 'production'
const isTest = process.env.NODE_ENV === 'test'
const isLocalEnvironment =
  !process.env.ENVIRONMENT || process.env.ENVIRONMENT === 'local'

export const config = convict({
  serviceVersion: {
    doc: 'The service version, this variable is injected into your docker container in CDP environments',
    format: String,
    nullable: true,
    default: null,
    env: 'SERVICE_VERSION'
  },
  host: {
    doc: 'The IP address to bind',
    format: 'ipaddress',
    default: '0.0.0.0',
    env: 'HOST'
  },
  port: {
    doc: 'The port to bind',
    format: 'port',
    default: 3001,
    env: 'PORT'
  },
  serviceName: {
    doc: 'Api Service Name',
    format: String,
    default: 'waste-movement-spreadsheet-proc'
  },
  cdpEnvironment: {
    doc: 'The CDP environment the app is running in. With the addition of "local" for local development',
    format: [
      'local',
      'infra-dev',
      'management',
      'dev',
      'test',
      'perf-test',
      'ext-test',
      'prod'
    ],
    default: 'local',
    env: 'ENVIRONMENT'
  },
  log: {
    isEnabled: {
      doc: 'Is logging enabled',
      format: Boolean,
      default: !isTest,
      env: 'LOG_ENABLED'
    },
    level: {
      doc: 'Logging level',
      format: ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'],
      default: 'info',
      env: 'LOG_LEVEL'
    },
    format: {
      doc: 'Format to output logs in',
      format: ['ecs', 'pino-pretty'],
      default: isProduction ? 'ecs' : 'pino-pretty',
      env: 'LOG_FORMAT'
    },
    redact: {
      doc: 'Log paths to redact',
      format: Array,
      default: isProduction
        ? ['req.headers.authorization', 'req.headers.cookie', 'res.headers']
        : ['req', 'res', 'responseTime']
    }
  },
  mongo: {
    mongoUrl: {
      doc: 'URI for mongodb',
      format: String,
      default: 'mongodb://127.0.0.1:27017/',
      env: 'MONGO_URI'
    },
    databaseName: {
      doc: 'database for mongodb',
      format: String,
      default: 'waste-movement-spreadsheet-proc',
      env: 'MONGO_DATABASE'
    },
    mongoOptions: {
      retryWrites: {
        doc: 'Enable Mongo write retries, overrides mongo URI when set.',
        format: Boolean,
        default: null,
        nullable: true,
        env: 'MONGO_RETRY_WRITES'
      },
      readPreference: {
        doc: 'Mongo read preference, overrides mongo URI when set.',
        format: [
          'primary',
          'primaryPreferred',
          'secondary',
          'secondaryPreferred',
          'nearest'
        ],
        default: null,
        nullable: true,
        env: 'MONGO_READ_PREFERENCE'
      }
    }
  },
  httpProxy: {
    doc: 'HTTP Proxy URL',
    format: String,
    nullable: true,
    default: null,
    env: 'HTTP_PROXY'
  },
  tracing: {
    header: {
      doc: 'CDP tracing header name',
      format: String,
      default: 'x-cdp-request-id',
      env: 'TRACING_HEADER'
    }
  },
  auth: {
    clients: {
      doc: 'API client pre-shared keys, loaded from WASTE_CLIENT_AUTH_* environment variables',
      format: Array,
      default: []
    }
  },
  aws: {
    region: {
      doc: 'AWS region',
      format: String,
      default: 'eu-west-2',
      env: 'AWS_REGION'
    },
    sqsEndpoint: {
      doc: 'SQS endpoint. Leave unset in CDP so the AWS SDK uses the regional endpoint. Set to the Floci URL locally.',
      format: String,
      nullable: true,
      default: isLocalEnvironment ? 'http://127.0.0.1:4566' : null,
      env: 'SQS_ENDPOINT'
    },
    sqsQueueUrl: {
      doc: 'SQS queue URL for spreadsheet processor jobs',
      format: String,
      default: 'http://127.0.0.1:4566/000000000000/spreadsheet-jobs',
      env: 'SPREADSHEET_PROCESSOR_JOBS_SQS_QUEUE'
    },
    s3Bucket: {
      doc: 'S3 bucket for spreadsheet uploads',
      format: String,
      default: 'spreadsheet-jobs',
      env: 'SPREADSHEET_PROCESSOR_S3_BUCKET'
    }
  }
})

export const updateClientAuthKeys = () => {
  const apiKeys = Object.entries(process.env)
    .filter(([key]) => key.startsWith('WASTE_CLIENT_AUTH_'))
    .map(([, value]) => value)

  config.set('auth.clients', apiKeys)
}

updateClientAuthKeys()

config.validate({ allowed: 'strict' })
