import {
  DeleteMessageCommand,
  ReceiveMessageCommand
} from '@aws-sdk/client-sqs'

import { config } from '#/config.js'
import {
  constructSqsClient,
  deleteMessage,
  pollQueue,
  startWorker
} from '#/backgroundProcessor.js'

const logger = {
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}

const queueUrl = 'http://127.0.0.1:4566/000000000000/spreadsheet-jobs'

describe('spreadsheet job worker', () => {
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

  test('pollQueue logs the message body and deletes that message', async () => {
    const deleted = []

    await pollQueue({
      sqsClient: {
        send: async (command) => {
          if (command instanceof ReceiveMessageCommand) {
            expect(command.input).toMatchObject({
              QueueUrl: queueUrl,
              MaxNumberOfMessages: 1,
              WaitTimeSeconds: 20
            })
            return {
              Messages: [
                { Body: '{"job":"idle"}', ReceiptHandle: 'handle-1' },
                { Body: 'ignored', ReceiptHandle: 'handle-2' }
              ]
            }
          }

          deleted.push(command.input.ReceiptHandle)
          return {}
        }
      },
      queueUrl,
      logger
    })

    expect(logger.info).toHaveBeenCalledWith(
      'Received queue message: {"job":"idle"}'
    )
    expect(deleted).toEqual(['handle-1'])
  })

  test('pollQueue does not delete when the queue is empty', async () => {
    const send = vi.fn(async () => ({ Messages: [] }))

    await pollQueue({
      sqsClient: { send },
      queueUrl,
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
        logger
      })
    ).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Error polling queue')
    )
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
      shouldContinue: () => running
    })

    expect(polled).toEqual([config.get('aws.sqsQueueUrl')])
  })
})
