import { beforeAll, describe, expect, it } from 'vitest'

import { config } from '#/config.js'
const apiKey = config.get('notify.govNotifyKey')

const email = 'someone@example.com'

describe.skipIf(!apiKey)('Intergration tests when apiCode is set', () => {
  let sendEmail
  const file = Buffer.from('{"test": "123"}', 'utf8')

  beforeAll(async () => {
    sendEmail = (await import('./index.js')).sendEmail
  })

  it('should send success email', async () => {
    const emailResponse = await sendEmail.sendSuccess({
      email,
      file,
      name: JSON.stringify({ firstName: 'Joe Bloggs' }),
      logger: console
    })
    expect(emailResponse.res.statusCode).toBe(201)
  })

  it('should send data validation failed email', async () => {
    const emailResponse = await sendEmail.sendValidationFailed({
      email,
      file,
      name: JSON.stringify({ firstName: 'Joe Bloggs' }),
      logger: console
    })
    expect(emailResponse.res.statusCode).toBe(201)
  })

  it('should send upload failed email', async () => {
    const emailResponse = await sendEmail.sendFailed({
      email,
      file,
      name: JSON.stringify({ firstName: 'Joe Bloggs' }),
      logger: console
    })
    expect(emailResponse.res.statusCode).toBe(201)
  })

  it('should send email with an attachment', async () => {
    const emailResponse = await sendEmail.sendSuccess({
      email,
      file,
      name: JSON.stringify({ firstName: 'Joe Bloggs' }),
      logger: console
    })
    expect(emailResponse.res.statusCode).toBe(201)
  })
})
