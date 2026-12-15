const db = { name: 'spreadsheets' }

const { createServer, startServer, startWorker } = vi.hoisted(() => ({
  createServer: vi.fn(async () => ({ started: true, db })),
  startServer: vi.fn(async () => {}),
  startWorker: vi.fn(() => Promise.resolve())
}))

vi.mock('#/server.js', () => ({ createServer }))
vi.mock('#/common/helpers/start-server.js', () => ({ startServer }))
vi.mock('#/backgroundProcessor.js', () => ({ startWorker }))

describe('app entry point', () => {
  test('creates the server, starts the worker, then starts listening', async () => {
    await import('#/index.js')

    expect(createServer).toHaveBeenCalledOnce()
    expect(startWorker).toHaveBeenCalledWith({ db })
    expect(startServer).toHaveBeenCalledWith({ started: true, db })
    expect(startWorker.mock.invocationCallOrder[0]).toBeLessThan(
      startServer.mock.invocationCallOrder[0]
    )
  })
})
