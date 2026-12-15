import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'

import { config } from '#/config.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { PermanentApiError } from '#/common/helpers/exceptions.js'
import { processSpreadsheetJob } from '#/services/spreadsheetJob.js'

const defaultLogger = createLogger()

const s3ClientOptions = () => {
  const endpoint = config.get('aws.s3Endpoint')
  return {
    region: config.get('aws.region'),
    forcePathStyle: config.get('aws.forcePathStyle'),
    ...(endpoint ? { endpoint } : {})
  }
}

export const constructS3Client = () => new S3Client(s3ClientOptions())

export const constructSqsClient = () => {
  const endpoint = config.get('aws.sqsEndpoint')

  return new SQSClient({
    region: config.get('aws.region'),
    ...(endpoint ? { endpoint } : {})
  })
}

export const fetchS3Object = async (s3Client, Bucket, Key) => {
  const response = await s3Client.send(
    new GetObjectCommand({
      Bucket,
      Key,
      ChecksumMode: config.get('aws.checksumMode')
    })
  )
  const chunks = []
  for await (const chunk of response.Body) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/*
 * How many times SQS has delivered this message. Treated as 1 when missing, e.g. a manually-created message in a test.
 * As the name indicates, there is a chance this number is not quite correct, caveat ingeniare.
 */
export const receiveCount = (message) =>
  Number(message.Attributes?.ApproximateReceiveCount ?? 1)

/**
 * Defines the SQS queue for spreadsheet jobs, built once.
 * @typedef {object} Queue
 * @property {SQSClient} client
 * @property {string} url - The queue URL
 */

/**
 * @typedef {import('@aws-sdk/client-sqs').Message} Message
 */

/**
 * @param {Queue} queue
 * @returns {Promise<Message | undefined>} The next message, or undefined when the queue is empty.
 */
export const receiveMessage = async (queue) => {
  const { Messages = [] } = await queue.client.send(
    new ReceiveMessageCommand({
      QueueUrl: queue.url,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 20,
      VisibilityTimeout: 600,
      MessageSystemAttributeNames: ['ApproximateReceiveCount']
    })
  )
  return Messages[0]
}

/**
 * @param {Queue} queue
 * @param {Message} message
 * @param {object} logger
 */
export const deleteMessage = async (queue, message, logger) => {
  try {
    await queue.client.send(
      new DeleteMessageCommand({
        QueueUrl: queue.url,
        ReceiptHandle: message.ReceiptHandle
      })
    )
    logger.info(
      `Message deleted from queue with handle ${message.ReceiptHandle}`
    )
  } catch (error) {
    logger.error(`Error deleting message: ${error}`)
  }
}

export { processSpreadsheetJob }

export const dispatchProcessJob = (s3Client, db) => async (message) => {
  defaultLogger.debug(
    `Received message ReceiptHandle: ${message.ReceiptHandle} message: ${message.Body}`
  )
  const body = JSON.parse(message.Body)
  if (body.uploadId || body.orgId || body.organisationId) {
    return processSpreadsheetJob(s3Client, body, db)
  }
  defaultLogger.info(
    `Could not dispatch ReceiptHandle: ${message.ReceiptHandle} message: ${JSON.stringify(body)}`
  )
  return { logger: defaultLogger }
}

/**
 * Process one message, then delete it from the queue if the action succeeds or
 * throws PermanentApiError, or leave it for SQS to redeliver if it throws anything
 * else, e.g. waste-movement-backend is unavailable. In an unhandled crash, the
 * message will simply become visible again after SQS times out.
 *
 * @param {object} options
 * @param {Queue} options.queue
 * @param {Message} options.message
 * @param {(message: Message) => Promise<{ logger?: object } | undefined>} options.action
 */
export const processMessage = async ({ queue, message, action }) => {
  try {
    const result = await action(message)
    await deleteMessage(queue, message, result?.logger ?? defaultLogger)
  } catch (error) {
    defaultLogger.error(`Error processing message: ${error.stack}`)
    if (error instanceof PermanentApiError) {
      await deleteMessage(queue, message, defaultLogger)
    }
  }
}

/**
 * @param {object} options
 * @param {Queue} options.queue
 * @param {(message: Message) => Promise<{ logger?: object } | undefined>} options.action
 * @param {object} [options.logger]
 */
export const pollQueue = async ({ queue, action, logger = defaultLogger }) => {
  try {
    const message = await receiveMessage(queue)
    if (!message) {
      logger.debug('No messages in queue')
      return
    }
    logger.info('Received 1 message(s)')
    await processMessage({ queue, message, action })
  } catch (error) {
    logger.error(`Error polling queue: ${error}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const startWorker = async ({
  poll = pollQueue,
  pause = sleep,
  shouldContinue = () => true,
  db
} = {}) => {
  defaultLogger.info('Worker started. Polling for jobs...')
  /** @type {Queue} */
  const queue = {
    client: constructSqsClient(),
    url: config.get('aws.sqsQueueUrl')
  }
  const s3Client = constructS3Client()

  // Sequential poll. The next receive waits until this one finishes.
  // prettier-ignore
  while (shouldContinue()) { // NOSONAR
    await poll({ queue, action: dispatchProcessJob(s3Client, db) }) // NOSONAR
    await pause(1000) // NOSONAR
  }
}
