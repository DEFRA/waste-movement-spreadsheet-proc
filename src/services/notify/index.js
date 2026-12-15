import { createAgent } from '#/common/helpers/proxy/setup-proxy.js'
import { config } from '#/config.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import jwt from 'jsonwebtoken'
import wreck from '@hapi/wreck'
import { TRANSIENT_STATUS_CODES } from '#/services/httpStatusCodes.js'
import {
  PermanentApiError,
  TransientApiError
} from '#/common/helpers/exceptions.js'

const govNotifyUrl = 'https://api.notifications.service.gov.uk'

const agent = createAgent()

const createGovukNotifyToken = ({ apiKeyId, serviceId }) => {
  if (apiKeyId && serviceId) {
    return jwt.sign(
      { iss: serviceId, iat: Math.round(Date.now() / 1000) },
      apiKeyId,
      { header: { typ: 'JWT', alg: 'HS256' } }
    )
  } else {
    throw new Error('Notify key not set')
  }
}

const parseGovNotifyKey = () => {
  const apiKey = config.get('notify.govNotifyKey')
  const apiKeyId = apiKey?.substring(apiKey.length - 36, apiKey.length) // nosonar
  const serviceId = apiKey?.substring(apiKey.length - 73, apiKey.length - 37) // nosonar
  return { apiKeyId, serviceId }
}

const prepareUpload = (file) => {
  if (file.length > 2 * 1024 * 1024) {
    throw new Error('File is larger than 2MB.')
  }
  return {
    file: file.toString('base64'),
    filename: null,
    confirm_email_before_download: null,
    retention_period: null
  }
}

const successTemplate = config.get('notify.successTemplate')
const failedTemplate = config.get('notify.failedTemplate')
const failedWithFileTemplate = config.get('notify.failedWithFileTemplate')
export const sendEmail = {
  sendSuccess: async ({
    email,
    name,
    file,
    referenceNumber,
    filename,
    logger
  }) =>
    send({
      template: successTemplate,
      email,
      name,
      file,
      referenceNumber,
      filename,
      logger
    }),
  sendFailed: async ({ email, name, referenceNumber, filename, logger }) =>
    send({
      template: failedTemplate,
      email,
      name,
      referenceNumber,
      filename,
      logger
    }),
  sendValidationFailed: async ({
    email,
    name,
    file,
    referenceNumber,
    filename,
    logger
  }) =>
    send({
      template: failedWithFileTemplate,
      email,
      name,
      file,
      referenceNumber,
      filename,
      logger
    })
}

const send = async ({
  template,
  email,
  name,
  file,
  referenceNumber,
  filename,
  logger
}) => {
  if (!logger) {
    logger = createLogger()
  }
  let nameObject = null

  try {
    if (name) {
      nameObject = JSON.parse(name)
    }
  } catch (error) {
    logger.error(`name is not parsable to JSON: ${error}`)
  }
  try {
    const personalisation = {
      'first name': nameObject ? nameObject.firstName : null,
      'upload id': referenceNumber ?? null,
      filename: filename ?? null
    }
    if (file) {
      logger.info(`Attaching file`)
      personalisation.link_to_file = prepareUpload(file)
    }
    const response = await wreck.post(
      `${govNotifyUrl}/v2/notifications/email`,
      {
        json: 'strict',
        headers: {
          Authorization: 'Bearer ' + createGovukNotifyToken(parseGovNotifyKey())
        },
        payload: {
          email_address: email,
          template_id: template,
          personalisation
        },
        agent
      }
    )
    logger.info(`Email Sent`)
    return response
  } catch (err) {
    logger.error(`Error sending emails: ${err}`)
    logger.debug(
      `Error sending email: ${email} template: ${template} response: ${JSON.stringify(err.output)} name: '${name}'` +
        ` referenceNumber: '${referenceNumber}' filename: '${filename}'`
    )

    const statusCode = err.output?.statusCode
    if (TRANSIENT_STATUS_CODES.has(statusCode)) {
      // temporary error, the caller may want to retry
      throw new TransientApiError(
        `Temporary error from GOV.UK Notify (status ${statusCode})`,
        { statusCode, cause: err }
      )
    } else {
      throw new PermanentApiError(
        `Permanent error from GOV.UK Notify (status ${statusCode})`,
        { statusCode, cause: err }
      )
    }
  }
}
