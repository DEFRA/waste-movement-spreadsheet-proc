import fs from 'node:fs/promises'
import {
  parseExcelFile,
  transformBulkApiErrors,
  updateCellContent,
  wasteTrackingIdsToCoords,
  joinWasteItems
} from '#/services/spreadsheetImport.js'
import {
  correctDateTimezone,
  parseBoolean,
  parseComponentCodes,
  parseComponentNames,
  parseContainerType,
  parseDisposalCodes,
  parseEstimate,
  parseEWCCodes,
  parseHazCodes,
  parseRegStatements,
  parseTitleCase,
  parseToNumber,
  parseToString,
  requiredString
} from '#/services/spreadsheetImport/parsers.js'
import {
  appendMessageToCell,
  cellValueText
} from '#/services/spreadsheetImport/excel.js'
import {
  coerceRegistrationNumberWhenReasonSupplied,
  validateMovementHasWasteItems,
  validateWasteTrackingIdExists,
  validateWasteTrackingIdMissing,
  populateWholeItemDisposalCodes
} from '#/services/spreadsheetImport/transforms.js'
import { expect } from 'vitest'
import * as excelImportModule from '#/services/spreadsheetImport/excel.js'
import { createLogger } from '#/common/helpers/logging/logger.js'
import { getWorksheetMeta } from '#/services/spreadsheetImport/worksheetMetadata.js'

const logger = createLogger()

