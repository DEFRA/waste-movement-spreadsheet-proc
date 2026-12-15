import { createLogger } from '#/common/helpers/logging/logger.js'
import { expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import {
  parseExcelFile,
  transformBulkApiErrors,
  updateErrors,
  wasteTrackingIdsToCoords,
  updateCellContent
} from '#/services/spreadsheetImport.js'
import { TRANSIENT_STATUS_CODES } from '#/services/httpStatusCodes.js'
import { TransientApiError } from '#/common/helpers/exceptions.js'
import { faker } from '@faker-js/faker'

const logger = createLogger()

const conf = {
  endpoint: 'http://localhost:3002',
  url: '/bulk/{bulkUploadId}/movements/receive',
  // password is also in compose.yml file
  basicAuth: {
    username: 'waste-organisations-backend',
    password: '92fa681e-44b4-4b9c-8f7a-59c117757452'
  }
}

// Skipped because these calls need a live waste-movement-backend and are not part of CI.
describe.skip('bulk import api calls data - requires service dependencies to be running', () => {
  test('should import some data', { timeout: 50000 }, async () => {
    const { bulkImport } = await import('./bulkImport.js')
    const buffer = await fs.readFile('./test-resources/valid-spreadsheet.xlsx')
    const { movements } = await parseExcelFile(
      buffer,
      '8194cecf-da10-4698-aaaf-f06d2e54ac44',
      console
    )
    // const movements = []
    console.log('movements: ', JSON.stringify(movements, null, 4))
    const res = await bulkImport('abc1234', movements, 'traceId', console, conf)
    expect(res.errors).toBe(undefined)
    expect(true).toBe(false)
  })

  // Skipped because updating tracking ids here needs a live bulk API.
  test.skip(
    'should update waste tracking IDs',
    { timeout: 50000 },
    async () => {
      // const { bulkImport } = await import('./bulkImport.js')
      const buffer = await fs.readFile(
        './test-resources/valid-spreadsheet.xlsx'
      )
      const { rowNumbers, movements, worksheetMetadata } = await parseExcelFile(
        buffer,
        faker.string.uuid(),
        console
      )
      expect(movements.length).toBe(1)
      // const res = await bulkImport(uuidv4().toString(), faker.string.uuid().toString(), console, conf)
      const res = { movements: [{ wasteTrackingId: '26WR8B1H' }] }
      const coords = wasteTrackingIdsToCoords(
        movements,
        rowNumbers,
        res.movements,
        worksheetMetadata
      )
      expect(coords).toEqual([])
    }
  )
})

describe('mock bulk import data', () => {
  const wreckPostMock = vi.fn()
  const wreckPutMock = vi.fn()

  beforeAll(() => {
    vi.doMock('@hapi/wreck', () => ({
      default: {
        post: wreckPostMock.mockReturnValue({ payload: { post: 'response' } }),
        put: wreckPutMock.mockReturnValue({ payload: { put: 'response' } })
      }
    }))
  })

  test('should update waste tracking IDs', { timeout: 50000 }, async () => {
    // const { bulkImport } = await import('./bulkImport.js')
    const buffer = await fs.readFile('./test-resources/valid-spreadsheet.xlsx')
    const {
      hasErrors,
      workbook,
      movements,
      rowNumbers,
      errors,
      worksheetMetadata
    } = await parseExcelFile(buffer, faker.string.uuid(), logger)
    expect(movements.length).toBe(1)
    expect(errors).toEqual({ items: [], movements: [] })
    expect(hasErrors).toEqual(false)
    const bulkImportResult = { movements: [{ wasteTrackingId: '26WR8B1H' }] }
    const coords = wasteTrackingIdsToCoords(
      movements,
      rowNumbers,
      bulkImportResult.movements,
      worksheetMetadata
    )
    expect(coords).toEqual({
      '7. Waste movement level': [
        {
          coords: [2, 9],
          sheet: '7. Waste movement level',
          value: '26WR8B1H'
        }
      ]
    })
    updateCellContent(workbook, coords, worksheetMetadata)
  })

  test('should import some data', { timeout: 100000 }, async () => {
    wreckPostMock.mockReturnValue({
      payload: { errors: [] }
    })

    const { bulkImport } = await import('./bulkImport.js')

    const buffer = await fs.readFile('./test-resources/valid-spreadsheet.xlsx')
    const { movements } = await parseExcelFile(
      buffer,
      '8194cecf-da10-4698-aaaf-f06d2e54ac44',
      logger
    )

    const traceId = faker.string.uuid()
    const res = await bulkImport('abc1234', movements, traceId, logger, conf)
    expect(res.errors).toBe(undefined)
  })

  test('bulkUpdate should use PUT method', { timeout: 100000 }, async () => {
    wreckPutMock.mockReturnValue({
      payload: { movements: [{ wasteTrackingId: 'ABC123' }] }
    })

    const { bulkUpdate } = await import('./bulkImport.js')

    const buffer = await fs.readFile('./test-resources/valid-spreadsheet.xlsx')
    const { movements } = await parseExcelFile(
      buffer,
      '8194cecf-da10-4698-aaaf-f06d2e54ac44',
      logger
    )
    movements[0].wasteTrackingId = 'ABC123'

    const traceId = faker.string.uuid()

    const res = await bulkUpdate('abc1234', movements, traceId, logger, conf)

    expect(res.movements).toEqual([{ wasteTrackingId: 'ABC123' }])

    const expectedRequest = {
      headers: {
        Authorization: expect.anything(),
        'content-type': 'application/json',
        'x-cdp-request-id': traceId
      },
      json: 'strict',
      payload: movements
    }

    expect(wreckPutMock).toHaveBeenCalledWith(
      expect.anything(),
      expectedRequest
    )
  })

  test('should expect some errors', { timeout: 100000 }, async () => {
    wreckPostMock.mockImplementation(async () => {
      // eslint-disable-next-line no-throw-literal
      throw {
        output: { statusCode: 400 },
        data: {
          payload: [
            {},
            { validation: { errors: [{ message: 1 }] } },
            { validation: { errors: [{ message: 2 }, { message: 3 }] } }
          ]
        }
      }
    })

    const { bulkImport } = await import('./bulkImport.js')
    const traceId = faker.string.uuid()

    const res = await bulkImport(
      'abc1234',
      testMovements,
      traceId,
      logger,
      conf
    )
    expect(res.errors).toEqual([{ message: 1 }, { message: 2 }, { message: 3 }])
  })

  test(
    'should return failed when 400 error has undefined data',
    { timeout: 100000 },
    async () => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw { output: { statusCode: 400 } }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const res = await bulkImport(
        'abc1234',
        testMovements,
        traceId,
        logger,
        conf
      )
      expect(res).toEqual({ failed: true })
    }
  )

  test(
    'should return failed when 400 error has non-array payload',
    { timeout: 100000 },
    async () => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw {
          output: { statusCode: 400 },
          data: { payload: 'unexpected string' }
        }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const res = await bulkImport(
        'abc1234',
        testMovements,
        traceId,
        logger,
        conf
      )
      expect(res).toEqual({ failed: true })
    }
  )

  test(
    'should return failed when 400 error has array payload but no validation errors',
    { timeout: 100000 },
    async () => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw { output: { statusCode: 400 }, data: { payload: [{}, {}] } }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const res = await bulkImport(
        'abc1234',
        testMovements,
        traceId,
        logger,
        conf
      )
      expect(res).toEqual({ failed: true })
    }
  )

  test(
    'should return failed when 400 error has array payload that is an object, not an array',
    { timeout: 100000 },
    async () => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw {
          output: { statusCode: 400 },
          data: {
            payload: {
              validation: {
                errors: [
                  {
                    message:
                      '"BulkReceiveMovementRequest" must contain at least 1 items'
                  }
                ]
              }
            }
          }
        }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const res = await bulkImport(
        'abc1234',
        testMovements,
        traceId,
        logger,
        conf
      )
      expect(res.errors).toEqual([
        {
          message: '"BulkReceiveMovementRequest" must contain at least 1 items'
        }
      ])
    }
  )

  test.each([...TRANSIENT_STATUS_CODES])(
    'should throw on transient error (%i)',
    { timeout: 100000 },
    async (statusCode) => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw { output: { statusCode } }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const result = bulkImport('abc1234', testMovements, traceId, logger, conf)
      await expect(result).rejects.toBeInstanceOf(TransientApiError)
      await expect(result).rejects.toMatchObject({
        statusCode,
        cause: { output: { statusCode } }
      })
    }
  )

  test(
    'should return failed for non-transient error (401)',
    { timeout: 100000 },
    async () => {
      wreckPostMock.mockImplementation(async () => {
        // eslint-disable-next-line no-throw-literal
        throw { output: { statusCode: 401 } }
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const res = await bulkImport(
        'abc1234',
        testMovements,
        traceId,
        logger,
        conf
      )
      expect(res).toEqual({ failed: true })
    }
  )

  test(
    'should throw TransientApiError for network error without status code',
    { timeout: 100000 },
    async () => {
      const networkError = new Error('ECONNREFUSED')
      wreckPostMock.mockImplementation(async () => {
        throw networkError
      })

      const { bulkImport } = await import('./bulkImport.js')
      const traceId = faker.string.uuid()

      const result = bulkImport('abc1234', testMovements, traceId, logger, conf)
      await expect(result).rejects.toBeInstanceOf(TransientApiError)
      await expect(result).rejects.toMatchObject({
        statusCode: undefined,
        cause: networkError
      })
    }
  )
})

