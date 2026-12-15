import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3'
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'

import { config } from '#/config.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import {
  PermanentApiError,
  TransientApiError
} from '#/common/helpers/exceptions.js'
import { decrypt } from '#/services/decrypt.js'
import { bulkImport, bulkUpdate } from '#/services/bulkImport.js'
import { sendEmail } from '#/services/notify/index.js'
import { downloadAndParseSpreadsheetInSandbox } from '#/services/spreadsheetSandbox.js'
import {
  updateCellContent,
  updateErrors,
  wasteTrackingIdsToCoords,
  workbookToByteArray,
  transformBulkApiErrors
} from '#/services/spreadsheetImport.js'
import { readExcelBuffer } from '#/services/spreadsheetImport/excel.js'
import { getWorksheetMeta } from '#/services/spreadsheetImport/worksheetMetadata.js'
import { saveUpload, setUploadStatus } from '#/repositories/spreadsheet.js'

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

const storeProcessedFile = async (s3Client, s3Bucket, s3Key, file) => {
  if (!file) {
    return
  }
  await s3Client.send(
    new PutObjectCommand({
      Bucket: s3Bucket,
      Key: `${s3Key}-processed`,
      Body: file
    })
  )
}

const recipient = (encryptedEmail, encryptedName) => {
  const keys = [config.get('encryptionKeyV2'), config.get('encryptionKey')]
  return {
    email: decrypt(encryptedEmail, keys),
    name: decrypt(encryptedName, keys)
  }
}

const organisationIdOf = (message) => message.organisationId ?? message.orgId

const uploadDocument = (message) => ({
  organisationId: organisationIdOf(message),
  referenceNumber: message.referenceNumber,
  uploadId: message.uploadId,
  uploadType: message.uploadType,
  s3Bucket: message.s3Bucket,
  s3Key: message.s3Key,
  filename: message.filename,
  encryptedEmail: message.encryptedEmail,
  encryptedName: message.encryptedName,
  hasError: Boolean(message.hasError),
  traceId: message.traceId,
  uploadStatus: 'received',
  updatedAtTimstamp: new Date()
})

const sendInitialFailedEmail = async ({
  s3Client,
  s3Bucket,
  s3Key,
  file,
  encryptedEmail,
  encryptedName,
  referenceNumber,
  filename,
  organisationId,
  logger
}) => {
  logger.info(
    {
      organisationId,
      referenceNumber,
      spreadsheetRejectionReasion: file
        ? 'CannotParseSpreadsheetContents'
        : 'CannotReadSpreadsheet'
    },
    'GRAFANA_REPORT >> spreadsheet_submission_processed >> failed '
  )
  const { email, name } = recipient(encryptedEmail, encryptedName)
  if (file) {
    await storeProcessedFile(s3Client, s3Bucket, s3Key, file)
    logger.info('sending validation failed message with file')
    await sendEmail.sendValidationFailed({
      email,
      name,
      file,
      referenceNumber,
      filename
    })
  } else {
    await sendEmail.sendFailed({ email, name, referenceNumber, filename })
  }
}

const handleApiResponseErrors = async ({
  logger,
  organisationId,
  referenceNumber,
  apiResponse,
  rowNumbers,
  workbookBytes,
  movements,
  uploadType,
  s3Client,
  s3Bucket,
  s3Key,
  encryptedEmail,
  encryptedName,
  filename
}) => {
  logger.info(
    {
      organisationId,
      referenceNumber,
      spreadsheetRejectionReasion: 'BulkImportApiReturnedValidationErrors'
    },
    'GRAFANA_REPORT >> spreadsheet_submission_processed >> failed '
  )
  logger.warn(
    `ReferenceNumber: ${referenceNumber} -- Errors from import API ${JSON.stringify(apiResponse.errors)}`
  )
  const workbook = await readExcelBuffer(Buffer.from(workbookBytes), logger)
  const worksheetMetadata = getWorksheetMeta(
    workbook,
    uploadType,
    organisationId,
    logger
  )
  const errs = transformBulkApiErrors(
    movements,
    rowNumbers,
    worksheetMetadata,
    apiResponse.errors
  )
  updateErrors(workbook, errs, worksheetMetadata, logger)
  const annotated = await workbookToByteArray(workbook, logger)
  await storeProcessedFile(s3Client, s3Bucket, s3Key, annotated)
  const { email, name } = recipient(encryptedEmail, encryptedName)
  await sendEmail.sendValidationFailed({
    email,
    name,
    file: annotated,
    referenceNumber,
    filename
  })
}

const handleApiResponseMovements = async ({
  logger,
  organisationId,
  referenceNumber,
  apiResponse,
  rowNumbers,
  workbookBytes,
  movements,
  uploadType,
  s3Client,
  s3Bucket,
  s3Key,
  encryptedEmail,
  encryptedName,
  filename,
  isUpdate,
  db,
  uploadId,
  submitted
}) => {
  const workbook = await readExcelBuffer(Buffer.from(workbookBytes), logger)
  if (!isUpdate) {
    const worksheetMetadata = getWorksheetMeta(
      workbook,
      uploadType,
      organisationId,
      logger
    )
    const coords = wasteTrackingIdsToCoords(
      movements,
      rowNumbers,
      apiResponse.movements,
      worksheetMetadata
    )
    updateCellContent(workbook, coords, worksheetMetadata, logger)
  }
  const annotated = await workbookToByteArray(workbook, logger)
  await storeProcessedFile(s3Client, s3Bucket, s3Key, annotated)
  logger.info(
    {
      organisationId,
      referenceNumber
    },
    'GRAFANA_REPORT >> spreadsheet_submission_processed >> success'
  )
  logger.info(
    `ReferenceNumber: ${referenceNumber} organisationId: ${organisationId} - ${movements.length} waste movement records created successfully`
  )
  await setUploadStatus(db, { uploadId, organisationId }, 'succeeded')
  submitted.done = true
  const { email, name } = recipient(encryptedEmail, encryptedName)
  await sendEmail.sendSuccess({
    email,
    name,
    file: annotated,
    referenceNumber,
    filename
  })
}

