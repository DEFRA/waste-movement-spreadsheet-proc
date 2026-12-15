import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import { downloadAndParseSpreadsheetInSandbox } from '#/services/spreadsheetSandbox.js'

const memoryBomb = fileURLToPath(
  new URL('../../test-resources/poisoned/15GBRAM.xlsx', import.meta.url)
)

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {}
}

describe('poisoned spreadsheet', () => {
  test(
    'a memory-bomb workbook is parsed in the child and the parent stays up',
    { timeout: 60000 },
    async () => {
      const result = await downloadAndParseSpreadsheetInSandbox({
        s3Bucket: 'unused',
        s3Key: 'unused',
        referenceNumber: 'poison-ram',
        organisationId: 'org-1',
        uploadType: 'create',
        logger,
        workbookBytes: fs.readFileSync(memoryBomb)
      })

      expect(result).toEqual(
        expect.objectContaining({
          hasErrors: expect.any(Boolean)
        })
      )
    }
  )
})
