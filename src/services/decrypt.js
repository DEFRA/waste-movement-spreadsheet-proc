import crypto from 'node:crypto'

const decryptWithKey = (encryptionArray, key) => {
  const [ivB64, ciphertextB64, tagB64] = encryptionArray

  const iv = Buffer.from(ivB64, 'base64')
  const ciphertext = Buffer.from(ciphertextB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64'),
    iv
  )
  decipher.setAuthTag(tag)

  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ])

  return plaintext.toString('utf8')
}

const isAuthenticationFailure = (error) =>
  typeof error?.message === 'string' &&
  error.message.includes('unable to authenticate data')

export const decrypt = (encryptionArray, keyOrKeys) => {
  const keys = (Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]).filter(
    Boolean
  )

  if (keys.length === 0) {
    throw new Error('No encryption key is configured')
  }

  let authenticationError

  for (const key of keys) {
    try {
      return decryptWithKey(encryptionArray, key)
    } catch (error) {
      if (!isAuthenticationFailure(error)) {
        throw error
      }
      authenticationError = error
    }
  }

  throw authenticationError
}
