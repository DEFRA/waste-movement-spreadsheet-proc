import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'

import { config } from '#/config.js'
import { createLogger } from '#/common/helpers/logging/logger.js'

const defaultLogger = createLogger()

export const constructSqsClient = () => {
  const endpoint = config.get('aws.sqsEndpoint')

  return new SQSClient({
    region: config.get('aws.region'),
    ...(endpoint ? { endpoint } : {})
  })
}

export const deleteMessage = async (
  client,
  queueUrl,
  receiptHandle,
  logger
) => {
  try {
    await client.send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle
      })
    )
    logger.info(`Message deleted from queue with handle ${receiptHandle}`)
  } catch (error) {
    logger.error(`Error deleting message: ${error}`)
  }
}

export const pollQueue = async ({
  sqsClient,
  queueUrl,
  logger = defaultLogger
}) => {
  try {
    const data = await sqsClient.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 600
      })
    )

    if (!data.Messages || data.Messages.length === 0) {
      logger.debug('No messages in queue')
      return
    }

    const message = data.Messages[0]
    logger.info(`Received queue message: ${message.Body}`)
    await deleteMessage(sqsClient, queueUrl, message.ReceiptHandle, logger)
  } catch (error) {
    logger.error(`Error polling queue: ${error}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const startWorker = async ({
  poll = pollQueue,
  pause = sleep,
  shouldContinue = () => true
} = {}) => {
  defaultLogger.info('Worker started. Polling for jobs...')
  const queueUrl = config.get('aws.sqsQueueUrl')
  const sqsClient = constructSqsClient()

  // Sequential poll. The next receive waits until this one finishes.
  // prettier-ignore
  while (shouldContinue()) { // NOSONAR
    await poll({ sqsClient, queueUrl }) // NOSONAR
    await pause(1000) // NOSONAR
  }
}
