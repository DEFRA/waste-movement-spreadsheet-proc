import { Readable } from 'node:stream'

import { GetObjectCommand } from '@aws-sdk/client-s3'

const token = 'mytesttoken'
const s3Send = vi.fn()
const processedBytes = Buffer.from('PK processed workbook')
const xlsxContentType =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

vi.mock('#/services/s3Client.js', () => ({
  constructS3Client: () => ({ send: s3Send })
}))

const missingProcessedFile = () => {
  const error = new Error('NotFound')
  error.name = 'NotFound'
  error.$metadata = { httpStatusCode: 404 }
  return error
}

describe('GET /organisations/{orgId}/uploads/{referenceNumber}/file', () => {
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
      uploadStatus: 'succeeded',
      attempt: 1,
      s3Bucket: 'spreadsheet-jobs',
      s3Key: 'uploads/create.xlsx',
      ...overrides
    })

  const getFile = (url, headers = { 'x-auth-token': token }) =>
    server.inject({
      method: 'GET',
      url,
      headers
    })

  const mockProcessedFile = () => {
    s3Send.mockResolvedValue({
      Body: Readable.from([processedBytes], { objectMode: false })
    })
  }

  test('streams the processed workbook', async () => {
    await insertUpload()
    mockProcessedFile()

    const response = await getFile('/organisations/org-1/uploads/ref-1/file')

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe(xlsxContentType)
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename=create.xlsx'
    )
    expect(response.rawPayload).toEqual(processedBytes)
    expect(s3Send).toHaveBeenCalledWith(expect.any(GetObjectCommand))
    expect(s3Send.mock.calls[0][0].input).toMatchObject({
      Bucket: 'spreadsheet-jobs',
      Key: 'uploads/create.xlsx-processed'
    })
  })

  test('escapes a double quote in the download filename', async () => {
    await insertUpload({ filename: 'quote"file.xlsx' })
    mockProcessedFile()

    const response = await getFile('/organisations/org-1/uploads/ref-1/file')

    expect(response.statusCode).toBe(200)
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="quote\\"file.xlsx"'
    )
  })

  test('streams the processed workbook for a failed upload', async () => {
    await insertUpload({ uploadStatus: 'failed' })
    mockProcessedFile()

    const response = await getFile('/organisations/org-1/uploads/ref-1/file')

    expect(response.statusCode).toBe(200)
    expect(response.rawPayload).toEqual(processedBytes)
  })

  test('returns 404 when the processed object is absent', async () => {
    await insertUpload()

    const response = await getFile('/organisations/org-1/uploads/ref-1/file')

    expect(response.statusCode).toBe(404)
  })

  test('returns 404 when s3Key is missing', async () => {
    await insertUpload({ s3Key: undefined, s3Bucket: undefined })

    const response = await getFile('/organisations/org-1/uploads/ref-1/file')

    expect(response.statusCode).toBe(404)
    expect(s3Send).not.toHaveBeenCalled()
  })

  test('returns 404 for an unknown reference number', async () => {
    const response = await getFile('/organisations/org-1/uploads/missing/file')

    expect(response.statusCode).toBe(404)
  })

  test('returns 404 when the reference belongs to another organisation', async () => {
    await insertUpload()

    const response = await getFile('/organisations/org-2/uploads/ref-1/file')

    expect(response.statusCode).toBe(404)
  })

  test('returns 403 without a valid API key', async () => {
    await insertUpload()

    const response = await getFile(
      '/organisations/org-1/uploads/ref-1/file',
      {}
    )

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
