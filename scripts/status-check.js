import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { parseExcelFile } from '../src/services/spreadsheetImport.js'
import { encrypt } from '../src/test-utils/encrypt.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const orgId =
  process.env.STATUS_CHECK_ORG_ID ?? '0e21c477-8853-4589-990c-aa782b7431ee'
const authToken = process.env.WASTE_CLIENT_AUTH_LOCAL ?? 'local-dev-key'
const encryptionKey =
  process.env.ENCRYPTION_KEY ?? '1r1S98SiPcNEN0vtKm3uiXchW0KYzScxArmmKrYkfKg='
const baseUrl = process.env.STATUS_CHECK_BASE_URL ?? 'http://localhost:3001'
const pollIntervalMs = 200
const timeoutMs = 60_000
const terminalStatuses = new Set(['succeeded', 'failed'])
const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {}
}
const cases = [
  {
    name: 'success',
    workbook: 'test-resources/valid-spreadsheet.xlsx',
    expectedStatus: 'succeeded',
    parseHasErrors: false,
    mustSee: ['parsing', 'submitting']
  },
  {
    name: 'parse failure',
    workbook: 'test-resources/example-spreadsheet.xlsx',
    expectedStatus: 'failed',
    parseHasErrors: true,
    mustSee: ['parsing'],
    mustNotSee: ['submitting']
  },
  {
    name: 'submission failure',
    workbook: 'test-resources/example-spreadsheet-3.xlsx',
    expectedStatus: 'failed',
    parseHasErrors: false,
    mustSee: ['parsing']
  }
]

const run = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout)
        return
      }
      reject(
        new Error(
          `${command} ${args.join(' ')} exited ${code}${stderr ? `\n${stderr}` : ''}`
        )
      )
    })
  })

const requestJson = async (path, headers = {}) => {
  const response = await fetch(`${baseUrl}${path}`, { headers })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { statusCode: response.status, body }
}

const stamp = () => new Date().toISOString().slice(11, 19)

const ensureService = async () => {
  try {
    const health = await requestJson('/health')
    if (health.statusCode !== 200) {
      throw new Error(`GET /health returned ${health.statusCode}`)
    }
  } catch (error) {
    throw new Error(
      `Processor is not reachable at ${baseUrl}. Start it with npm run start:docker.\n${error.message}`
    )
  }
}

const uploadWorkbook = async (workbook, s3Key) => {
  await run('docker', ['compose', 'cp', workbook, `floci:/tmp/${s3Key}`])
  await run('docker', [
    'compose',
    'exec',
    '-T',
    'floci',
    'aws',
    's3',
    'cp',
    `/tmp/${s3Key}`,
    `s3://spreadsheet-jobs/${s3Key}`
  ])
}

const sendJob = async ({ referenceNumber, s3Key, filename }) => {
  const message = {
    orgId,
    referenceNumber,
    uploadId: referenceNumber,
    uploadType: 'create',
    s3Bucket: 'spreadsheet-jobs',
    s3Key,
    filename,
    encryptedEmail: encrypt('ada@example.com', encryptionKey),
    encryptedName: encrypt(JSON.stringify({ firstName: 'Ada' }), encryptionKey),
    hasError: false
  }

  await run('docker', [
    'compose',
    'exec',
    '-T',
    'floci',
    'aws',
    'sqs',
    'send-message',
    '--endpoint-url',
    'http://127.0.0.1:4566',
    '--queue-url',
    'http://127.0.0.1:4566/000000000000/spreadsheet-jobs',
    '--message-body',
    JSON.stringify(message)
  ])
}

