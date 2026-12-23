import Boom from '@hapi/boom'
import { create as createContentDisposition } from 'content-disposition'

import { apiKeyAuthStrategy } from '#/plugins/auth.js'
import { findUploadByReference } from '#/repositories/spreadsheet.js'
import { constructS3Client } from '#/services/s3Client.js'
import { getProcessedFile } from '#/services/processedFile.js'

const xlsxContentType =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export const downloadFile = {
  method: 'GET',
  path: '/organisations/{orgId}/uploads/{referenceNumber}/file',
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

    const processedFile = await getProcessedFile(constructS3Client(), upload)

    if (!processedFile?.Body) {
      throw Boom.notFound()
    }

    return h
      .response(processedFile.Body)
      .type(xlsxContentType)
      .header('Content-Disposition', createContentDisposition(upload.filename))
  }
}