describe('Error transforms bulk import data', () => {
  test.each([
    [
      './test-resources/example-spreadsheet-3.xlsx',
      [
        {
          errorType: 'UnexpectedError',
          key: '0.wasteItems.0.ewcCodes.0',
          message:
            '"[0].wasteItems[0].ewcCodes[0]" must be a valid EWC code from the official list'
        },
        {
          errorType: 'UnexpectedError',
          key: '0.carrier.meansOfTransport',
          message: '"[0].carrier.meansOfTransport" is required'
        },
        {
          errorType: 'UnexpectedError',
          key: '0.receiver.authorisationNumber',
          message: '"[0].receiver.authorisationNumber" is required'
        }
      ],
      {
        '7. Waste movement level': [
          {
            coords: [22, 9],
            message: 'means of transport is required',
            sheet: '7. Waste movement level'
          },
          {
            coords: [7, 9],
            message: 'authorisation number is required',
            sheet: '7. Waste movement level'
          }
        ],
        '8. Waste item level': [
          {
            coords: [3, 9],
            errorValue: ['060110'],
            message:
              'ewc codes must be a valid EWC code from the official list',
            sheet: '8. Waste item level'
          }
        ]
      }
    ]
  ])(
    'should convert error messages from data import',
    { timeout: 100000 },
    async (fileName, errs, result) => {
      const buffer = await fs.readFile(fileName)
      const {
        workbook,
        hasErrors,
        movements,
        rowNumbers,
        errors,
        worksheetMetadata
      } = await parseExcelFile(
        buffer,
        '8194cecf-da10-4698-aaaf-f06d2e54ac44',
        logger
      )
      if (hasErrors) {
        expect({ fileName, errors, movements, rowNumbers, hasErrors }).toEqual(
          {}
        )
      }
      const e = transformBulkApiErrors(
        movements,
        rowNumbers,
        worksheetMetadata,
        errs
      )
      expect(e).toEqual(result)
      updateErrors(workbook, e, worksheetMetadata)
      await workbook.xlsx.writeFile(
        fileName.replace(/xlsx/, 'with-api-errors.xlsx')
      )
    }
  )
})