const downloadProcessedFile = async (downloadPath, referenceNumber) => {
  if (!downloadPath) {
    throw new Error('Status response did not include downloadPath')
  }

  const response = await fetch(`${baseUrl}${downloadPath}`, {
    headers: { 'x-auth-token': authToken }
  })
  const body = Buffer.from(await response.arrayBuffer())
  const downloadFile = join(tmpdir(), `${referenceNumber}-processed.xlsx`)

  try {
    await writeFile(downloadFile, body)
    console.log(
      `${stamp()} GET ${downloadPath} ${response.status} ${body.length} bytes -> ${downloadFile}`
    )

    if (response.status !== 200) {
      throw new Error(`Download returned ${response.status}`)
    }
    if (body.length === 0) {
      throw new Error('Downloaded file is empty')
    }
    if (body.subarray(0, 2).toString() !== 'PK') {
      throw new Error('Downloaded file is not an xlsx workbook')
    }
  } finally {
    await unlink(downloadFile).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
    })
  }
}

const pollStatus = async (referenceNumber) => {
  const deadline = Date.now() + timeoutMs
  const path = `/organisations/${orgId}/uploads/${referenceNumber}`
  const seenStatuses = new Set()

  while (Date.now() < deadline) {
    const { statusCode, body } = await requestJson(path, {
      'x-auth-token': authToken
    })
    console.log(`${stamp()} ${statusCode} ${JSON.stringify(body)}`)

    if (statusCode === 200 && body.status) {
      seenStatuses.add(body.status)
    }

    if (
      statusCode === 200 &&
      terminalStatuses.has(body.status) &&
      body.processedFileAvailable
    ) {
      return { body, seenStatuses }
    }

    await delay(pollIntervalMs)
  }

  throw new Error(
    `Timed out after ${timeoutMs / 1000}s waiting for a terminal status and processed file`
  )
}

const assertParsedWorkbook = async (testCase) => {
  const parsed = await parseExcelFile(
    await readFile(join(repoRoot, testCase.workbook)),
    orgId,
    logger
  )
  if (Boolean(parsed.hasErrors) !== testCase.parseHasErrors) {
    throw new Error(
      `${testCase.name}: expected parse hasErrors ${testCase.parseHasErrors}, got ${Boolean(parsed.hasErrors)}`
    )
  }
}

const assertCase = (testCase, result, seenStatuses) => {
  if (result.status !== testCase.expectedStatus) {
    throw new Error(
      `${testCase.name}: expected ${testCase.expectedStatus}, got ${result.status}`
    )
  }

  for (const status of testCase.mustSee ?? []) {
    if (!seenStatuses.has(status)) {
      throw new Error(`${testCase.name}: did not see status ${status}`)
    }
  }

  for (const status of testCase.mustNotSee ?? []) {
    if (seenStatuses.has(status)) {
      throw new Error(`${testCase.name}: saw unexpected status ${status}`)
    }
  }
}

const runCase = async (testCase) => {
  const referenceNumber = `status-${randomUUID()}`
  const s3Key = `${referenceNumber}.xlsx`
  const filename = basename(testCase.workbook)

  console.log(`\n== ${testCase.name}: ${testCase.workbook}`)
  await assertParsedWorkbook(testCase)
  console.log(
    `Uploading ${testCase.workbook} as s3://spreadsheet-jobs/${s3Key}`
  )
  await uploadWorkbook(testCase.workbook, s3Key)
  console.log(
    `Polling GET /organisations/${orgId}/uploads/${referenceNumber} every ${pollIntervalMs}ms`
  )

  const resultPromise = pollStatus(referenceNumber)
  await delay(pollIntervalMs)
  await sendJob({ referenceNumber, s3Key, filename })
  console.log('Queued create job')

  const { body, seenStatuses } = await resultPromise
  console.log(`Final status: ${body.status}`)
  assertCase(testCase, body, seenStatuses)
  await downloadProcessedFile(body.downloadPath, referenceNumber)
  console.log(`Downloaded processed file for ${testCase.name}`)
}

await ensureService()

const failures = []
for (const testCase of cases) {
  try {
    await runCase(testCase)
  } catch (error) {
    failures.push(`${testCase.name}: ${error.message}`)
    console.error(error.message)
  }
}

if (failures.length > 0) {
  console.error(`Failed ${failures.length} case(s)`)
  process.exitCode = 1
} else {
  console.log('\nAll status checks passed')
}
