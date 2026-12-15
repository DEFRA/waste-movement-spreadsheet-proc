import {
  readExcelBuffer,
  cellError,
  collectCellErrors,
  worksheetToArray,
  updateErrors as xlUpdateErrors,
  updateCellContent as xlUpdateCellContent,
  workbookToByteArray as xlWorkbookToByteArray
} from '#/services/spreadsheetImport/excel.js'
import {
  updateIn,
  getIn,
  deleteLeaf,
  distinct
} from '#/services/spreadsheetImport/utils.js'
import { getWorksheetMeta } from '#/services/spreadsheetImport/worksheetMetadata.js'
import { validate } from '#/services/spreadsheetImport/validator.js'

const updateRowNumber = (rowNumbers, r, rowNames, joinKey) => (x) => {
  rowNumbers[r][rowNames[1]].push(x['--rowNumber'])
  delete x['--rowNumber']
  deleteLeaf(x, joinKey)
  return x
}

const processJoinData = (
  data,
  intoKey,
  groupedItems,
  i,
  joinDefinition,
  { transform, errors, rowNumbers }
) => {
  const { joinKey, target, rowNames, process } = joinDefinition
  const r = getIn(data[intoKey][i], joinKey)
  rowNumbers[r] = {
    [rowNames[0]]: data[intoKey][i]['--rowNumber'],
    [rowNames[1]]: []
  }
  if (r && groupedItems[r] && groupedItems[r].length > 0) {
    if (typeof process === 'function') {
      data[intoKey][i] = process(data[intoKey][i])
    }
    updateIn(
      data[intoKey][i],
      target,
      groupedItems[r].map((item) =>
        updateRowNumber(rowNumbers, r, rowNames, joinKey)(item)
      )
    )
  }
  // WARNING: mutabliy updates movements array from supplied transform
  collectCellErrors(
    errors[intoKey],
    () => (data[intoKey][i] = transform(data[intoKey][i])),
    null,
    [null, data[intoKey][i]['--rowNumber']],
    {}
  ) // nosonar
  delete data[intoKey][i]['--rowNumber']
  if (r) {
    delete groupedItems[r]
  }
}

const applyJoin = (context, data, joinDefinition) => {
  const { transform, errorWorksheet, errors, rowNumbers } = context
  const { joinKey, keys, refCols } = joinDefinition
  const [intoKey, fromKey] = keys
  keys.reduce((e, k) => {
    if (e[k] == null) {
      e[k] = []
    }
    return e
  }, errors)
  const groupedItems = Object.groupBy(data[fromKey], (x) => getIn(x, joinKey))
  const [trunkRefCol, branchRefCol] = refCols
  for (let i = 0; i < data[intoKey].length; i++) {
    processJoinData(data, intoKey, groupedItems, i, joinDefinition, {
      transform,
      errors,
      rowNumbers
    })
  }
  if (data[intoKey].length === 0) {
    errors[intoKey].push(
      cellError(
        trunkRefCol,
        errorWorksheet.firstRowOfData,
        'No movements recognised',
        errorWorksheet.worksheetName
      )
    )
  }
  if (Object.keys(groupedItems).length > 0) {
    for (const item of Object.values(groupedItems).flatMap((x) => x)) {
      if (getIn(item, joinKey)) {
        errors.items.push(
          cellError(
            branchRefCol,
            item['--rowNumber'],
            'No waste movements for unique reference'
          )
        )
      }
    }
  }
  return { ...data, errors, rowNumbers }
}

export const joinWasteItems = (flatData, worksheetMetadata) => {
  const context = {
    transform: worksheetMetadata.transform,
    errorWorksheet:
      worksheetMetadata.worksheets[worksheetMetadata.defaultErrorWorksheet],
    errors: {},
    rowNumbers: {}
  }
  const extractedData = Object.entries(flatData).reduce(
    (x, [k, { elements }]) => {
      x[k] = elements
      return x
    },
    {}
  )

  if (
    Array.isArray(worksheetMetadata.joins) &&
    worksheetMetadata.joins.length > 0
  ) {
    return worksheetMetadata.joins.reduce(
      (data, joinDefinition) => applyJoin(context, data, joinDefinition),
      extractedData
    )
  }
  return Object.entries(flatData).reduce((data, [k, { elements }]) => {
    data[k] = elements
    return { ...data, errors: context.errors, rowNumbers: context.rowNumbers }
  }, {})
}