describe('some unit tests for parsers', () => {
  test('ewc codes can be numbers', () => {
    expect(parseEWCCodes(null, '01 01 01')).toEqual(['010101'])
    expect(parseEWCCodes(null, '01 01 01;010101')).toEqual(['010101', '010101'])
    expect(parseEWCCodes(null, 101010)).toEqual(['101010'])
    expect(parseEWCCodes([], 101010)).toEqual(['101010'])
    expect(parseEWCCodes(['01 01 01'], 101010)).toEqual(['01 01 01', '101010'])
    expect(parseEWCCodes(null, ';01 01 01;;010101;')).toEqual([
      '010101',
      '010101'
    ])
    expect(parseEWCCodes(['01 01 01'], ';101010')).toEqual([
      '01 01 01',
      '101010'
    ])
    expect(() =>
      parseEWCCodes(null, {
        toString: () => {
          throw new Error('error')
        }
      })
    ).toThrow()
  })

  test('parseRegStatements', () => {
    expect(parseRegStatements(null, '123;456')).toEqual([123, 456])
    expect(parseRegStatements([123], '456')).toEqual([123, 456])
    expect(() =>
      parseRegStatements(null, {
        toString: () => {
          throw new Error('error')
        }
      })
    ).toThrow()
  })

  test('parseEstimate', () => {
    expect(parseEstimate(null, String('est'))).toEqual(true)
    expect(parseEstimate(null, 'act')).toEqual(false)
    expect(() => parseEstimate(null, null)).toThrow()
  })

  test('parseBoolean', () => {
    expect(parseBoolean(null, String('true'))).toEqual(true)
    expect(parseBoolean(null, false)).toEqual(false)
    expect(parseBoolean(null, { formula: 'FALSE()' })).toEqual(false)
    expect(() => parseBoolean(null, null)).toThrow()
  })

  test('parseDisposalCodes', () => {
    expect(parseDisposalCodes(null, 'D09 = 10,000 = kg = Estimate')).toEqual([
      {
        code: 'D9',
        weight: {
          amount: 10000,
          isEstimate: true,
          metric: 'Kilograms'
        }
      }
    ])
    expect(parseDisposalCodes(null, 'D90 = 10,000 = fish = Actual')).toEqual([
      {
        code: 'D90',
        weight: {
          amount: 10000,
          isEstimate: false,
          metric: 'fish'
        }
      }
    ])
    expect(parseDisposalCodes(null, 'R01 = 0.95 = Tonnes = Est')).toEqual([
      {
        code: 'R1',
        weight: {
          amount: 0.95,
          isEstimate: true,
          metric: 'Tonnes'
        }
      }
    ])
    expect(parseDisposalCodes(null, 'R01 = 10,000.95 = Tonnes = Est')).toEqual([
      {
        code: 'R1',
        weight: {
          amount: 10000.95,
          isEstimate: true,
          metric: 'Tonnes'
        }
      }
    ])
    expect(
      parseDisposalCodes(
        null,
        'R01 = 10,000.95 = Tonnes = Est; R02 = 10,000.95 = Tonnes = Est'
      )
    ).toEqual([
      {
        code: 'R1',
        weight: {
          amount: 10000.95,
          isEstimate: true,
          metric: 'Tonnes'
        }
      },
      {
        code: 'R2',
        weight: {
          amount: 10000.95,
          isEstimate: true,
          metric: 'Tonnes'
        }
      }
    ])
    expect(parseDisposalCodes(null, 'R01 = fish = Tonnes = Est')).toEqual([
      {
        code: 'R1',
        weight: {
          amount: 'fish',
          isEstimate: true,
          metric: 'Tonnes'
        }
      }
    ])
  })

  test('parseDisposalCodes with defaults', () => {
    expect(parseDisposalCodes(null, 'R_ 01')).toEqual([
      {
        code: 'R1',
        weight: 'whole item'
      }
    ])
    expect(() => parseDisposalCodes(null, 'R01; R02')).toThrow(
      /Cannot parse disposal.*/
    )
    expect(
      populateWholeItemDisposalCodes({
        yourUniqueReference: 'REF1',
        wasteItems: [
          {
            weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
            disposalOrRecoveryCodes: [{ code: 'R1', weight: 'whole item' }]
          }
        ]
      })
    ).toEqual({
      yourUniqueReference: 'REF1',
      wasteItems: [
        {
          weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
          disposalOrRecoveryCodes: [
            {
              code: 'R1',
              weight: { amount: 100, isEstimate: true, metric: 'Tonnes' }
            }
          ]
        }
      ]
    })

    expect(
      populateWholeItemDisposalCodes({
        yourUniqueReference: 'REF1',
        wasteItems: [
          {
            weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
            disposalOrRecoveryCodes: [{ code: 'R1', weight: {} }]
          }
        ]
      })
    ).toEqual({
      yourUniqueReference: 'REF1',
      wasteItems: [
        {
          weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
          disposalOrRecoveryCodes: [{ code: 'R1', weight: {} }]
        }
      ]
    })

    expect(
      populateWholeItemDisposalCodes({
        yourUniqueReference: 'REF1',
        wasteItems: [
          {
            weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
            disposalOrRecoveryCodes: [
              { code: 'R1', weight: 'whole item' },
              { code: 'R1', weight: 'whole item' }
            ]
          }
        ]
      })
    ).toEqual({
      yourUniqueReference: 'REF1',
      wasteItems: [
        {
          weight: { amount: 100, isEstimate: true, metric: 'Tonnes' },
          disposalOrRecoveryCodes: [
            { code: 'R1', weight: 'whole item' },
            { code: 'R1', weight: 'whole item' }
          ]
        }
      ]
    })
  })

  test('parseComponentCodes', () => {
    expect(
      parseComponentCodes(null, 'Hydrochloric Acid = 37; Water = 9963')
    ).toEqual([
      {
        code: 'Hydrochloric Acid',
        concentration: 37
      },
      {
        code: 'Water',
        concentration: 9963
      }
    ])
    expect(
      parseComponentCodes(null, 'Mercury=0.35;Arsenic=300;Chromium=0.42;')
    ).toEqual([
      { code: 'Mercury', concentration: 0.35 },
      { code: 'Arsenic', concentration: 300 },
      { code: 'Chromium', concentration: 0.42 }
    ])
    expect(() => parseComponentCodes(null, 'ontehu')).toThrow()
  })

  test('parseHazCodes', () => {
    expect(parseHazCodes(null, 'HP0120')).toEqual(['HP_120'])
    expect(() => parseHazCodes(null, null)).toThrow()
  })

  test('parseContainerType', () => {
    expect(parseContainerType(null, '[ABC] fish')).toEqual('ABC')
    expect(parseContainerType('ABC', null)).toEqual('ABC')
  })

  test('parseTitleCase', () => {
    expect(parseTitleCase(null, 'road')).toEqual('Road')
    expect(parseTitleCase(null, 'ROAD')).toEqual('Road')
    expect(parseTitleCase(null, '  road  ')).toEqual('Road')
    expect(parseTitleCase(null, 'inland waterway')).toEqual('Inland Waterway')
    expect(parseTitleCase(null, 'INLAND WATERWAY')).toEqual('Inland Waterway')
    expect(parseTitleCase(null, 'kilograms')).toEqual('Kilograms')
    expect(parseTitleCase(null, 'TONNES')).toEqual('Tonnes')
    expect(parseTitleCase(null, 'liquid')).toEqual('Liquid')
    expect(parseTitleCase(null, 'SOLID')).toEqual('Solid')
    expect(parseTitleCase(null, 123)).toEqual('123')
    expect(parseTitleCase('existing', null)).toEqual('existing')
    expect(parseTitleCase('existing', '   ')).toEqual('existing')
    expect(parseTitleCase('existing', '')).toEqual('existing')
  })

  test('parseToString', () => {
    expect(parseToString(null, 123)).toEqual('123')
    expect(parseToString('ABC', null)).toEqual('ABC')
    expect(parseToString(null, ' ABC ')).toEqual('ABC')
    expect(parseToString(5, '   ')).toEqual(5)
  })

  test('parseToNumber keeps numeric zero', () => {
    expect(parseToNumber(null, 0)).toEqual(0)
    expect(parseToNumber(null, '0')).toEqual(0)
    expect(parseToNumber(5, null)).toEqual(5)
    expect(parseToNumber(5, '')).toEqual(5)
    expect(parseToNumber(5, '   ')).toEqual(5)
    expect(parseToNumber(null, 12)).toEqual(12)
  })

  test('parseHazCodes ignores empty cells', () => {
    expect(parseHazCodes(null, '')).toEqual([])
    expect(parseHazCodes(null, '   ')).toEqual([])
    expect(parseHazCodes(['HP_1'], '')).toEqual(['HP_1'])
  })

  test('correctDateTimezone parses UK datetime text to a Date', () => {
    const parsed = correctDateTimezone(null, '01/10/2026 07:42:26')
    expect(parsed).toBeInstanceOf(Date)
    expect(parsed.getFullYear()).toBe(2026)
    expect(parsed.getMonth()).toBe(9)
    expect(parsed.getDate()).toBe(1)
    expect(parsed.getHours()).toBe(7)
    expect(parsed.getMinutes()).toBe(42)
    expect(parsed.getSeconds()).toBe(26)
    const dateOnly = correctDateTimezone(null, '01/10/2026')
    expect(dateOnly).toBeInstanceOf(Date)
    expect(dateOnly.getFullYear()).toBe(2026)
    expect(dateOnly.getMonth()).toBe(9)
    expect(dateOnly.getDate()).toBe(1)
    expect(dateOnly.getHours()).toBe(0)
    const withoutSeconds = correctDateTimezone(null, '01/10/2026 07:42')
    expect(withoutSeconds.getHours()).toBe(7)
    expect(withoutSeconds.getMinutes()).toBe(42)
    expect(withoutSeconds.getSeconds()).toBe(0)
  })

  test('correctDateTimezone treats ISO-like text without a zone as UK local time (DR-217)', () => {
    const oldTimezone = process.env.TZ
    process.env.TZ = 'Europe/London'
    try {
      expect(correctDateTimezone(null, '2026-10-16T16:39:53')).toEqual(
        new Date('2026-10-16T15:39:53.000Z')
      ) // BST
      expect(correctDateTimezone(null, '2025-12-15 12:12:28')).toEqual(
        new Date('2025-12-15T12:12:28.000Z')
      ) // GMT
      expect(correctDateTimezone('existing', '2025-02-31 10:00')).toBe(
        '2025-02-31 10:00'
      ) // invalid, unchanged
    } finally {
      process.env.TZ = oldTimezone
    }
  })

  test('correctDateTimezone leaves unparseable UK datetime text unchanged', () => {
    expect(correctDateTimezone('existing', '31/02/2026')).toBe('31/02/2026')
    expect(correctDateTimezone('existing', '01/10/2026 07:42:26 extra')).toBe(
      '01/10/2026 07:42:26 extra'
    )
    expect(correctDateTimezone('existing', '99/99/99')).toBe('99/99/99')
    expect(correctDateTimezone('existing', '01/10/2026 07')).toBe(
      '01/10/2026 07'
    )
    expect(correctDateTimezone('existing', '01/10/2026 07:42:xx')).toBe(
      '01/10/2026 07:42:xx'
    )
    expect(correctDateTimezone('existing', '01/10/2026 07:42:26:01')).toBe(
      '01/10/2026 07:42:26:01'
    )
    expect(correctDateTimezone('existing', '01/10/0999')).toBe('01/10/0999')
    expect(correctDateTimezone('existing', '')).toBe('existing')
  })

  test('correctDateTimezone leaves Excel Date objects as dates', () => {
    const input = new Date('2026-10-01T07:42:26.000Z')
    const parsed = correctDateTimezone(null, input)
    expect(parsed).toBeInstanceOf(Date)
  })

  test('parseComponentNames', () => {
    expect(parseComponentNames(null, 'abc=123;def=7.1;')).toEqual([
      { concentration: 123, name: 'abc' },
      { concentration: 7.1, name: 'def' }
    ])
    expect(parseComponentNames(null, 'abc=123')).toEqual([
      { concentration: 123, name: 'abc' }
    ])
    expect(() => parseComponentNames(null, 'abc')).toThrow(
      'Cannot parse component names'
    )
  })

  test('parseComponentCodes with a concentration operator', () => {
    expect(parseComponentCodes(null, 'ALD=>10;END=<0.5;HCB=30')).toEqual([
      { code: 'ALD', concentration: 10, concentrationOperator: '=>' },
      { code: 'END', concentration: 0.5, concentrationOperator: '=<' },
      { code: 'HCB', concentration: 30 }
    ])
    expect(parseComponentCodes(null, 'ALD = > 10')).toEqual([
      { code: 'ALD', concentration: 10, concentrationOperator: '= >' }
    ])
    expect(parseComponentCodes(null, 'ALD=>=10')).toEqual([
      { code: 'ALD', concentration: 10, concentrationOperator: '=>=' }
    ])
  })

  test('parseComponentNames with a concentration operator', () => {
    expect(
      parseComponentNames(null, 'Mercury=>10;Lead=<0.5;Arsenic=30')
    ).toEqual([
      { name: 'Mercury', concentration: 10, concentrationOperator: '=>' },
      { name: 'Lead', concentration: 0.5, concentrationOperator: '=<' },
      { name: 'Arsenic', concentration: 30 }
    ])
    expect(parseComponentNames(null, 'Mercury=ten')).toEqual([
      { name: 'Mercury', concentration: 'ten' }
    ])
  })

  test('parseComponentNames passes the operator and concentration through', () => {
    expect(parseComponentNames(null, 'benzene=>0.8')).toEqual([
      { name: 'benzene', concentration: 0.8, concentrationOperator: '=>' }
    ])
    expect(
      parseComponentNames(
        null,
        'Cadmium=9.8;Hexavalent chromium=>8;Toluene=0.8'
      )
    ).toEqual([
      { name: 'Cadmium', concentration: 9.8 },
      {
        name: 'Hexavalent chromium',
        concentration: 8,
        concentrationOperator: '=>'
      },
      { name: 'Toluene', concentration: 0.8 }
    ])
    expect(parseComponentNames(null, 'benzene>=0.8')).toEqual([
      { name: 'benzene', concentration: 0.8, concentrationOperator: '>=' }
    ])
    expect(parseComponentNames(null, 'benzene=+8')).toEqual([
      { name: 'benzene', concentration: 8, concentrationOperator: '=+' }
    ])
    expect(parseComponentNames(null, 'chromium?8')).toEqual([
      { name: 'chromium', concentration: 8, concentrationOperator: '?' }
    ])
    expect(
      parseComponentNames(
        null,
        'Cadmium=9.8;Hexavalent chromium=?8;Toluene=0.8'
      )
    ).toEqual([
      { name: 'Cadmium', concentration: 9.8 },
      {
        name: 'Hexavalent chromium',
        concentration: 8,
        concentrationOperator: '=?'
      },
      { name: 'Toluene', concentration: 0.8 }
    ])
    expect(
      parseComponentNames(null, 'Chromium=34;arsenic trioxide=*87')
    ).toEqual([
      { name: 'Chromium', concentration: 34 },
      {
        name: 'arsenic trioxide',
        concentration: 87,
        concentrationOperator: '=*'
      }
    ])
    expect(parseComponentNames(null, 'Acetone = 100%')).toEqual([
      { name: 'Acetone', concentration: '100%' }
    ])
    expect(parseComponentNames(null, 'x=<1%')).toEqual([
      { name: 'x', concentration: '1%', concentrationOperator: '=<' }
    ])
    expect(
      parseComponentNames(null, 'Hydrochloric Acid = <=37%; Water = Balance')
    ).toEqual([
      {
        name: 'Hydrochloric Acid',
        concentration: '37%',
        concentrationOperator: '= <='
      },
      { name: 'Water', concentration: 'Balance' }
    ])
    expect(
      parseComponentNames(null, '2-dibutylaminoethanol (5-<7%) = <1%')
    ).toEqual([
      {
        name: '2-dibutylaminoethanol (5-<7%)',
        concentration: '1%',
        concentrationOperator: '= <'
      }
    ])
  })

  test('parseComponentNames keeps punctuation inside a chemical name', () => {
    expect(parseComponentNames(null, '2,4-foophenol>=10')).toEqual([
      { name: '2,4-foophenol', concentration: 10, concentrationOperator: '>=' }
    ])
    expect(parseComponentNames(null, "3,3'-dichlorobenzidine=10")).toEqual([
      { name: "3,3'-dichlorobenzidine", concentration: 10 }
    ])
    expect(parseComponentNames(null, 'Lead(II) oxide = 10')).toEqual([
      { name: 'Lead(II) oxide', concentration: 10 }
    ])
  })

  test('parseComponentNames keeps a second component on a new line in the concentration', () => {
    expect(parseComponentNames(null, 'benzene=0.8\ntoluene=1.2')).toEqual([
      { name: 'benzene', concentration: '0.8\ntoluene=1.2' }
    ])
    expect(parseComponentNames(null, 'benzene=0.8;\ntoluene=1.2')).toEqual([
      { name: 'benzene', concentration: 0.8 },
      { name: 'toluene', concentration: 1.2 }
    ])
  })

  test('validateMovementHasWasteItems', () => {
    expect(() =>
      validateMovementHasWasteItems(3)({ yourUniqueReference: 'fish' })
    ).toThrow()
    expect(() =>
      validateMovementHasWasteItems(3)({
        yourUniqueReference: 'fish',
        wasteItems: []
      })
    ).toThrow()
    expect(
      validateMovementHasWasteItems(3)({
        yourUniqueReference: 'fish',
        wasteItems: [{}]
      })
    ).toEqual({ yourUniqueReference: 'fish', wasteItems: [{}] })
  })
})

