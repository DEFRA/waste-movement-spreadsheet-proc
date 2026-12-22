import { HeadObjectCommand } from '@aws-sdk/client-s3'

const token = 'mytesttoken'
const s3Send = vi.fn()

vi.mock('#/backgroundProcessor.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    constructS3Client: () => ({ send: s3Send })
  }
})

const missingProcessedFile = () => {
  const error = new Error('NotFound')
  error.name = 'NotFound'
  error.$metadata = { httpStatusCode: 404 }
  return error
}

describe('GET /organisations/{orgId}/uploads/{referenceNumber}', () => {
  let server

  beforeAll(async () => {
    vi.stubEnv('WASTE_CLIENT_AUTH_TEST_TOKEN', token)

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

  beforeEach(async () => {
    s3Send.mockReset()
    s3Send.mockRejectedValue(missingProcessedFile())
    await server.db.collection('spreadsheets').deleteMany({})
  })

  const insertUpload = (overrides = {}) =>
    server.db.collection('spreadsheets').insertOne({
      organisationId: 'org-1',
      referenceNumber: 'ref-1',
      uploadId: 'upload-1',
      filename: 'create.xlsx',
      uploadStatus: 'parsing',
      attempt: 2,
      s3Bucket: 'spreadsheet-jobs',
      s3Key: 'uploads/create.xlsx',
      ...overrides
    })

  const getStatus = (url, headers = { 'x-auth-token': token }) =>
    server.inject({
      method: 'GET',
      url,
      headers
    })

  test('returns the stored status, attempt, and filename', async () => {
    await insertUpload()

    const response = await getStatus('/organisations/org-1/uploads/ref-1')

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({
      status: 'parsing',
      attempt: 2,
      filename: 'create.xlsx',
      processedFileAvailable: false
    })
    expect(s3Send).toHaveBeenCalledWith(expect.any(HeadObjectCommand))
    expect(s3Send.mock.calls[0][0].input).toEqual({
      Bucket: 'spreadsheet-jobs',
      Key: 'uploads/create.xlsx-processed'
    })
  })

  test('includes the download path when the processed object exists', async () => {
    await insertUpload()
    s3Send.mockResolvedValue({})

    const response = await getStatus('/organisations/org-1/uploads/ref-1')

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({
      status: 'parsing',
      attempt: 2,
      filename: 'create.xlsx',
      processedFileAvailable: true,
      downloadPath: '/organisations/org-1/uploads/ref-1/file'
    })
  })

  test('omits the download path when the processed object is absent', async () => {
    await insertUpload()

    const response = await getStatus('/organisations/org-1/uploads/ref-1')

    expect(response.statusCode).toBe(200)
    expect(response.result.processedFileAvailable).toBe(false)
    expect(response.result.downloadPath).toBeUndefined()
  })

  test('treats a missing s3Key as no processed file', async () => {
    await insertUpload({ s3Key: undefined, s3Bucket: undefined })

    const response = await getStatus('/organisations/org-1/uploads/ref-1')

    expect(response.statusCode).toBe(200)
    expect(response.result.processedFileAvailable).toBe(false)
    expect(response.result.downloadPath).toBeUndefined()
    expect(s3Send).not.toHaveBeenCalled()
  })

  test('returns 404 for an unknown reference number', async () => {
    const response = await getStatus('/organisations/org-1/uploads/missing')

    expect(response.statusCode).toBe(404)
  })

  test('returns 404 when the reference belongs to another organisation', async () => {
    await insertUpload()

    const response = await getStatus('/organisations/org-2/uploads/ref-1')

    expect(response.statusCode).toBe(404)
  })

  test('returns 403 without a valid API key', async () => {
    await insertUpload()

    const response = await getStatus('/organisations/org-1/uploads/ref-1', {})

    expect(response.statusCode).toBe(403)
    expect(response.result.message).toBe('no valid auth token')
  })

  test('GET /health stays open without a token', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/health'
    })

    expect(response.statusCode).toBe(200)
    expect(response.result).toEqual({ message: 'success' })
  })
})
