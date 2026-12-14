const token = 'mytesttoken'

const basicHeader = (username, password) =>
  `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`

describe('API key auth', () => {
  let server

  beforeAll(async () => {
    vi.stubEnv('WASTE_CLIENT_AUTH_TEST_TOKEN', token)

    // Import after vitest-mongodb has set MONGO_URI. Convict reads env at load.
    const { updateClientAuthKeys } = await import('#/config.js')
    const { createServer } = await import('#/server.js')
    updateClientAuthKeys()

    server = await createServer()
    await server.initialize()
  })

  afterAll(async () => {
    await server.stop({ timeout: 1000 })
    vi.unstubAllEnvs()
    const { updateClientAuthKeys } = await import('#/config.js')
    updateClientAuthKeys()
  })

  test('GET /health stays open without a token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/health'
    })

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({ message: 'success' })
  })

  test('GET /auth-check accepts a valid x-auth-token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/auth-check',
      headers: {
        'x-auth-token': token
      }
    })

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({ message: 'success' })
  })

  test('GET /auth-check accepts the password from an Authorization Basic header', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/auth-check',
      headers: {
        authorization: basicHeader('user', token)
      }
    })

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({ message: 'success' })
  })

  test('GET /auth-check rejects a request without a token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/auth-check'
    })

    expect(response.statusCode).toBe(403)
    expect(response.result.message).toBe('no valid auth token')
  })

  test('GET /auth-check rejects an unknown token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/auth-check',
      headers: {
        'x-auth-token': 'not-a-client-key'
      }
    })

    expect(response.statusCode).toBe(403)
    expect(response.result.message).toBe('no valid auth token')

    const { config } = await import('#/config.js')
    expect(config.get('auth.clients')).toContain(token)
  })
})