describe('coerceRegistrationNumberWhenReasonSupplied', () => {
  test('ads blank string', () => {
    const m = { carrier: { reasonForNoRegistrationNumber: 'something' } }
    expect(coerceRegistrationNumberWhenReasonSupplied(m)).toEqual({
      carrier: {
        reasonForNoRegistrationNumber: 'something',
        registrationNumber: ''
      }
    })
  })
})

describe('validateWasteTrackingIds', () => {
  test('returns errors when wasteTrackingId is missing', () => {
    expect(() =>
      validateWasteTrackingIdExists(2)({ yourUniqueReference: 'REF2' })
    ).toThrow('Waste Tracking ID is required')
  })

  test('returns movement when all wasteTrackingIds are present', () => {
    const m = { yourUniqueReference: 'REF1', wasteTrackingId: 'WTID123' }
    expect(validateWasteTrackingIdExists(2)(m)).toEqual(m)
  })
})

describe('validateNoWasteTrackingIds', () => {
  test('returns errors when wasteTrackingId is present', () => {
    expect(() =>
      validateWasteTrackingIdMissing(2)({
        yourUniqueReference: 'REF2',
        wasteTrackingId: 'WTID123'
      })
    ).toThrow('Waste Tracking ID must not be present on a create upload')
  })

  test('returns empty array when no wasteTrackingIds are present', () => {
    const m = { yourUniqueReference: 'REF1' }
    expect(validateWasteTrackingIdMissing(2)(m)).toEqual(m)
  })
})

