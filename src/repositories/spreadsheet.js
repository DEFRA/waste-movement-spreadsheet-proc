import { spreadsheetSchema } from '#/domain/spreadsheet.js'

export const spreadsheetCollection = 'spreadsheets'

export const saveUpload = async (db, upload) => {
  const { error, value } = spreadsheetSchema.validate(upload, {
    stripUnknown: true
  })
  if (error) {
    throw error
  }

  await db
    .collection(spreadsheetCollection)
    .updateOne(
      { uploadId: value.uploadId, organisationId: value.organisationId },
      { $set: value },
      { upsert: true }
    )
  return value
}

export const setUploadStatus = async (
  db,
  { uploadId, organisationId },
  uploadStatus,
  extra = {}
) => {
  await db
    .collection(spreadsheetCollection)
    .updateOne(
      { uploadId, organisationId },
      { $set: { uploadStatus, updatedAtTimstamp: new Date(), ...extra } }
    )
}

export const findUploadByReference = async (
  db,
  { organisationId, referenceNumber }
) =>
  db.collection(spreadsheetCollection).findOne({
    organisationId,
    referenceNumber
  })
