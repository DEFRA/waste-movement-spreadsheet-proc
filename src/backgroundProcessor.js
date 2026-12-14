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

const processMessage = async (message, sqsClient, action, queueUrl) => {
  let shouldDelete = false
  let logger = defaultLogger
  try {
    const result = await action(message)
    logger = result?.logger || defaultLogger
    shouldDelete = !result?.skipDeleteMessage
  } catch (error) {
    defaultLogger.error(`Error processing message: ${error.stack}`)
    if (error instanceof PermanentApiError) {
      shouldDelete = true
    }
  }

  if (shouldDelete) {
    await deleteMessage(sqsClient, queueUrl, message.ReceiptHandle, logger)
  }
}

/*
 * How many times SQS has delivered this message, including this receive.
 * Treated as 1 when missing, e.g. a manually-created message in a test.
 * Technically, this number is approximate, as the source indicates, caveat ingeniare.
 */
export const receiveCount = (message) =>
  Number(message.Attributes?.ApproximateReceiveCount ?? 1)

export const pollQueue = async ({
  sqsClient,
  queueUrl,
  QueueUrl,
  action,
  logger = defaultLogger
}) => {
  const url = queueUrl ?? QueueUrl
  try {
    const data = await sqsClient.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 600,
        MessageSystemAttributeNames: ['ApproximateReceiveCount']
      })
    )

    if (!data.Messages || data.Messages.length === 0) {
      logger.debug('No messages in queue')
      return
    }

    logger.info(`Received ${data.Messages.length} message(s)`)
    await processMessage(data.Messages[0], sqsClient, action, url)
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
  const queueUrl = config.get('aws.sqsQueueUrl')
  const sqsClient = constructSqsClient()
  const s3Client = constructS3Client()

  // Sequential poll. The next receive waits until this one finishes.
  // prettier-ignore
  while (shouldContinue()) { // NOSONAR
    await poll({ // NOSONAR
      sqsClient,
      queueUrl,
      action: dispatchProcessJob(s3Client, db)
    })
    await pause(1000) // NOSONAR
  }
}