describe('some excel unit tests', () => {
  test.each([
    ['test', 'test'],
    [{ richText: [{ text: 'test' }] }, 'test'],
    [
      {
        richText: [
          { font: { name: 'Calibri' }, text: 'R1 = 0.75 = Tonnes = Estimate' }
        ]
      },
      'R1 = 0.75 = Tonnes = Estimate'
    ],
    [123, 123],
    [0, 0],
    [true, true],
    [false, false],
    [null, ''],
    [undefined, ''],
    ['', ''],
    [{ richText: [{ text: 'a' }, { text: 'b' }] }, 'ab'],
    [{ richText: [{ text: '' }] }, ''],
    [{ richText: [{ a: 'a' }, { a: 'b' }] }, '[object Object][object Object]']
  ])('getting cell value text: %s -> %s', (val, text) => {
    const result = cellValueText(val)
    expect(result).toEqual(text)
  })

  test.each([[null], [undefined]])(
    'cellValueText(%s) never returns null or undefined',
    (val) => {
      expect(cellValueText(val)).toBeDefined()
      expect(cellValueText(val)).not.toBeNull()
    }
  )

  test.each([
    [{}, 'test', { richText: [{ text: 'test' }] }],
    [
      { value: { richText: [{ text: 'test' }] } },
      'test',
      { richText: [{ text: 'test' }, { text: '\ntest' }] }
    ],
    [
      {},
      'test',
      { richText: [{ text: 'test', font: { name: 'Comic Sans' } }] },
      { name: 'Comic Sans' }
    ]
  ])('should update cell text', (cell, message, result, font) => {
    expect(appendMessageToCell(cell, message, font)).toEqual(result)
  })
})

describe('some join items tests', () => {
  test('should join data', () => {
    const worksheetMetadata = {
      worksheets: {
        ls: {
          target: 'leaves',
          firstRowOfData: 2,
          worksheetName: 'ls',
          mapping: [
            [],
            ['branchId', requiredString],
            [['fish', requiredString]]
          ]
        },
        bs: {
          target: 'branches',
          firstRowOfData: 2,
          worksheetName: 'bs',
          mapping: [
            [],
            ['trunkId', requiredString],
            ['branchId', requiredString],
            [['dog', requiredString]]
          ]
        },
        ts: {
          target: 'trunks',
          firstRowOfData: 2,
          worksheetName: 'ts',
          mapping: [
            [],
            [],
            ['trunkId', requiredString],
            [['cat', requiredString]]
          ]
        }
      },
      joins: [
        {
          joinKey: ['branchId'],
          keys: ['branches', 'leaves'],
          target: ['leaves'],
          rowNames: ['branchRow', 'leafRow'],
          refCols: [2, 1]
        },
        {
          joinKey: ['trunkId'],
          keys: ['trunks', 'branches'],
          target: ['branches'],
          rowNames: ['trunkRow', 'branchRow'],
          refCols: [2, 1]
        }
      ],
      errors: { ls: 1, bs: 1, ts: 1 },
      defaultErrorWorksheet: 'ts',
      copyFromResult: [
        { source: ['id'], target: { worksheetName: 'ts', col: 2 } }
      ],
      transform: (fn) => fn
    }

    const flatData = {
      trunks: { elements: [{ trunkId: 1, cat: 'cat' }] },
      branches: { elements: [{ trunkId: 1, branchId: 1, dog: 'dog' }] },
      leaves: { elements: [{ leafId: 1, branchId: 1, fish: 'fish' }] }
    }
    const data = joinWasteItems(flatData, worksheetMetadata)
    expect(data.trunks).toEqual([
      {
        branches: [
          { branchId: 1, dog: 'dog', leaves: [{ fish: 'fish', leafId: 1 }] }
        ],
        cat: 'cat',
        trunkId: 1
      }
    ])
  })

  test('should support flat data', () => {
    const worksheetMetadata = {
      worksheets: {
        ls: {
          target: 'lakes',
          firstRowOfData: 2,
          worksheetName: 'ls',
          mapping: [[], ['lakeId', requiredString], [['fish', requiredString]]]
        },
        ts: {
          target: 'trees',
          firstRowOfData: 2,
          worksheetName: 'ts',
          mapping: [
            [],
            [],
            ['treeId', requiredString],
            [['cat', requiredString]]
          ]
        }
      },
      joins: [],
      errors: { ls: 1, ts: 1 },
      defaultErrorWorksheet: 'ts',
      copyFromResult: [
        { source: ['id'], target: { worksheetName: 'ts', col: 2 } }
      ],
      transform: (fn) => fn
    }
    const flatData = {
      trees: { elements: [{ treeId: 1, cat: 'cat' }] },
      lakes: { elements: [{ lakeId: 1, fish: 'fish' }] }
    }
    const data = joinWasteItems(flatData, worksheetMetadata)
    expect(data.trees).toEqual([{ cat: 'cat', treeId: 1 }])
    expect(data.lakes).toEqual([{ fish: 'fish', lakeId: 1 }])
  })
})

