/* Sandboxed spreadsheet parser — runs as a separate, resource-limited child process spawned by spreadsheetSandbox.js.

Args:
argv[2] = s3 bucket name - contains the spreadsheet
argv[3] = s3 key
argv[4] = reference number
argv[5] = organisationId
argv[6] = uploadType ('create' | 'update')
argv[7] = traceId (for logging)
argv[8] = 'stdin' when the parent pipes the workbook bytes. A queue message leaves this empty and the workbook is read from S3.

The parse result is written to fd 3, which should be a pipe, so it doesn't run into log output or a stray output of any sort; logs will be on fd 1.

If an unexpected error occur in parsing, we write something to fd 3 and exit 0; if killed by signal of any sort, we don't write anything, which should be interpreted as 'blew up'.
*/
/* v8 ignore start */
import fs from 'node:fs'
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3'
import {
  parseExcelFile,
  workbookToByteArray
} from '#/services/spreadsheetImport.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { config } from '#/config.js'

const [
  ,
  ,
  s3Bucket,
  s3Key,
  referenceNumber,
  organisationId,
  uploadType,
  traceId
] = process.argv

const writeResult = (result) => {
  //3 is fd 3, by contract
  fs.writeFileSync(3, JSON.stringify(result)) // NOSONAR
}

// S3 download is done here (not in the parent) , we copy the two S3 functions to keep the process lean.
const constructS3Client = () => {
  const endpoint = config.get('aws.s3Endpoint')
  return new S3Client({
    region: config.get('aws.region'),
    forcePathStyle: config.get('aws.forcePathStyle'),
    ...(endpoint ? { endpoint } : {})
  })
}

const fetchS3Object = async (s3Client, Bucket, Key) => {
  const response = await s3Client.send(
    new GetObjectCommand({
      Bucket,
      Key,
      ChecksumMode: config.get('aws.checksumMode')
    })
  )
  const chunks = []
  for await (const chunk of await response.Body) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const readWorkbook = async () => {
  // The parent pipes bytes only for tests. The argument is a flag, never a path.
  if (process.argv[8] === 'stdin') {
    return fs.readFileSync(0)
  }
  const s3Client = constructS3Client()
  return fetchS3Object(s3Client, s3Bucket, s3Key)
}

// TODO: make this unit testable
const run = async () => {
  // argv carries '' (no trace) or sometimes the literal string 'null'; treat both as no trace id.
  const logger = createLogger(traceId && traceId !== 'null' ? traceId : null)
  const buffer = await readWorkbook()
  logger.info(
    `ReferenceNumber: ${referenceNumber} -- Fetching bytes: ${buffer.length}`
  )

  // parse
  const { hasErrors, workbook, movements, rowNumbers, errors } =
    await parseExcelFile(buffer, organisationId, logger, uploadType)

  // Output a base64 serialisation of the workbook object (xlsx bytes, with any error annotations already applied) for the parent to consume.
  const workbookBase64 = workbook
    ? Buffer.from(await workbookToByteArray(workbook, logger)).toString(
        'base64'
      )
    : null

  writeResult({
    hasErrors,
    errors: errors ?? null,
    movements: movements ?? null,
    rowNumbers: rowNumbers ?? null,
    workbookBase64
  })
}

try {
  await run()
  process.exit(0)
} catch (e) {
  // An unexpected parse failure (not a resource breach). Reported under its own
  // `parseError` key — distinct from the `errors` validation map of a normal
  // result — so the parent (spreadsheetSandbox) can tell it apart and reject.
  writeResult({ parseError: e?.message ?? String(e) })
  process.exit(0)
}
/* v8 ignore stop */
