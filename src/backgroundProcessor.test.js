import { PutObjectCommand } from '@aws-sdk/client-s3'
import {
  DeleteMessageCommand,
  ReceiveMessageCommand
} from '@aws-sdk/client-sqs'

import { config } from '#/config.js'
import {
  PermanentApiError,
  TransientApiError
} from '#/common/helpers/exceptions.js'
import { bulkImport, bulkUpdate } from '#/services/bulkImport.js'
import { decrypt } from '#/services/decrypt.js'
import { sendEmail } from '#/services/notify/index.js'
import { downloadAndParseSpreadsheetInSandbox } from '#/services/spreadsheetSandbox.js'
import {
  constructSqsClient,
  deleteMessage,
  dispatchProcessJob,
  fetchS3Object,
  pollQueue,
  processSpreadsheetJob,
  receiveCount,
  startWorker
} from '#/backgroundProcessor.js'

vi.mock('#/services/spreadsheetSandbox.js', () => ({
  downloadAndParseSpreadsheetInSandbox: vi.fn()
}))

vi.mock('#/services/bulkImport.js', () => ({
  bulkImport: vi.fn(),
  bulkUpdate: vi.fn()
}))

vi.mock('#/services/notify/index.js', () => ({
  sendEmail: {
    sendSuccess: vi.fn(),
    sendFailed: vi.fn(),
    sendValidationFailed: vi.fn()
  }
}))

vi.mock('#/services/decrypt.js', () => ({
  decrypt: vi.fn((value) =>
    value?.[0] === 'email' ? 'ada@example.com' : '{"firstName":"Ada"}'
  )
}))

vi.mock('#/services/spreadsheetImport.js', () => ({
  updateCellContent: vi.fn(),
  updateErrors: vi.fn(),
  wasteTrackingIdsToCoords: vi.fn(() => []),
  workbookToByteArray: vi.fn(async () => Buffer.from('processed')),
  transformBulkApiErrors: vi.fn(() => [])
}))

vi.mock('#/services/spreadsheetImport/excel.js', () => ({
  readExcelBuffer: vi.fn(async () => ({ sheets: [] }))
}))

vi.mock('#/services/spreadsheetImport/worksheetMetadata.js', () => ({
  getWorksheetMeta: vi.fn(() => ({}))
}))

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}

const queueUrl = 'http://127.0.0.1:4566/000000000000/spreadsheet-jobs'

const memoryDb = () => {
  const docs = []
  const history = []
  return {
    docs,
    history,
    collection() {
      return {
        updateOne: async (filter, update) => {
          history.push(update.$set.uploadStatus)
          const index = docs.findIndex(
            (doc) =>
              doc.uploadId === filter.uploadId &&
              doc.organisationId === filter.organisationId
          )
          const next = {
            ...(index >= 0 ? docs[index] : {}),
            ...update.$set
          }
          if (index >= 0) {
            docs[index] = next
          } else {
            docs.push(next)
          }
        }
      }
    }
  }
}

const job = (overrides = {}) => ({
  orgId: 'org-1',
  referenceNumber: 'ref-1',
  uploadId: 'upload-1',
  uploadType: 'create',
  s3Bucket: 'spreadsheet-jobs',
  s3Key: 'uploads/create.xlsx',
  filename: 'create.xlsx',
  encryptedEmail: ['email', 'cipher', 'tag'],
  encryptedName: ['name', 'cipher', 'tag'],
  hasError: false,
  ...overrides
})

const message = (body) => ({
  Body: JSON.stringify(body),
  ReceiptHandle: 'handle-1'
})

const statuses = (db) => db.history