const mockWorksheet = (fakeData, rowPadding = 8) => {
  const fakeRows = Array.apply(null, Array(rowPadding))
    .map(() => [])
    .concat(fakeData)
  return {
    eachRow: (rowCallback) => {
      fakeRows.forEach((r, i) => {
        const row = {
          getCell: (col) => {
            return { value: r[col - 1] }
          },
          eachCell: (cellCallback) => {
            r.forEach((c, j) => {
              cellCallback({ value: c }, j + 1)
            })
          }
        }
        rowCallback(row, i + 1)
      })
    },
    getRow: (rowNumber) => ({
      getCell: (colNumber) => {
        const row = fakeRows[rowNumber]
        const text = colNumber < row?.length ? row[colNumber] : ''
        return {
          value: { richText: [{ text }] }
        }
      }
    })
  }
}

const mockWorkbook = (buffer, movementData, itemData) => ({
  xlsx: { writeBuffer: async () => buffer, writeFile: async () => null },
  getWorksheet: (wsName) => {
    const w = {
      bumf: mockWorksheet([[], ['', 'Report receipt of waste', '2', '3']], 0),
      '7. Waste movement level': mockWorksheet(movementData),
      '8. Waste item level': mockWorksheet(itemData)
    }
    return w[wsName]
  },
  worksheets: [
    { name: 'bumf' },
    { name: '7. Waste movement level' },
    { name: '8. Waste item level' }
  ]
})