const testMovements = [
  {
    carrier: {
      meansOfTransport: 'Inland Waterway',
      organisationName: 'Example Carrier Ltd',
      registrationNumber: 'CBDU000001'
    },
    dateTimeReceived: new Date('2026-01-14T11:05:00.000Z'),
    hazardousWasteConsignmentCode: 'EXAMPLE/10001',
    receipt: {
      address: {
        fullAddress: '1 Example Street',
        postcode: 'ZZ99 9ZZ'
      }
    },
    receiver: {
      authorisationNumber: 'XX9999XX',
      siteName: 'Example Receiver Ltd'
    },
    submittingOrganisation: {
      defraCustomerOrganisationId: '8194cecf-da10-4698-aaaf-f06d2e54ac44'
    },
    wasteItems: [
      {
        containsHazardous: true,
        containsPops: false,
        disposalOrRecoveryCodes: [
          {
            code: 'D9',
            weight: {
              amount: 10000,
              isEstimate: true,
              metric: 'Kilograms'
            }
          }
        ],
        ewcCodes: ['060101'],
        hazardous: {
          components: [
            {
              concentration: 37,
              name: 'Hydrochloric Acid'
            },
            {
              concentration: 9963,
              name: 'Water'
            }
          ],
          hazCodes: ['HP_5', 'HP_8'],
          sourceOfComponents: 'PROVIDED_WITH_WASTE'
        },
        numberOfContainers: 1,
        physicalForm: 'Liquid',
        typeOfContainers: 'TAN',
        wasteDescription: 'Hydrochloric Pickling Acid',
        weight: {
          amount: 10000,
          isEstimate: true,
          metric: 'Kilograms'
        }
      },
      {
        containsHazardous: true,
        containsPops: false,
        disposalOrRecoveryCodes: [
          {
            code: 'R13',
            weight: {
              amount: 2850,
              isEstimate: true,
              metric: 'Kilograms'
            }
          }
        ],
        ewcCodes: ['150110'],
        hazardous: {
          components: [
            {
              concentration: '<1%',
              name: '2-dibutylaminoethanol (5-<7%)'
            },
            {
              concentration: '<1%',
              name: 'Talc (3-<5%)'
            },
            {
              concentration: '<1%',
              name: 'Non-hazardous ink components (Balance)'
            },
            {
              concentration: 'Balance',
              name: 'Metal tins and rags'
            }
          ],
          hazCodes: ['HP_8'],
          sourceOfComponents: 'PROVIDED_WITH_WASTE'
        },
        numberOfContainers: 19,
        physicalForm: 'Solid',
        typeOfContainers: 'WBI',
        wasteDescription: 'Empty tins and rags c/w ink',
        weight: {
          amount: 2850,
          isEstimate: true,
          metric: 'Kilograms'
        }
      },
      {
        containsHazardous: true,
        containsPops: false,
        disposalOrRecoveryCodes: [
          {
            code: 'R13',
            weight: {
              amount: 75,
              isEstimate: true,
              metric: 'Kilograms'
            }
          }
        ],
        ewcCodes: ['140603'],
        hazardous: {
          components: [
            {
              concentration: '100%',
              name: 'Acetone'
            }
          ],
          hazCodes: ['HP_3', 'HP_4'],
          sourceOfComponents: 'PROVIDED_WITH_WASTE'
        },
        numberOfContainers: 3,
        physicalForm: 'Liquid',
        typeOfContainers: 'DRU',
        wasteDescription: 'Acetone',
        weight: {
          amount: 75,
          isEstimate: true,
          metric: 'Kilograms'
        }
      }
    ],
    yourUniqueReference: 'EXAMPLE/10001'
  }
]
