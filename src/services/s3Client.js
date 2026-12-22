import { S3Client } from '@aws-sdk/client-s3'

import { config } from '#/config.js'

const s3ClientOptions = () => {
  const endpoint = config.get('aws.s3Endpoint')
  return {
    region: config.get('aws.region'),
    forcePathStyle: config.get('aws.forcePathStyle'),
    ...(endpoint ? { endpoint } : {})
  }
}

export const constructS3Client = () => new S3Client(s3ClientOptions())
