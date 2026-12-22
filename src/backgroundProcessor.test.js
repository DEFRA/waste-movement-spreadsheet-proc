import { PutObjectCommand } from '@aws-sdk/client-s3'
import {
  ChangeMessageVisibilityCommand,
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
  MAX_RECEIVES,
  constructSqsClient,
  deleteMessage,
  dispatchAbandonJob,
  dispatchProcessJob,
  fetchS3Object,
  pollQueue,
  processMessage,
  processSpreadsheetJob,
  receiveCount,
  receiveMessage,
  releaseMessage,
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

const jobLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}))

vi.mock('#/common/helpers/logging/logger.js', () => ({
  createLogger: () => jobLogger
}))

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}

const queueUrl = 'http://127.0.0.1:4566/000000000000/spreadsheet-jobs'

/*
 * A stand-in queue: a receive returns `messages`, and the client records every
 * command it is sent and every receipt handle it is asked to delete or release.
 * `fail` makes every command throw that error.
 */
const fakeQueue = ({ messages = [], fail } = {}) => {
  const sent = []
  const deleted = []
  const released = []
  const client = {
    send: async (command) => {
      sent.push(command)
      if (fail) {
        throw fail
      }
      if (command instanceof ReceiveMessageCommand) {
        return { Messages: messages }
      }
      if (command instanceof ChangeMessageVisibilityCommand) {
        released.push(command.input.ReceiptHandle)
        return {}
      }
      deleted.push(command.input.ReceiptHandle)
      return {}
    }
  }
  return { client, url: queueUrl, sent, deleted, released }
}