describe('spreadsheet job worker', () => {
  test('fetchS3Object concatenates the object body', async () => {
    const buf = await fetchS3Object(
      {
        send: async () => ({
          Body: [Buffer.from('ab'), Buffer.from('c')]
        })
      },
      'bucket',
      'key'
    )

    expect(buf.toString()).toBe('abc')
  })

  test('constructSqsClient returns a client that can send', () => {
    const client = constructSqsClient()

    expect(typeof client.send).toBe('function')
  })

  test('deleteMessage deletes the receipt handle', async () => {
    let sent

    await deleteMessage(
      {
        send: async (command) => {
          sent = command
        }
      },
      queueUrl,
      'handle-1',
      logger
    )

    expect(sent).toBeInstanceOf(DeleteMessageCommand)
    expect(sent.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'handle-1'
    })
    expect(logger.info).toHaveBeenCalledWith(
      'Message deleted from queue with handle handle-1'
    )
  })

  test('deleteMessage logs a delete failure and does not throw', async () => {
    await expect(
      deleteMessage(
        {
          send: async () => {
            throw new Error('denied')
          }
        },
        queueUrl,
        'handle-1',
        logger
      )
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error deleting message')
    )
  })

  test('pollQueue deletes a message that is not a spreadsheet job', async () => {
    const deleted = []

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            expect(command.input).toMatchObject({
              QueueUrl: queueUrl,
              MaxNumberOfMessages: 1,
              WaitTimeSeconds: 20,
              VisibilityTimeout: 600,
              MessageSystemAttributeNames: ['ApproximateReceiveCount']
            })
            return { Messages: [message({ smoke: true })] }
          }
          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      action: dispatchProcessJob({ send: vi.fn() }, memoryDb()),
      logger
    })

    expect(logger.info).toHaveBeenCalledWith('Received 1 message(s)')
    expect(deleted).toEqual(['handle-1'])
    expect(downloadAndParseSpreadsheetInSandbox).not.toHaveBeenCalled()
  })

  test('receiveCount reads ApproximateReceiveCount as a number', () => {
    expect(receiveCount({ Attributes: { ApproximateReceiveCount: '3' } })).toBe(
      3
    )
  })

  test('receiveCount treats a message without the attribute as the first receive', () => {
    expect(receiveCount({ Body: '{}' })).toBe(1)
  })

  test('pollQueue does not delete when the queue is empty', async () => {
    const send = vi.fn(async () => ({ Messages: [] }))

    await pollQueue({
      sqsClient: { send },
      queueUrl,
      action: vi.fn(),
      logger
    })

    expect(send).toHaveBeenCalledOnce()
    expect(logger.debug).toHaveBeenCalledWith('No messages in queue')
  })

  test('pollQueue logs a receive failure and does not throw', async () => {
    await expect(
      pollQueue({
        sqsClient: {
          send: async () => {
            throw new Error('unavailable')
          }
        },
        queueUrl,
        action: vi.fn(),
        logger
      })
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error polling queue')
    )
  })

  test('pollQueue keeps the message when the job throws TransientApiError', async () => {
    const deleted = []

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            return { Messages: [message(job())] }
          }
          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      action: async () => {
        throw new TransientApiError('Service Unavailable', { statusCode: 503 })
      },
      logger
    })

    expect(deleted).toEqual([])
  })

  test('pollQueue deletes the message when the job throws PermanentApiError', async () => {
    const deleted = []

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            return { Messages: [message(job())] }
          }
          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      action: async () => {
        throw new PermanentApiError('Bad Request', { statusCode: 400 })
      },
      logger
    })

    expect(deleted).toEqual(['handle-1'])
  })

  test('a hasError message sends the failed email and does not parse', async () => {
    const db = memoryDb()
    decrypt.mockClear()
    sendEmail.sendFailed.mockClear()

    await processSpreadsheetJob({ send: vi.fn() }, job({ hasError: true }), db)

    expect(downloadAndParseSpreadsheetInSandbox).not.toHaveBeenCalled()
    expect(decrypt).toHaveBeenCalledTimes(2)
    expect(sendEmail.sendFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'ada@example.com',
        referenceNumber: 'ref-1',
        filename: 'create.xlsx'
      })
    )
    expect(statuses(db)).toEqual(['received', 'failed'])
  })

  test('create submits with POST, writes the processed object, and records success', async () => {
    const db = memoryDb()
    const sent = []
    decrypt.mockClear()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{ yourUniqueReference: 'REF1' }],
      rowNumbers: { REF1: 2 },
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({
      movements: [{ wasteTrackingId: 'WT1' }]
    })

    await processSpreadsheetJob(
      {
        send: async (command) => {
          sent.push(command)
        }
      },
      job(),
      db
    )

    expect(downloadAndParseSpreadsheetInSandbox).toHaveBeenCalled()
    expect(
      downloadAndParseSpreadsheetInSandbox.mock.invocationCallOrder[0]
    ).toBeLessThan(decrypt.mock.invocationCallOrder[0])
    expect(bulkImport).toHaveBeenCalledWith(
      'ref-1',
      [{ yourUniqueReference: 'REF1' }],
      undefined,
      expect.anything()
    )
    expect(bulkUpdate).not.toHaveBeenCalled()
    expect(sent[0]).toBeInstanceOf(PutObjectCommand)
    expect(sent[0].input).toMatchObject({
      Bucket: 'spreadsheet-jobs',
      Key: 'uploads/create.xlsx-processed'
    })
    expect(sendEmail.sendSuccess).toHaveBeenCalled()
    expect(decrypt).toHaveBeenCalled()
    expect(statuses(db)).toEqual([
      'received',
      'parsing',
      'submitting',
      'succeeded'
    ])
  })

  test('a Notify failure after submit leaves the upload succeeded', async () => {
    const db = memoryDb()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{}],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({ movements: [{ wasteTrackingId: 'WT1' }] })
    sendEmail.sendSuccess.mockRejectedValueOnce(
      new PermanentApiError('Notify unavailable', { statusCode: 500 })
    )

    await processSpreadsheetJob(
      { send: async () => {} },
      job({ uploadId: 'upload-notify', traceId: 'trace-notify' }),
      db
    )

    expect(downloadAndParseSpreadsheetInSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ traceId: 'trace-notify' })
    )
    expect(sendEmail.sendFailed).toHaveBeenCalled()
    expect(statuses(db)).toEqual([
      'received',
      'parsing',
      'submitting',
      'succeeded'
    ])
  })

  test('update submits with PUT', async () => {
    const db = memoryDb()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{ wasteTrackingId: 'WT1' }],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkUpdate.mockResolvedValue({
      movements: [{ wasteTrackingId: 'WT1' }]
    })

    await processSpreadsheetJob(
      { send: async () => {} },
      job({
        uploadType: 'update',
        uploadId: 'upload-2',
        s3Key: 'uploads/update.xlsx'
      }),
      db
    )

    expect(bulkUpdate).toHaveBeenCalledWith(
      'ref-1',
      [{ wasteTrackingId: 'WT1' }],
      undefined,
      expect.anything()
    )
    expect(bulkImport).not.toHaveBeenCalled()
    expect(statuses(db).at(-1)).toBe('succeeded')
  })

  test('a transient bulk error leaves the message to be retried', async () => {
    const db = memoryDb()
    const deleted = []
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{}],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockRejectedValue(
      new TransientApiError('Service Unavailable', { statusCode: 503 })
    )

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            return {
              Messages: [message(job({ uploadId: 'upload-transient' }))]
            }
          }
          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      action: dispatchProcessJob({ send: async () => {} }, db),
      logger
    })

    expect(deleted).toEqual([])
    expect(sendEmail.sendFailed).not.toHaveBeenCalled()
    expect(statuses(db)).toContain('submitting')
    expect(statuses(db)).not.toContain('succeeded')
  })

  test('a workbook that fails validation sends the failed-with-file email', async () => {
    const db = memoryDb()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: true,
      errors: { sheet: ['bad'] },
      workbookBytes: Buffer.from('annotated')
    })

    await processSpreadsheetJob(
      { send: async () => {} },
      job({ uploadId: 'upload-invalid' }),
      db
    )

    expect(bulkImport).not.toHaveBeenCalled()
    expect(sendEmail.sendValidationFailed).toHaveBeenCalledWith(
      expect.objectContaining({ referenceNumber: 'ref-1' })
    )
    expect(statuses(db)).toContain('failed')
  })

  test('a permanent bulk failure sends the failed email and deletes the message', async () => {
    const db = memoryDb()
    const deleted = []
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{}],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({ failed: true })

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            return {
              Messages: [message(job({ uploadId: 'upload-api-failed' }))]
            }
          }
          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      action: dispatchProcessJob({ send: async () => {} }, db),
      logger
    })

    expect(sendEmail.sendFailed).toHaveBeenCalled()
    expect(deleted).toEqual(['handle-1'])
    expect(statuses(db).at(-1)).toBe('failed')
  })

  test('a message without S3 coordinates is a failed upload and is not parsed', async () => {
    const db = memoryDb()

    await processSpreadsheetJob(
      { send: vi.fn() },
      job({ uploadId: 'upload-nos3', s3Bucket: undefined, s3Key: undefined }),
      db
    )

    expect(downloadAndParseSpreadsheetInSandbox).not.toHaveBeenCalled()
    expect(sendEmail.sendFailed).not.toHaveBeenCalled()
    expect(statuses(db).at(-1)).toBe('failed')
  })

  test('bulk validation errors annotate the workbook and send the failed-with-file email', async () => {
    const db = memoryDb()
    const sent = []
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{}],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({ errors: [{ message: 'bad row' }] })

    await processSpreadsheetJob(
      {
        send: async (command) => {
          sent.push(command)
        }
      },
      job({ uploadId: 'upload-api-errors' }),
      db
    )

    expect(sendEmail.sendValidationFailed).toHaveBeenCalled()
    expect(sent[0].input.Key).toBe('uploads/create.xlsx-processed')
    expect(statuses(db).at(-1)).toBe('failed')
  })

  test('a poisoned parse is contained and the worker can take the next job', async () => {
    const db = memoryDb()
    downloadAndParseSpreadsheetInSandbox.mockRejectedValue(
      new Error(
        'Spreadsheet parse exceeded resource limits (signal: SIGKILL, code: null)'
      )
    )

    const result = await processSpreadsheetJob(
      { send: async () => {} },
      job({ uploadId: 'upload-poison' }),
      db
    )

    expect(result.logger).toBeDefined()
    expect(sendEmail.sendFailed).toHaveBeenCalled()
    expect(statuses(db)).toContain('failed')
  })

  test('startWorker polls the configured queue and then stops', async () => {
    const polled = []
    let running = true

    await startWorker({
      poll: async ({ queueUrl: url }) => {
        polled.push(url)
        running = false
      },
      pause: async () => {},
      shouldContinue: () => running,
      db: memoryDb()
    })

    expect(polled).toEqual([config.get('aws.sqsQueueUrl')])
  })
})
