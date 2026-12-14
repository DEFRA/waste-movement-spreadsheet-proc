const { createServer, startServer, startWorker } = vi.hoisted(() => ({
  createServer: vi.fn(async () => ({ started: true })),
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
    expect(startWorker).toHaveBeenCalledOnce()
    expect(startServer).toHaveBeenCalledWith({ started: true })
    expect(startWorker.mock.invocationCallOrder[0]).toBeLessThan(
      startServer.mock.invocationCallOrder[0]
    )
  })
})
