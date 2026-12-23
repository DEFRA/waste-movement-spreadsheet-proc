import { PutObjectCommand } from '@aws-sdk/client-s3'

import { config } from '#/config.js'
import { decrypt } from '#/services/decrypt.js'
import { sendEmail } from '#/services/notify/index.js'
import {
  updateCellContent,
  updateErrors,
  wasteTrackingIdsToCoords,
  workbookToByteArray,
  transformBulkApiErrors
} from '#/services/spreadsheetImport.js'
import { readExcelBuffer } from '#/services/spreadsheetImport/excel.js'
import { getWorksheetMeta } from '#/services/spreadsheetImport/worksheetMetadata.js'
import { setUploadStatus } from '#/repositories/spreadsheet.js'

const failedSubmissionReport =
  'GRAFANA_REPORT >> spreadsheet_submission_processed >> failed '

const logFailedSubmission = (
  logger,
  organisationId,
  referenceNumber,
  reason
) => {
  logger.info(
    {
      organisationId,
      referenceNumber,
      spreadsheetRejectionReasion: reason
    },
    failedSubmissionReport
  )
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
  logFailedSubmission(
    logger,
    organisationId,
    referenceNumber,
    file ? 'CannotParseSpreadsheetContents' : 'CannotReadSpreadsheet'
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
  logFailedSubmission(
    logger,
    organisationId,
    referenceNumber,
    'BulkImportApiReturnedValidationErrors'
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
  const idempotentOutcome = {
    MOVEMENTS_NOT_CREATED: 'were not created (MOVEMENTS_NOT_CREATED)',
    NO_MOVEMENTS_UPDATED: 'were not updated (NO_MOVEMENTS_UPDATED)'
  }[apiResponse.status]
  if (!idempotentOutcome) {
    logger.info(
      {
        organisationId,
        referenceNumber
      },
      'GRAFANA_REPORT >> spreadsheet_submission_processed >> success'
    )
  }
  const outcome = idempotentOutcome ?? 'created successfully'
  logger.info(
    `ReferenceNumber: ${referenceNumber} organisationId: ${organisationId} - ${movements.length} waste movement records ${outcome}`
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

export const rejectParsedSpreadsheet = async ({
  s3Client,
  db,
  job,
  encryptedEmail,
  encryptedName,
  logger,
  parsed
}) => {
  const {
    s3Bucket,
    s3Key,
    organisationId,
    referenceNumber,
    filename,
    uploadId
  } = job
  logger.warn(
    `ReferenceNumber: ${referenceNumber} -- Errors before sending to import API ${JSON.stringify(parsed.errors)}`
  )
  await setUploadStatus(db, { uploadId, organisationId }, 'failed')
  await sendInitialFailedEmail({
    s3Client,
    s3Bucket,
    s3Key,
    file: parsed.workbookBytes,
    encryptedEmail,
    encryptedName,
    referenceNumber,
    filename,
    organisationId,
    logger
  })
}

export const rejectFailedApiCall = async ({
  db,
  job,
  encryptedEmail,
  encryptedName,
  logger
}) => {
  const { organisationId, referenceNumber, filename, uploadId } = job
  logFailedSubmission(
    logger,
    organisationId,
    referenceNumber,
    'BulkImportApiCallFailed'
  )
  await setUploadStatus(db, { uploadId, organisationId }, 'failed')
  const { email, name } = recipient(encryptedEmail, encryptedName)
  await sendEmail.sendFailed({ email, name, referenceNumber, filename })
}

export const recordApiErrors = async ({
  db,
  job,
  apiResponse,
  parsed,
  s3Client,
  encryptedEmail,
  encryptedName,
  logger
}) => {
  const {
    organisationId,
    referenceNumber,
    uploadType,
    uploadId,
    s3Bucket,
    s3Key,
    filename
  } = job
  await setUploadStatus(db, { uploadId, organisationId }, 'failed')
  await handleApiResponseErrors({
    logger,
    organisationId,
    referenceNumber,
    apiResponse,
    rowNumbers: parsed.rowNumbers,
    workbookBytes: parsed.workbookBytes,
    movements: parsed.movements,
    uploadType,
    s3Client,
    s3Bucket,
    s3Key,
    encryptedEmail,
    encryptedName,
    filename
  })
}

export const recordApiMovements = async ({
  db,
  job,
  apiResponse,
  parsed,
  isUpdate,
  s3Client,
  encryptedEmail,
  encryptedName,
  logger,
  submitted
}) => {
  const {
    organisationId,
    referenceNumber,
    uploadType,
    uploadId,
    s3Bucket,
    s3Key,
    filename
  } = job
  await handleApiResponseMovements({
    logger,
    organisationId,
    referenceNumber,
    apiResponse,
    rowNumbers: parsed.rowNumbers,
    workbookBytes: parsed.workbookBytes,
    movements: parsed.movements,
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
}

export const rejectUploaderError = async (
  message,
  organisationId,
  db,
  logger,
  emailReferenceNumber
) => {
  const { uploadId, referenceNumber, encryptedEmail, encryptedName, filename } =
    message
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
}

/*
 * SQS has delivered this job at least MAX_RECEIVES times and we kept failing to process it. Fail the upload and tell
 * the user without parsing again; the message then goes to the DLQ.
 */
export const rejectExhaustedReceives = async (
  message,
  organisationId,
  db,
  logger,
  emailReferenceNumber,
  attempt
) => {
  const { uploadId, referenceNumber, encryptedEmail, encryptedName, filename } =
    message
  logger.info(
    {
      organisationId,
      uploadId,
      referenceNumber,
      spreadsheetRejectionReasion: 'maxReceivesExceeded'
    },
    'GRAFANA_REPORT >> spreadsheet_submission_processed >> rejected >> Too many receives'
  )
  await setUploadStatus(db, { uploadId, organisationId }, 'failed', { attempt })
  const { email, name } = recipient(encryptedEmail, encryptedName)
  await sendEmail.sendFailed({
    email,
    name,
    referenceNumber: emailReferenceNumber,
    filename,
    logger
  })
}

export const rejectMissingCoordinates = async (
  message,
  organisationId,
  db,
  logger
) => {
  const { uploadId, referenceNumber } = message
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
}

export const reportProcessingFailure = async ({
  error,
  message,
  organisationId,
  db,
  logger,
  emailReferenceNumber,
  submitted
}) => {
  const { uploadId, referenceNumber, encryptedEmail, encryptedName, filename } =
    message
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
