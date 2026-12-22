import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { encrypt } from '../src/test-utils/encrypt.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const orgId =
  process.env.STATUS_CHECK_ORG_ID ?? '0e21c477-8853-4589-990c-aa782b7431ee'
const authToken = process.env.WASTE_CLIENT_AUTH_LOCAL ?? 'local-dev-key'
const encryptionKey =
  process.env.ENCRYPTION_KEY ?? '1r1S98SiPcNEN0vtKm3uiXchW0KYzScxArmmKrYkfKg='
const baseUrl = process.env.STATUS_CHECK_BASE_URL ?? 'http://localhost:3001'
const workbook = 'test-resources/valid-spreadsheet.xlsx'
const pollIntervalMs = 500
const timeoutMs = 60_000
const terminalStatuses = new Set(['succeeded', 'failed'])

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

const uploadWorkbook = async (s3Key) => {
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

const sendJob = async ({ referenceNumber, s3Key }) => {
  const message = {
    orgId,
    referenceNumber,
    uploadId: referenceNumber,
    uploadType: 'create',
    s3Bucket: 'spreadsheet-jobs',
    s3Key,
    filename: 'valid-spreadsheet.xlsx',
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

  while (Date.now() < deadline) {
    const { statusCode, body } = await requestJson(path, {
      'x-auth-token': authToken
    })
    console.log(`${stamp()} ${statusCode} ${JSON.stringify(body)}`)

    if (statusCode === 200 && terminalStatuses.has(body.status)) {
      return body
    }

    await delay(pollIntervalMs)
  }

  throw new Error(
    `Timed out after ${timeoutMs / 1000}s waiting for succeeded or failed`
  )
}

const referenceNumber = `status-${randomUUID()}`
const s3Key = `${referenceNumber}.xlsx`

await ensureService()
console.log(`Uploading ${workbook} as s3://spreadsheet-jobs/${s3Key}`)
await uploadWorkbook(s3Key)
console.log(
  `Polling GET /organisations/${orgId}/uploads/${referenceNumber} every ${pollIntervalMs}ms`
)

const resultPromise = pollStatus(referenceNumber)
await delay(pollIntervalMs)
await sendJob({ referenceNumber, s3Key })
console.log('Queued create job')

const result = await resultPromise
console.log(`Final status: ${result.status}`)
if (result.status !== 'succeeded') {
  process.exitCode = 1
} else {
  await downloadProcessedFile(result.downloadPath, referenceNumber)
  console.log('Downloaded processed file')
}
