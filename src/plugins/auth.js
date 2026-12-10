import Boom from '@hapi/boom'

import { config } from '#/config.js'

const parseApiKey = (header) => {
  if (!header) {
    return undefined
  }

  if (header.startsWith('Basic ')) {
    const encoded = header.split(' ')[1]
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    return decoded.split(':').at(-1)
  }

  return header
}

const authScheme = (_server, _options) => ({
  authenticate: async (request, h) => {
    const apiKey = parseApiKey(
      request?.headers['x-auth-token'] || request?.headers.authorization
    )

    if (config?.get('auth.clients')?.includes(apiKey)) {
      return h.authenticated({ credentials: { valid: true } })
    }

    throw Boom.forbidden('no valid auth token')
  }
})

export const apiKeyAuthStrategy = 'api-key-auth'

export const authentication = {
  plugin: {
    name: 'auth',
    version: '1.0.0',
    register: async function (server, _options) {
      server.auth.scheme('api-key-authentication', authScheme)
      server.auth.strategy(apiKeyAuthStrategy, 'api-key-authentication', {})
    }
  }
}