export const parseExcelFile = (() => {
  return async (buffer, defraCustomerOrganisationId, logger, validateFn) => {
    // sanitise the spreadsheet before doing any loading with exceljs
    const validatedBuffer = await validate(buffer, logger)

    const workbook = await readExcelBuffer(validatedBuffer, logger)
    if (workbook == null) {
      return { hasErrors: true }
    }
    const worksheetMetadata = getWorksheetMeta(
      workbook,
      validateFn,
      defraCustomerOrganisationId,
      logger
    )
    if (worksheetMetadata == null) {
      return { hasErrors: true }
    }
    const flatData = Object.values(worksheetMetadata.worksheets).reduce(
      (result, metadata) => {
        result[metadata.target] = worksheetToArray({
          worksheet: workbook.getWorksheet(metadata.worksheetName),
          minRow: metadata.firstRowOfData - 1,
          ...metadata
        })
        return result
      },
      {}
    )
    const joined = joinWasteItems(flatData, worksheetMetadata)
    // logger.trace(`joined excel data: ${JSON.stringify(joined, null, 4)}`)
    // TODO get keys from metadata
    if (
      flatData.movements.errors.length > 0 ||
      flatData.items.errors.length > 0 ||
      joined.errors.items.length > 0 ||
      joined.errors.movements.length > 0
    ) {
      const errors = Object.values(worksheetMetadata.worksheets).reduce(
        (errs, metadata) => {
          errs[metadata.worksheetName] = distinct(
            flatData[metadata.target].errors.concat(
              joined.errors[metadata.target]
            )
          )
          return errs
        },
        {}
      )
      xlUpdateErrors(workbook, errors, worksheetMetadata, logger)
      return {
        hasErrors: true,
        errors,
        workbook,
        movements: joined.movements,
        rowNumbers: joined.rowNumbers,
        worksheetMetadata
      }
    } else {
      return { hasErrors: false, workbook, worksheetMetadata, ...joined }
    }
  }
})()

// Bulk API messages that are replaced with wording that matches the spreadsheet guidance
const messageRewrites = [
  [
    / must be a valid UTC \([^)]*\) or BST \([^)]*\) ISO datetime$/,
    ' must be in the London/Europe timezone and in the format: dd/mm/yyyy hh:mm:ss. For example, 01/01/2026 09:30:00'
  ],
  [/ must be one of \[null, >, <\]$/, " must be '>', '<' or '='"],
  [/ must be one of \[null, >\]$/, " must be '>' or '='"]
]

const rewriteMessage = (message) =>
  messageRewrites.reduce(
    (m, [pattern, replacement]) => m?.replace(pattern, replacement),
    message
  )

const cleanErrorMessage = (error) => rewriteMessage(nameFieldInMessage(error))

const nameFieldInMessage = ({ message, key }) => {
  if (key?.match(/^\d+$/)) {
    const name = message?.split(' ')
    if (Array.isArray(name)) {
      name[0] = name[0]
        ?.replaceAll('"', '')
        ?.replaceAll(/([A-Z])/g, ' $1')
        ?.toLowerCase()
      return name.join(' ')
    }
  } else {
    const name = key
      ?.split('.')
      ?.reduce((n, x) => (x.match(/^\d+$/) ? n : x), '')
      ?.replaceAll(/([A-Z])/g, ' $1')
      ?.trim()
      ?.toLowerCase()
    return message.replace(/^"[^"]*"/, name)
  }
  return message
}

const extractKeyPathFromMsg = (msg, mappings) => {
  const p = msg?.match(/^"([^"]*)"/)
  if (p?.[1]) {
    return keyPathToColNum(p[1].split('.'), mappings)
  } else {
    return null
  }
}

const keyPathToColNum = (path, mappings) => {
  const numIdx = path.findIndex((x) => x.match(/^\d+$/))
  const p = numIdx >= 0 ? path.slice(0, numIdx + 1) : path
  return mappings.findIndex((x) => {
    if (x[0]) {
      const cnt = Math.min(x[0].length, p.length)
      for (let c = 0; c < cnt; c++) {
        if (p[c] !== x[0][c]) {
          return false
        }
      }
      return true
    } else {
      return false
    }
  })
}

