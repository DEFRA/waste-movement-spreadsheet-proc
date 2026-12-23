import { constructS3Client } from '#/services/s3Client.js'

describe('constructS3Client', () => {
  test('returns the same client on later calls', () => {
    expect(constructS3Client()).toBe(constructS3Client())
  })
})
