import { HeadObjectCommand } from '@aws-sdk/client-s3'

const isMissingObject = (error) =>
  error.name === 'NotFound' ||
  error.name === 'NoSuchKey' ||
  error.$metadata?.httpStatusCode === 404

export const processedObjectKey = (s3Key) => `${s3Key}-processed`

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
