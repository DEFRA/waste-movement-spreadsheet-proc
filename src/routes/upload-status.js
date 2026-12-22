import Boom from '@hapi/boom'

import { apiKeyAuthStrategy } from '#/plugins/auth.js'
import { findUploadByReference } from '#/repositories/spreadsheet.js'
import { constructS3Client } from '#/backgroundProcessor.js'
import { processedFileExists } from '#/services/processedFile.js'

const downloadPath = (orgId, referenceNumber) =>
  `/organisations/${orgId}/uploads/${referenceNumber}/file`

export const uploadStatus = {
  method: 'GET',
  path: '/organisations/{orgId}/uploads/{referenceNumber}',
  options: {
    auth: apiKeyAuthStrategy
  },
  handler: async (request, h) => {
    const { orgId, referenceNumber } = request.params
    const upload = await findUploadByReference(request.db, {
      organisationId: orgId,
      referenceNumber
    })

    if (!upload) {
      throw Boom.notFound()
    }

    const processedFileAvailable = await processedFileExists(
      constructS3Client(),
      upload
    )
    const body = {
      status: upload.uploadStatus,
      attempt: upload.attempt,
      filename: upload.filename,
      processedFileAvailable
    }

    if (processedFileAvailable) {
      body.downloadPath = downloadPath(orgId, referenceNumber)
    }

    return h.response(body)
  }
}
