import { apiKeyAuthStrategy } from '#/plugins/auth.js'

export const authCheck = {
  method: 'GET',
  path: '/auth-check',
  options: {
    auth: apiKeyAuthStrategy
  },
  handler: (_request, h) => h.response({ message: 'success' })
}