const processSpreadsheet = async (
  s3Client,
  db,
  job,
  encryptedEmail,
  encryptedName,
  traceId,
  logger,
  submitted
) => {
  const {
    s3Bucket,
    s3Key,
    organisationId,
    referenceNumber,
    uploadType,
    filename,
    uploadId
  } = job
  const isUpdate = uploadType === 'update'
  await setUploadStatus(db, { uploadId, organisationId }, 'parsing')

  const { hasErrors, errors, movements, rowNumbers, workbookBytes } =
    await downloadAndParseSpreadsheetInSandbox({
      s3Bucket,
      s3Key,
      referenceNumber,
      organisationId,
      uploadType,
      traceId,
      logger
    })

  if (hasErrors) {
    logger.warn(
      `ReferenceNumber: ${referenceNumber} -- Errors before sending to import API ${JSON.stringify(errors)}`
    )
    await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    await sendInitialFailedEmail({
      s3Client,
      s3Bucket,
      s3Key,
      file: workbookBytes,
      encryptedEmail,
      encryptedName,
      referenceNumber,
      filename,
      organisationId,
      logger
    })
    return
  }

  await setUploadStatus(db, { uploadId, organisationId }, 'submitting')
  const apiResponse = isUpdate
    ? await bulkUpdate(referenceNumber, movements, traceId, logger)
    : await bulkImport(referenceNumber, movements, traceId, logger)

  if (apiResponse.failed) {
    logger.info(
      {
        organisationId,
        referenceNumber,
        spreadsheetRejectionReasion: 'BulkImportApiCallFailed'
      },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> failed '
    )
    await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    const { email, name } = recipient(encryptedEmail, encryptedName)
    await sendEmail.sendFailed({ email, name, referenceNumber, filename })
    return
  }

  if (apiResponse.errors) {
    await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    await handleApiResponseErrors({
      logger,
      organisationId,
      referenceNumber,
      apiResponse,
      rowNumbers,
      workbookBytes,
      movements,
      uploadType,
      s3Client,
      s3Bucket,
      s3Key,
      encryptedEmail,
      encryptedName,
      filename
    })
    return
  }

  if (apiResponse.movements) {
    await handleApiResponseMovements({
      logger,
      organisationId,
      referenceNumber,
      apiResponse,
      rowNumbers,
      workbookBytes,
      movements,
      uploadType,
      s3Client,
      s3Bucket,
      s3Key,
      encryptedEmail,
      encryptedName,
      filename,
      isUpdate,
      db,
      uploadId,
      submitted
    })
    return
  }

  logger.error(
    `ReferenceNumber: ${referenceNumber} -- Unhandled case. No errors or waste tracking ids generated for ${referenceNumber}`
  )
}

export const processSpreadsheetJob = async (s3Client, message, db) => {
  const {
    s3Bucket,
    s3Key,
    encryptedEmail,
    encryptedName,
    uploadId,
    uploadType,
    hasError,
    referenceNumber,
    filename,
    traceId
  } = message
  const organisationId = organisationIdOf(message)
  const logger = createLogger(traceId)
  const submitted = { done: false }
  logger.info(`Message: ${JSON.stringify(message)}`)
  await saveUpload(db, uploadDocument(message))

  const emailReferenceNumber = referenceNumber ?? uploadId

  if (hasError) {
    logger.info(
      {
        organisationId,
        uploadId,
        referenceNumber,
        spreadsheetRejectionReasion: 'cdpUploaderError'
      },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> rejected >> CDP Uploader hasError'
    )
    await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    const { email, name } = recipient(encryptedEmail, encryptedName)
    await sendEmail.sendFailed({
      email,
      name,
      referenceNumber: emailReferenceNumber,
      filename,
      logger
    })
    return { logger }
  }

  if (!s3Key || !s3Bucket) {
    logger.info(`Message missing s3 coords: ${JSON.stringify(message)}`)
    logger.info(
      {
        organisationId,
        uploadId,
        referenceNumber,
        spreadsheetRejectionReasion: 'noS3KeyOrBucketError'
      },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> rejected >> Missing S3 coords'
    )
    await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    return { logger }
  }

  try {
    await processSpreadsheet(
      s3Client,
      db,
      {
        s3Bucket,
        s3Key,
        organisationId,
        referenceNumber: emailReferenceNumber,
        uploadType,
        filename,
        uploadId
      },
      encryptedEmail,
      encryptedName,
      traceId,
      logger,
      submitted
    )
  } catch (error) {
    if (error instanceof TransientApiError) {
      throw error
    }
    logger.error(
      `ReferenceNumber: ${emailReferenceNumber} -- Unexpected error processing spreadsheet: ${error.stack}`
    )
    logger.info(
      {
        organisationId,
        uploadId,
        referenceNumber,
        spreadsheetRejectionReasion: 'processingError'
      },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> rejected >> Error processing spreadsheet'
    )
    if (!submitted.done) {
      await setUploadStatus(db, { uploadId, organisationId }, 'failed')
    }
    const { email, name } = recipient(encryptedEmail, encryptedName)
    await sendEmail.sendFailed({
      email,
      name,
      referenceNumber: emailReferenceNumber,
      filename,
      logger
    })
  }
  return { logger }
}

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
        VisibilityTimeout: 600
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