const wasteMovementErr = (
  movementData,
  rowNumbers,
  errKeyPath,
  error,
  { worksheetName, joinKey },
  movementMapping
) => {
  const idx = errKeyPath[0]
  const ref = getIn(movementData[idx], joinKey)
  const msg = cleanErrorMessage(error)
  const colNum =
    errKeyPath.slice(1).length === 0
      ? extractKeyPathFromMsg(error.message, movementMapping)
      : keyPathToColNum(errKeyPath.slice(1), movementMapping)
  if (colNum < 0) {
    return {}
  }
  const errorValue = colNum
    ? movementMapping[colNum][0].reduce(
        (x, y) => (x ? x[y] : null),
        movementData[idx]
      )
    : null
  return cellError(
    colNum,
    rowNumbers[ref].movementRow,
    msg,
    worksheetName,
    errorValue
  )
}

const wasteItemErr = (
  movementData,
  rowNumbers,
  errKeyPath,
  error,
  { worksheetName, joinKey },
  itemMapping
) => {
  const movementIdx = errKeyPath[0]
  const itemIdx = errKeyPath[2]
  const ref = getIn(movementData[movementIdx], joinKey)
  const msg = cleanErrorMessage(error)
  // prettier-ignore
  const colNum = keyPathToColNum(errKeyPath.slice(3), itemMapping) // nosonar
  if (colNum < 0) {
    return {}
  }
  const wis = movementData[movementIdx]?.wasteItems
  const errorValue = colNum
    ? itemMapping[colNum][0].reduce((x, y) => (x ? x[y] : null), wis?.[itemIdx])
    : null
  return cellError(
    colNum,
    rowNumbers[ref].itemRows[itemIdx],
    msg,
    worksheetName,
    errorValue
  )
}

const errorToCoords = (() => {
  return (
    movementData,
    rowNumbers,
    { defaultErrorWorksheet, worksheets, errorTargets },
    error
  ) => {
    const errKeyPath = error.key.split('.')
    if (errKeyPath?.[0]?.match(/^\d+$/)) {
      const joinErrorTarget = errorTargets.reduce((err, errTarget) => {
        if (err?.coords) {
          return err
        }
        if (Array.isArray(errTarget.target)) {
          if (
            errKeyPath[1] === errTarget.target[0] &&
            errKeyPath?.[2]?.match(/^\d+$/)
          ) {
            return wasteItemErr(
              movementData,
              rowNumbers,
              errKeyPath,
              error,
              errTarget,
              worksheets[errTarget.worksheetName].mapping
            )
          }
          if (errTarget.target.length === 0) {
            return wasteMovementErr(
              movementData,
              rowNumbers,
              errKeyPath,
              error,
              errTarget,
              worksheets[errTarget.worksheetName].mapping
            )
          }
        }
        return err
      }, {})
      if (joinErrorTarget?.message) {
        return joinErrorTarget
      }
    }
    return cellError(
      worksheets[defaultErrorWorksheet].defaultErrorCol,
      worksheets[defaultErrorWorksheet].firstRowOfData,
      cleanErrorMessage(error),
      defaultErrorWorksheet
    )
  }
})()

export const transformBulkApiErrors = (
  movementData,
  rowNumbers,
  worksheetMetadata,
  errors
) =>
  Object.groupBy(
    distinct(
      errors.map((e) =>
        errorToCoords(movementData, rowNumbers, worksheetMetadata, e)
      )
    ),
    ({ sheet }) => sheet
  )

export const wasteTrackingIdsToCoords = (
  movementData,
  rowNumbers,
  apiResultData,
  { copyFromResult }
) =>
  copyFromResult.reduce((result, { source, target }) => {
    if (result[[target.worksheetName]] == null) {
      result[target.worksheetName] = []
    }
    result[target.worksheetName].push(
      ...apiResultData.flatMap((obj, idx) => {
        const wasteTrackingId = getIn(obj, source)
        if (movementData[idx] == null) {
          return []
        }
        const { movementRow } =
          rowNumbers[movementData[idx]['yourUniqueReference']] // TODO take join key as arg
        return [
          {
            coords: [target.col, movementRow],
            value: wasteTrackingId,
            sheet: target.worksheetName
          }
        ]
      })
    )
    return result
  }, {})

// alias these function so I don't have to refactor everthing at once
export const updateErrors = (worksheet, coords, worksheetMetadata, logger) => {
  return xlUpdateErrors(worksheet, coords, worksheetMetadata, logger)
}
export const updateCellContent = (
  workbook,
  cellsAndValues,
  worksheetMetadata,
  logger
) => {
  return xlUpdateCellContent(
    workbook,
    cellsAndValues,
    worksheetMetadata,
    logger
  )
}
export const workbookToByteArray = (workbook, logger) => {
  return xlWorkbookToByteArray(workbook, logger)
}
