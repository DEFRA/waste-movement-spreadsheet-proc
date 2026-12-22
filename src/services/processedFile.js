import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'

import { config } from '#/config.js'
import { HTTP_NOT_FOUND } from '#/services/httpStatusCodes.js'

const isMissingObject = (error) =>
  error.name === 'NotFound' ||
  error.name === 'NoSuchKey' ||
  error.$metadata?.httpStatusCode === HTTP_NOT_FOUND

export const processedObjectKey = (s3Key) => `${s3Key}-processed`

export const getProcessedFile = async (s3Client, { s3Bucket, s3Key }) => {
  if (!s3Bucket || !s3Key) {
    return null
  }

  try {
    return await s3Client.send(
      new GetObjectCommand({
        Bucket: s3Bucket,
        Key: processedObjectKey(s3Key),
        ChecksumMode: config.get('aws.checksumMode')
      })
    )
  } catch (error) {
    if (isMissingObject(error)) {
      return null
    }
    throw error
  }
}

export const processedFileExists = async (s3Client, { s3Bucket, s3Key }) => {
  if (!s3Bucket || !s3Key) {
    return false
  }

  try {
    await s3Client.send(
      new HeadObjectCommand({
        Bucket: s3Bucket,
        Key: processedObjectKey(s3Key)
      })
    )
    return true
  } catch (error) {
    if (isMissingObject(error)) {
      return false
    }
    throw error
  }
}
