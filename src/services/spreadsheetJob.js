import { createLogger } from '#/common/helpers/logging/logger.js'
import { TransientApiError } from '#/common/helpers/exceptions.js'
import { bulkImport, bulkUpdate } from '#/services/bulkImport.js'
import { downloadAndParseSpreadsheetInSandbox } from '#/services/spreadsheetSandbox.js'
import { saveUpload, setUploadStatus } from '#/repositories/spreadsheet.js'
import {
  recordApiErrors,
  recordApiMovements,
  rejectExhaustedReceives,
  rejectFailedApiCall,
  rejectMissingCoordinates,
  rejectParsedSpreadsheet,
  rejectUploaderError,
  reportProcessingFailure
} from '#/services/spreadsheetJobResult.js'

const organisationIdOf = (message) => message.organisationId ?? message.orgId

const uploadDocument = (message, attempt) => ({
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
  attempt,
  updatedAtTimstamp: new Date()
})

const parseSpreadsheet = async ({ db, job, traceId, logger }) => {
  const {
    s3Bucket,
    s3Key,
    organisationId,
    referenceNumber,
    uploadType,
    uploadId
  } = job
  await setUploadStatus(db, { uploadId, organisationId }, 'parsing')
  return downloadAndParseSpreadsheetInSandbox({
    s3Bucket,
    s3Key,
    referenceNumber,
    organisationId,
    uploadType,
    traceId,
    logger
  })
}

const submitMovements = async ({ db, job, traceId, logger, movements }) => {
  const { organisationId, referenceNumber, uploadType, uploadId } = job
  const isUpdate = uploadType === 'update'
  await setUploadStatus(db, { uploadId, organisationId }, 'submitting')
  const apiResponse = isUpdate
    ? await bulkUpdate(referenceNumber, movements, traceId, logger)
    : await bulkImport(referenceNumber, movements, traceId, logger)
  return { apiResponse, isUpdate }
}

const finishApiResponse = async (context) => {
  const { apiResponse, job, logger } = context
  if (apiResponse.failed) {
    await rejectFailedApiCall(context)
    return
  }
  if (apiResponse.errors) {
    await recordApiErrors(context)
    return
  }
  if (apiResponse.movements) {
    await recordApiMovements(context)
    return
  }
  logger.error(
    `ReferenceNumber: ${job.referenceNumber} -- Unhandled case. No errors or waste tracking ids generated for ${job.referenceNumber}`
  )
}

const processSpreadsheet = async (context) => {
  const parsed = await parseSpreadsheet(context)
  if (parsed.hasErrors) {
    await rejectParsedSpreadsheet({ ...context, parsed })
    return
  }
  const { apiResponse, isUpdate } = await submitMovements({
    ...context,
    movements: parsed.movements
  })
  await finishApiResponse({ ...context, parsed, apiResponse, isUpdate })
}

export const processSpreadsheetJob = async (
  s3Client,
  message,
  db,
  attempt = 1
) => {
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
  await saveUpload(db, uploadDocument(message, attempt))
  const emailReferenceNumber = referenceNumber ?? uploadId

  if (hasError) {
    await rejectUploaderError(
      message,
      organisationId,
      db,
      logger,
      emailReferenceNumber
    )
    return { logger }
  }

  if (!s3Key || !s3Bucket) {
    await rejectMissingCoordinates(message, organisationId, db, logger)
    return { logger }
  }

  try {
    await processSpreadsheet({
      s3Client,
      db,
      job: {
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
    })
  } catch (error) {
    if (error instanceof TransientApiError) {
      throw error
    }
    await reportProcessingFailure({
      error,
      message,
      organisationId,
      db,
      logger,
      emailReferenceNumber,
      submitted
    })
  }
  return { logger }
}

// The last receive of a job: fail the upload and send the failed email, without parsing.
export const abandonSpreadsheetJob = async (message, db, attempt = 1) => {
  const logger = createLogger(message.traceId)
  await rejectExhaustedReceives(
    message,
    organisationIdOf(message),
    db,
    logger,
    message.referenceNumber ?? message.uploadId,
    attempt
  )
  return { logger }
}