describe('transformBulkApiErrors', () => {
  const worksheetMetadata = getWorksheetMeta(
    mockWorkbook(null, [], []),
    (x) => x,
    {},
    console
  )

  test('distinct should deduplicate identical errors for the same cell', () => {
    const movementData = [
      {
        yourUniqueReference: 'REF1',
        carrier: { organisationName: 'Carrier Ltd' }
      }
    ]
    const rowNumbers = { REF1: { movementRow: 9 } }
    const duplicateError = {
      key: '0.carrier.organisationName',
      message: '"0.carrier.organisationName" is required'
    }

    const result = transformBulkApiErrors(
      movementData,
      rowNumbers,
      worksheetMetadata,
      [duplicateError, duplicateError]
    )
    const errors = result['7. Waste movement level']
    expect(errors).toHaveLength(1)
  })

  test.each([
    {
      apiErrors: [
        {
          key: '0.submittingOrganisation',
          errorType: 'BusinessRuleViolation',
          message:
            'submitting organisation the submitting organisation does not match the Organisation that created the original waste item record'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [3, 9],
            message:
              'submitting organisation the submitting organisation does not match the Organisation that created the original waste item record',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: '0',
          errorType: 'BusinessRuleViolation',
          message:
            '"reasonForNoConsignmentCode" is required when wasteItems[*].ewcCodes contains a hazardous code and hazardousWasteConsignmentCode is not provided'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [13, 9],
            message:
              'reason for no consignment code is required when wasteItems[*].ewcCodes contains a hazardous code and hazardousWasteConsignmentCode is not provided',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: '0',
          errorType: 'BusinessRuleViolation',
          message: 'error message with no key at the beginning'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [null, 9],
            message: 'error message with no key at the beginning',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: 'estimatedDateTimeCollected',
          errorType: 'NotAllowed',
          message: '"estimatedDateTimeCollected" is not allowed'
        },
        {
          key: 'hazardousWasteConsignmentCode',
          errorType: 'NotAllowed',
          message: '"hazardousWasteConsignmentCode" is not allowed'
        },
        {
          key: 'reasonForNoConsignmentCode',
          errorType: 'NotAllowed',
          message: '"reasonForNoConsignmentCode" is not allowed'
        },
        {
          key: 'yourUniqueReference',
          errorType: 'NotAllowed',
          message: '"yourUniqueReference" is not allowed'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [3, 9],
            message: 'estimated date time collected is not allowed',
            sheet: '7. Waste movement level'
          },
          {
            coords: [3, 9],
            message: 'hazardous waste consignment code is not allowed',
            sheet: '7. Waste movement level'
          },
          {
            coords: [3, 9],
            message: 'reason for no consignment code is not allowed',
            sheet: '7. Waste movement level'
          },
          {
            coords: [3, 9],
            message: 'your unique reference is not allowed',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: '0.carrier',
          errorType: 'BusinessRuleViolation',
          message: 'carrier is required'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [15, 9],
            message: 'carrier is required',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: '0.carrier.registrationNumber',
          errorType: 'BusinessRuleViolation',
          message: 'carrier is required'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [15, 9],
            message: 'carrier is required',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      // DR-215: the API's ISO wording is replaced with the spreadsheet guidance
      apiErrors: [
        {
          key: '0.dateTimeReceived',
          errorType: 'UnexpectedError',
          message:
            '"dateTimeReceived" must be a valid UTC (2025-09-15T12:12:28Z) or BST (2025-09-15T13:12:28+01:00) ISO datetime'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [11, 9],
            message:
              'date time received must be in the London/Europe timezone and in the format: dd/mm/yyyy hh:mm:ss. For example, 01/01/2026 09:30:00',
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: 'concentrationOperator',
          errorType: 'UnexpectedError',
          message: '"0.concentrationOperator" must be one of [null, >, <]'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [3, 9],
            message: "concentration operator must be '>', '<' or '='",
            sheet: '7. Waste movement level'
          }
        ]
      }
    },
    {
      apiErrors: [
        {
          key: 'concentrationOperator',
          errorType: 'UnexpectedError',
          message: '"0.concentrationOperator" must be one of [null, >]'
        }
      ],
      expected: {
        '7. Waste movement level': [
          {
            coords: [3, 9],
            message: "concentration operator must be '>' or '='",
            sheet: '7. Waste movement level'
          }
        ]
      }
    }
  ])(
    'should add default error message when col not matched',
    ({ apiErrors, expected }) => {
      const movementData1 = [
        {
          yourUniqueReference: 'REF1',
          carrier: { organisationName: 'Carrier Ltd' }
        }
      ]
      const movementData2 = [{ yourUniqueReference: 'REF1' }]
      const rowNumbers = { REF1: { movementRow: 9 } }
      expect(
        transformBulkApiErrors(
          movementData1,
          rowNumbers,
          worksheetMetadata,
          apiErrors
        )
      ).toEqual(expected)
      expect(
        transformBulkApiErrors(
          movementData2,
          rowNumbers,
          worksheetMetadata,
          apiErrors
        )
      ).toEqual(expected)
    }
  )

  test('should partially match error key', () => {
    const movementData = [
      {
        yourUniqueReference: 'REF1',
        carrier: {
          organisationName: 'Carrier Ltd',
          wasteItems: [
            {
              pops: {
                components: [
                  {
                    code: 'ALD',
                    concentration: 50
                  }
                ]
              }
            }
          ]
        }
      }
    ]
    const rowNumbers = { REF1: { movementRow: 9, itemRows: [9] } }
    const apiError = [
      {
        key: '0.wasteItems.0.pops',
        errorType: 'UnexpectedError',
        message:
          '"wasteItems[wasteItems].pops.sourceOfComponents" is required when containsPops is true'
      }
    ]

    const result = transformBulkApiErrors(
      movementData,
      rowNumbers,
      worksheetMetadata,
      apiError
    )
    expect(result).toEqual({
      '8. Waste item level': [
        {
          coords: [12, 9],
          message: 'pops is required when containsPops is true',
          sheet: '8. Waste item level'
        }
      ]
    })
  })
})

describe('template versions', () => {
  test('recognises the v1.1 template id as the original sheet layout', () => {
    const workbook = {
      worksheets: [
        { name: 'Coversheet' },
        { name: '7. Waste movement level' },
        { name: '8. Waste item level' }
      ],
      getWorksheet: (name) => {
        if (name === 'Coversheet') {
          return {
            getRow: () => ({
              getCell: () => ({ value: 'Report receipt of waste v1.1' })
            })
          }
        }
        return { name }
      }
    }

    const metadata = getWorksheetMeta(workbook, (x) => x, 'org-id', console)

    expect(metadata.defaultErrorWorksheet).toBe('7. Waste movement level')
    expect(metadata.worksheets['7. Waste movement level'].firstRowOfData).toBe(
      9
    )
    expect(metadata.worksheets['8. Waste item level'].worksheetName).toBe(
      '8. Waste item level'
    )
  })
})

describe('excel proccessor', () => {
  const setupMockWorkbook = (buffer, movementData, itemData) =>
    vi
      .spyOn(excelImportModule, 'readExcelBuffer')
      .mockResolvedValue(mockWorkbook(buffer, movementData, itemData))

  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('should reject not excel files', async () => {
    const { hasErrors, workbook } = await parseExcelFile(
      Buffer.from('fish'),
      'org-id',
      logger
    )
    expect(hasErrors).toEqual(true)
    expect(workbook).toEqual(undefined)
  })

  test(
    'should parse buffer with timezone shifting',
    { timeout: 100000 },
    async () => {
      const oldTimezone = process.env.TZ
      process.env.TZ = 'Europe/London'
      const buffer = await fs.readFile(
        './test-resources/example-spreadsheet.xlsx'
      )
      const transformedMovements = []
      const { movements, errors } = await parseExcelFile(
        buffer,
        'org-id',
        logger,
        (m) => {
          transformedMovements.push(m)
          return m
        }
      )
      expect(errors).toEqual({
        '7. Waste movement level': [],
        '8. Waste item level': [
          {
            coords: [2, 10],
            message: 'No waste movements for unique reference'
          },
          {
            coords: [2, 11],
            message: 'No waste movements for unique reference'
          }
        ]
      })
      expect(movements).toEqual(transformedMovements)
      expect(movements).toEqual([
        {
          submittingOrganisation: {
            defraCustomerOrganisationId: 'org-id'
          },
          carrier: {
            organisationName: 'Example Carrier Ltd',
            registrationNumber: '',
            reasonForNoRegistrationNumber: 'ON_SITE'
          },
          dateTimeReceived: new Date('2026-05-14T11:15:05.000Z'),
          hazardousWasteConsignmentCode: 'EXAMPLE/10001',
          receipt: {
            address: {
              fullAddress: '1 Example Street',
              postcode: 'ZZ99 9ZZ'
            }
          },
          receiver: {
            authorisationNumber: 'abc123',
            siteName: 'Example Receiver Ltd'
          },
          yourUniqueReference: 'EXAMPLE/10001',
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
              ewcCodes: ['060110'],
              hazardous: {
                components: [
                  {
                    name: 'Hydrochloric Acid',
                    concentration: '37%',
                    concentrationOperator: '= <='
                  },
                  { name: 'Water', concentration: 'Balance' }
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
            }
          ]
        }
      ])
      process.env.TZ = oldTimezone
    }
  )

  test.each([
    {
      file: './test-resources/valid-spreadsheet.xlsx',
      wtidCoords: {
        '7. Waste movement level': [
          {
            coords: [2, 9],
            sheet: '7. Waste movement level',
            value: '26WR8B1H'
          }
        ]
      }
    },
    {
      file: './test-resources/v1.2-valid-example-spreadsheet.xlsx',
      wtidCoords: {
        '2. Waste movement details': [
          {
            coords: [2, 3],
            sheet: '2. Waste movement details',
            value: '26WR8B1H'
          }
        ]
      }
    }
  ])(
    'should write waste tracking ids',
    { timeout: 100000 },
    async ({ file, wtidCoords }) => {
      const buffer = await fs.readFile(file)
      const { workbook, movements, rowNumbers, worksheetMetadata } =
        await parseExcelFile(buffer, 'org-id', console)
      const bulkImportResult = { movements: [{ wasteTrackingId: '26WR8B1H' }] }

      const coords = wasteTrackingIdsToCoords(
        movements,
        rowNumbers,
        bulkImportResult.movements,
        worksheetMetadata
      )
      expect(coords).toEqual(wtidCoords)
      updateCellContent(workbook, coords, worksheetMetadata, console)
      await workbook.xlsx.writeFile(
        file.replace(/xlsx$/, 'with-waste-tracking-ids.xlsx')
      )
    }
  )

  test(
    'updateCellContent handles null and undefined values',
    { timeout: 50000 },
    async () => {
      const buffer = await fs.readFile(
        './test-resources/valid-spreadsheet.xlsx'
      )
      const { workbook, worksheetMetadata } = await parseExcelFile(
        buffer,
        'org-id',
        logger
      )
      const worksheetName = '7. Waste movement level'

      updateCellContent(
        workbook,
        {
          [worksheetName]: [
            { coords: [2, 9], value: null },
            { coords: [2, 10], value: undefined }
          ]
        },
        worksheetMetadata,
        console
      )

      const worksheet = workbook.getWorksheet(worksheetName)
      const cell1 = worksheet.getRow(9).getCell(2)
      const cell2 = worksheet.getRow(10).getCell(2)
      expect(cell1.value.richText[0].text).toBe('')
      expect(cell2.value.richText[0].text).toBe('')
    }
  )

  test('should write errors buffer', { timeout: 100000 }, async () => {
    const buffer = Buffer.from('test xl file')
    setupMockWorkbook(
      buffer,
      [['', 'waste tracking id', 'REF1', '']],
      // prettier-ignore
      [
        ['', 'REF1', '', ''],
        ['', 'REF2', '', '']
      ]
    )
    const mockUpdateErrors = vi
      .spyOn(excelImportModule, 'updateErrors')
      .mockImplementation((workbook, _errors) => workbook)
    const mockTransform = vi.fn().mockImplementation(() => {
      const e = Error('test error')
      e.colNumber = 33
      throw e
    })

    const { hasErrors } = await parseExcelFile(
      buffer,
      'org-id',
      logger,
      mockTransform
    )

    expect(hasErrors).toEqual(true)
    expect(mockTransform).toHaveBeenCalled()
    expect(mockUpdateErrors).toHaveBeenCalledWith(
      expect.anything(),
      {
        '7. Waste movement level': [{ coords: [33, 9], message: 'test error' }],
        '8. Waste item level': [
          {
            coords: [2, 10],
            message: 'No waste movements for unique reference'
          }
        ]
      },
      expect.anything(),
      expect.anything()
    )
  })

  test(
    'should validate that the "yourUniqueReference" field is provided',
    { timeout: 50000 },
    async () => {
      const buffer = Buffer.from('test xl file')
      setupMockWorkbook(
        buffer,
        [['', '', '', 'company name', '', '', '']],
        // prettier-ignore
        [
        ['', '', 'ewc code 1', ''],
        ['', null, 'ewc code 2', '']
      ]
      )
      const mockUpdateErrors = vi
        .spyOn(excelImportModule, 'updateErrors')
        .mockImplementation((workbook, _errors) => workbook)
      const { hasErrors } = await parseExcelFile(
        buffer,
        'org-id',
        logger,
        validateWasteTrackingIdMissing(3)
      )
      expect(hasErrors).toEqual(true)
      expect(mockUpdateErrors).toHaveBeenCalledWith(
        expect.anything(),
        {
          '7. Waste movement level': [
            { coords: [3, 9], message: 'Please provide a value' }
          ],
          '8. Waste item level': [
            { coords: [2, 9], message: 'Please provide a value' },
            { coords: [2, 10], message: 'Please provide a value' }
          ]
        },
        expect.anything(),
        expect.anything()
      )
    }
  )

  test("should validate that yourUniqueReference's are provided for waste movements", async () => {
    const buffer = Buffer.from('test xl file')
    setupMockWorkbook(
      buffer,
      // prettier-ignore
      [
        // prettier-ignore
        [
          '',
          '',
          '',
          'Example Receiver Ltd',
          '1 Example Street',
          'ZZ99 9ZZ',
          'XX9999XX',
          '',
          'info@example.com',
          '07700 900123',
          '13/01/2026',
          'EXAMPLE/10001',
          '',
          '',
          'CBDU000001',
          '',
          'Example Carrier Ltd',
          '',
          '',
          '',
          '',
          'Road',
          'TE00 SYN'
        ],
        // prettier-ignore
        [
          '',
          '',
          '',
          'Example Receiver Ltd',
          '1 Example Street',
          'ZZ99 9ZZ',
          'XX9999XX',
          '',
          'info@example.com',
          '07700 900123',
          '13/01/2026',
          'EXAMPLE/10001',
          '',
          '',
          'CBDU000001',
          '',
          'Example Carrier Ltd',
          '',
          '',
          '',
          '',
          'Road',
          'TE00 SYN'
        ]
      ],
      // prettier-ignore
      [
        ['', '', '200135', 'WEEE WASTE', 'Solid', '1', 'IBC', 'Kilograms', '1000', 'Yes', 'No', '', 'PROVIDED_WITH_WASTE', 'Yes', 'HP14', '', 'PROVIDED_WITH_WASTE', 'R13;R14'],
        ['', '', '191201', 'Paper', 'Solid', '1', 'IBC', 'Kilograms', '1000', 'Yes', 'No', '', 'PROVIDED_WITH_WASTE', 'No', 'N/H', '', 'PROVIDED_WITH_WASTE', 'D15']
      ]
    )
    const mockUpdateErrors = vi
      .spyOn(excelImportModule, 'updateErrors')
      .mockImplementation((workbook, _errors) => workbook)
    const { hasErrors } = await parseExcelFile(
      buffer,
      'org-id',
      logger,
      validateWasteTrackingIdMissing(3)
    )
    expect(hasErrors).toEqual(true)
    expect(mockUpdateErrors).toHaveBeenCalledWith(
      expect.anything(),
      {
        '7. Waste movement level': [
          {
            coords: [3, 9],
            message: 'Please provide a value'
          },
          {
            coords: [3, 10],
            message: 'Please provide a value'
          }
        ],
        '8. Waste item level': [
          {
            coords: [2, 9],
            message: 'Please provide a value'
          },
          {
            coords: [18, 9],
            errorValue: 'R13;R14',
            message: 'Cannot parse disposal / recovery codes (R13)'
          },
          {
            coords: [2, 10],
            message: 'Please provide a value'
          }
        ]
      },
      expect.anything(),
      expect.anything()
    )
  })

  test("should validate that yourUniqueReference's are unique for waste movements", async () => {
    const buffer = Buffer.from('test xl file')
    setupMockWorkbook(
      buffer,
      // prettier-ignore
      [
        // prettier-ignore
        [
          '',
          '',
          'test1',
          'Example Receiver Ltd',
          '1 Example Street',
          'ZZ99 9ZZ',
          'XX9999XX',
          '',
          'info@example.com',
          '07700 900123',
          '13/01/2026',
          'EXAMPLE/10001',
          '',
          '',
          'CBDU000001',
          '',
          'Example Carrier Ltd',
          '',
          '',
          '',
          '',
          'Road',
          'TE00 SYN'
        ],
        // prettier-ignore
        [
          '',
          '',
          'test1',
          'Example Receiver Ltd',
          '1 Example Street',
          'ZZ99 9ZZ',
          'XX9999XX',
          '',
          'info@example.com',
          '07700 900123',
          '13/01/2026',
          'EXAMPLE/10001',
          '',
          '',
          'CBDU000001',
          '',
          'Example Carrier Ltd',
          '',
          '',
          '',
          '',
          'Road',
          'TE00 SYN'
        ]
      ],
      // prettier-ignore
      [
        ['', 'test1', '200135', 'WEEE WASTE', 'Solid', '1', 'IBC', 'Kilograms', '1000', 'Yes', 'No', '', 'PROVIDED_WITH_WASTE', 'Yes', 'HP14', '', 'PROVIDED_WITH_WASTE', 'R13'],
        ['', 'test1', '191201', 'Paper', 'Solid', '1', 'IBC', 'Kilograms', '1000', 'Yes', 'No', '', 'PROVIDED_WITH_WASTE', 'No', 'N/H', '', 'PROVIDED_WITH_WASTE', 'D15qqq']
      ]
    )
    const mockUpdateErrors = vi
      .spyOn(excelImportModule, 'updateErrors')
      .mockImplementation((workbook, _errors) => workbook)
    const { hasErrors } = await parseExcelFile(
      buffer,
      'org-id',
      logger,
      validateWasteTrackingIdMissing(3)
    )
    expect(hasErrors).toEqual(true)
    expect(mockUpdateErrors).toHaveBeenCalledWith(
      expect.anything(),
      {
        '7. Waste movement level': [
          {
            coords: [3, 10],
            message: 'Duplicate reference'
          },
          {
            coords: [3, 10],
            message: 'No waste items for unique reference'
          }
        ],
        '8. Waste item level': [
          {
            coords: [18, 10],
            errorValue: 'D15qqq',
            message: 'Cannot parse disposal / recovery codes (D15qqq)'
          }
        ]
      },
      expect.anything(),
      expect.anything()
    )
  })

  test(
    'should have errors when worksheets are missing',
    { timeout: 100000 },
    async () => {
      const buffer = Buffer.from('test xl file')
      const movementData = [['', 'waste tracking id', 'REF1', '']]
      const itemData =
        // prettier-ignore
        [
        ['', 'REF1', '', ''],
        ['', 'REF2', '', '']
      ]
      vi.spyOn(excelImportModule, 'readExcelBuffer').mockResolvedValue({
        xlsx: { writeBuffer: async () => buffer, writeFile: async () => null },
        worksheets: [
          { name: 'bumf' },
          { name: 'renamed - Waste movement level' },
          { name: 'renamed - Waste item level' }
        ],
        getWorksheet: (wsName) => {
          const w = {
            bumf: mockWorksheet([['', 'Report receipt of waste']], 1),
            'renamed - Waste movement level': mockWorksheet(movementData),
            'renamed - Waste item level': mockWorksheet(itemData)
          }
          return w[wsName]
        }
      })

      const mockUpdateErrors = vi
        .spyOn(excelImportModule, 'updateErrors')
        .mockImplementation((workbook, _errors) => workbook)
      const mockTransform = vi.fn().mockImplementation(() => {
        const e = Error('test error')
        e.colNumber = 33
        throw e
      })

      const { hasErrors } = await parseExcelFile(
        buffer,
        'org-id',
        logger,
        mockTransform
      )
      expect(hasErrors).toEqual(true)
      expect(mockTransform).not.toHaveBeenCalled()
      expect(mockUpdateErrors).not.toHaveBeenCalled()
    }
  )

  test(
    'should have errors when there is no data',
    { timeout: 100000 },
    async () => {
      const buffer = Buffer.from('test xl file')
      setupMockWorkbook(buffer, [], [])

      const mockUpdateErrors = vi
        .spyOn(excelImportModule, 'updateErrors')
        .mockImplementation((workbook, _errors) => workbook)

      const { hasErrors } = await parseExcelFile(buffer, 'org-id', logger)
      expect(hasErrors).toEqual(true)
      expect(mockUpdateErrors).toHaveBeenCalledWith(
        expect.anything(),
        {
          '7. Waste movement level': [
            {
              coords: [3, 9],
              message: 'No movements recognised',
              sheet: '7. Waste movement level'
            }
          ],
          '8. Waste item level': []
        },
        expect.anything(),
        expect.anything()
      )
    }
  )
})