const lastReceive = (body) => ({
  ...message(body),
  Attributes: { ApproximateReceiveCount: String(MAX_RECEIVES) }
})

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

  test('receiveMessage asks for one message with its receive count', async () => {
    const smoke = message({ smoke: true })
    const queue = fakeQueue({ messages: [smoke] })

    await expect(receiveMessage(queue)).resolves.toBe(smoke)

    const [command] = queue.sent
    expect(command).toBeInstanceOf(ReceiveMessageCommand)
    expect(command.input).toMatchObject({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 20,
      VisibilityTimeout: 600,
      MessageSystemAttributeNames: ['ApproximateReceiveCount']
    })
  })

  test('receiveMessage returns undefined when the queue is empty', async () => {
    await expect(receiveMessage(fakeQueue())).resolves.toBeUndefined()
  })

  test('deleteMessage deletes the message by its receipt handle', async () => {
    const queue = fakeQueue()

    await deleteMessage(queue, message(job()), logger)

    const [command] = queue.sent
    expect(command).toBeInstanceOf(DeleteMessageCommand)
    expect(command.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'handle-1'
    })
    expect(logger.info).toHaveBeenCalledWith(
      'Message deleted from queue with handle handle-1'
    )
  })

  test('deleteMessage logs a delete failure and does not throw', async () => {
    const queue = fakeQueue({ fail: new Error('denied') })

    await expect(
      deleteMessage(queue, message(job()), logger)
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error deleting message')
    )
  })

  test('processMessage deletes the message after the action succeeds, logging with its logger', async () => {
    const queue = fakeQueue()
    const action = vi.fn(async () => ({ logger }))

    await processMessage({ queue, message: message(job()), action })

    expect(action).toHaveBeenCalledWith(message(job()))
    expect(queue.deleted).toEqual(['handle-1'])
    expect(logger.info).toHaveBeenCalledWith(
      'Message deleted from queue with handle handle-1'
    )
  })

  test('releaseMessage makes the message visible again at once', async () => {
    const queue = fakeQueue()

    await releaseMessage(queue, message(job()), logger)

    const [command] = queue.sent
    expect(command).toBeInstanceOf(ChangeMessageVisibilityCommand)
    expect(command.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'handle-1',
      VisibilityTimeout: 0
    })
  })

  test('releaseMessage logs a failure and does not throw', async () => {
    const queue = fakeQueue({ fail: new Error('denied') })

    await expect(
      releaseMessage(queue, message(job()), logger)
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error releasing message')
    )
  })

  test('processMessage runs the action on a receive before the last', async () => {
    const queue = fakeQueue()
    const action = vi.fn(async () => ({ logger }))
    const abandon = vi.fn()

    await processMessage({
      queue,
      message: {
        ...message(job()),
        Attributes: { ApproximateReceiveCount: String(MAX_RECEIVES - 1) }
      },
      action,
      abandon
    })

    expect(action).toHaveBeenCalled()
    expect(abandon).not.toHaveBeenCalled()
    expect(queue.deleted).toEqual(['handle-1'])
  })

  test('processMessage abandons and releases the message on the last receive, without running the action', async () => {
    const queue = fakeQueue()
    const action = vi.fn()
    const abandon = vi.fn(async () => {})

    await processMessage({
      queue,
      message: lastReceive(job()),
      action,
      abandon
    })

    expect(action).not.toHaveBeenCalled()
    expect(abandon).toHaveBeenCalledWith(lastReceive(job()))
    expect(queue.deleted).toEqual([])
    expect(queue.released).toEqual(['handle-1'])
  })

  test('processMessage still releases the message when abandoning it throws', async () => {
    const queue = fakeQueue()

    await processMessage({
      queue,
      message: lastReceive(job()),
      action: vi.fn(),
      abandon: async () => {
        throw new Error('mongo unavailable')
      }
    })

    expect(queue.deleted).toEqual([])
    expect(queue.released).toEqual(['handle-1'])
  })

  test('the last receive of a spreadsheet job fails the upload and sends the failed email without parsing', async () => {
    // The earlier receives saved the upload and got as far as parsing.
    const db = memoryDb()
    db.docs.push({
      uploadId: 'upload-exhausted',
      organisationId: 'org-1',
      uploadStatus: 'parsing'
    })
    const queue = fakeQueue({
      messages: [lastReceive(job({ uploadId: 'upload-exhausted' }))]
    })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: vi.fn() }, db),
      abandon: dispatchAbandonJob(db),
      logger
    })

    expect(downloadAndParseSpreadsheetInSandbox).not.toHaveBeenCalled()
    expect(statuses(db)).toEqual(['failed'])
    expect(db.docs).toEqual([
      expect.objectContaining({
        uploadId: 'upload-exhausted',
        organisationId: 'org-1',
        uploadStatus: 'failed'
      })
    ])
    expect(sendEmail.sendFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'ada@example.com',
        referenceNumber: 'ref-1',
        filename: 'create.xlsx'
      })
    )
    expect(queue.deleted).toEqual([])
    expect(queue.released).toEqual(['handle-1'])
  })

  test('a poisoned file is parsed on the receives before the last and never again', async () => {
    const db = memoryDb()
    const poisoned = job({
      uploadId: 'upload-poisoned',
      s3Key: 'test-resources/poisoned/15GBRAM.xlsx',
      filename: '15GBRAM.xlsx'
    })
    /*
     * A crashed worker (e.g. exceljs running out of memory) never reaches its own error handling, so SQS just
     * redelivers. TransientApiError is the nearest stand-in here: it leaves the message on the queue without a
     * final email.
     */
    downloadAndParseSpreadsheetInSandbox.mockRejectedValue(
      new TransientApiError('Worker crashed while parsing', {})
    )
    const action = dispatchProcessJob({ send: vi.fn() }, db)
    const abandon = dispatchAbandonJob(db)
    const queues = []

    // SQS redelivers the same message with a higher ApproximateReceiveCount each time.
    for (let receives = 1; receives <= MAX_RECEIVES; receives++) {
      const queue = fakeQueue({
        messages: [
          {
            ...message(poisoned),
            Attributes: { ApproximateReceiveCount: String(receives) }
          }
        ]
      })
      queues.push(queue)
      await pollQueue({ queue, action, abandon, logger })
    }

    // Parsed on receives 1 and 2 only. The last receive does not parse.
    expect(downloadAndParseSpreadsheetInSandbox).toHaveBeenCalledTimes(
      MAX_RECEIVES - 1
    )
    const [first, second, last] = queues
    expect(first.deleted).toEqual([])
    expect(second.deleted).toEqual([])
    expect(last.deleted).toEqual([])
    expect(last.released).toEqual(['handle-1'])

    // The user hears nothing until the last receive, then gets exactly one failed email.
    expect(sendEmail.sendFailed).toHaveBeenCalledTimes(1)
    expect(statuses(db).at(-1)).toBe('failed')
  })

  test('pollQueue processes a spreadsheet job and deletes the message', async () => {
    const db = memoryDb()
    const queue = fakeQueue({ messages: [message(job({ hasError: true }))] })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: vi.fn() }, db),
      abandon: dispatchAbandonJob(db),
      logger
    })

    expect(logger.info).toHaveBeenCalledWith('Received 1 message(s)')
    expect(statuses(db)).toEqual(['received', 'failed'])
    expect(queue.deleted).toEqual(['handle-1'])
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
    const queue = fakeQueue()
    const action = vi.fn()

    await pollQueue({ queue, action, logger })

    expect(queue.sent).toHaveLength(1)
    expect(action).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledWith('No messages in queue')
  })

  test('pollQueue logs a receive failure and does not throw', async () => {
    const queue = fakeQueue({ fail: new Error('unavailable') })

    await expect(
      pollQueue({ queue, action: vi.fn(), logger })
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error polling queue')
    )
  })

  test('pollQueue keeps the message when the job throws TransientApiError', async () => {
    const queue = fakeQueue({ messages: [message(job())] })

    await pollQueue({
      queue,
      action: async () => {
        throw new TransientApiError('Service Unavailable', { statusCode: 503 })
      },
      logger
    })

    expect(queue.deleted).toEqual([])
  })

  test('pollQueue deletes the message when the job throws PermanentApiError', async () => {
    const queue = fakeQueue({ messages: [message(job())] })

    await pollQueue({
      queue,
      action: async () => {
        throw new PermanentApiError('Bad Request', { statusCode: 400 })
      },
      logger
    })

    expect(queue.deleted).toEqual(['handle-1'])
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

  test('a MOVEMENTS_NOT_CREATED response is logged as already received', async () => {
    const db = memoryDb()
    jobLogger.info.mockClear()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{ yourUniqueReference: 'REF1' }],
      rowNumbers: { REF1: 2 },
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({
      status: 'MOVEMENTS_NOT_CREATED',
      movements: [{ wasteTrackingId: 'WT1' }]
    })

    await processSpreadsheetJob(
      { send: async () => {} },
      job({ uploadId: 'upload-idempotent' }),
      db
    )

    expect(jobLogger.info).toHaveBeenCalledWith(
      'ReferenceNumber: ref-1 organisationId: org-1 - 1 waste movement records were not created (MOVEMENTS_NOT_CREATED)'
    )
    expect(jobLogger.info).not.toHaveBeenCalledWith(
      expect.stringContaining('created successfully')
    )
    expect(jobLogger.info).not.toHaveBeenCalledWith(
      { organisationId: 'org-1', referenceNumber: 'ref-1' },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> success'
    )
  })

  test('a NO_MOVEMENTS_UPDATED response is logged as already updated', async () => {
    const db = memoryDb()
    jobLogger.info.mockClear()
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{ wasteTrackingId: 'WT1' }],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkUpdate.mockResolvedValue({
      status: 'NO_MOVEMENTS_UPDATED',
      movements: [{}]
    })

    await processSpreadsheetJob(
      { send: async () => {} },
      job({ uploadType: 'update', uploadId: 'upload-idempotent-update' }),
      db
    )

    expect(jobLogger.info).toHaveBeenCalledWith(
      'ReferenceNumber: ref-1 organisationId: org-1 - 1 waste movement records were not updated (NO_MOVEMENTS_UPDATED)'
    )
    expect(jobLogger.info).not.toHaveBeenCalledWith(
      expect.stringContaining('created successfully')
    )
    expect(jobLogger.info).not.toHaveBeenCalledWith(
      { organisationId: 'org-1', referenceNumber: 'ref-1' },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> success'
    )
    expect(statuses(db).at(-1)).toBe('succeeded')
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
    const queue = fakeQueue({
      messages: [message(job({ uploadId: 'upload-transient' }))]
    })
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
      queue,
      action: dispatchProcessJob({ send: async () => {} }, db),
      logger
    })

    expect(queue.deleted).toEqual([])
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
    const queue = fakeQueue({
      messages: [message(job({ uploadId: 'upload-api-failed' }))]
    })
    downloadAndParseSpreadsheetInSandbox.mockResolvedValue({
      hasErrors: false,
      movements: [{}],
      rowNumbers: {},
      workbookBytes: Buffer.from('workbook')
    })
    bulkImport.mockResolvedValue({ failed: true })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: async () => {} }, db),
      logger
    })

    expect(sendEmail.sendFailed).toHaveBeenCalled()
    expect(queue.deleted).toEqual(['handle-1'])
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
      poll: async ({ queue }) => {
        polled.push(queue.url)
        running = false
      },
      pause: async () => {},
      shouldContinue: () => running,
      db: memoryDb()
    })

    expect(polled).toEqual([config.get('aws.sqsQueueUrl')])
  })

  test('the first dequeue stores attempt 1 when ApproximateReceiveCount is missing', async () => {
    const db = memoryDb()
    const queue = fakeQueue({ messages: [message(job({ hasError: true }))] })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: vi.fn() }, db),
      abandon: dispatchAbandonJob(db),
      logger
    })

    expect(db.docs).toEqual([
      expect.objectContaining({
        uploadId: 'upload-1',
        organisationId: 'org-1',
        attempt: 1
      })
    ])
  })

  test('a later receive stores the new receive count as attempt', async () => {
    const db = memoryDb()
    const queue = fakeQueue({
      messages: [
        {
          ...message(job({ hasError: true })),
          Attributes: { ApproximateReceiveCount: '2' }
        }
      ]
    })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: vi.fn() }, db),
      abandon: dispatchAbandonJob(db),
      logger
    })

    expect(db.docs).toEqual([
      expect.objectContaining({
        uploadId: 'upload-1',
        organisationId: 'org-1',
        attempt: 2
      })
    ])
  })

  test('the last receive stores attempt 3 and still does not parse', async () => {
    const db = memoryDb()
    db.docs.push({
      uploadId: 'upload-exhausted',
      organisationId: 'org-1',
      uploadStatus: 'parsing',
      attempt: 2
    })
    const queue = fakeQueue({
      messages: [lastReceive(job({ uploadId: 'upload-exhausted' }))]
    })

    await pollQueue({
      queue,
      action: dispatchProcessJob({ send: vi.fn() }, db),
      abandon: dispatchAbandonJob(db),
      logger
    })

    expect(downloadAndParseSpreadsheetInSandbox).not.toHaveBeenCalled()
    expect(db.docs).toEqual([
      expect.objectContaining({
        uploadId: 'upload-exhausted',
        organisationId: 'org-1',
        uploadStatus: 'failed',
        attempt: 3
      })
    ])
  })
})
