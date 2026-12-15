
/**
 * MySQL 列元数据解析 + 单元格取值校验
 *
 * 供两处共用：
 *   1. db:columns  —— 返回给渲染端做「只读判定」与展示
 *   2. db:updateCell —— 入库前做类型 / 长度 / 约束校验，校验不通过直接拒绝写库
 *
 * 纯函数、无 IO，便于单独测试。
 */

// ---------- 类型解析 ----------

// 拆分括号内的参数，保留 enum/set 成员内部的逗号与转义引号
function splitArgs(raw) {
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === '\\') {
        cur += raw[i + 1] ?? ''
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ',') {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim() !== '') out.push(cur.trim())
  return out
}

// 去掉 enum/set 成员外层的引号并还原转义
function unquote(s) {
  const t = String(s).trim()
  if (t.length >= 2 && ((t[0] === "'" && t.endsWith("'")) || (t[0] === '"' && t.endsWith('"')))) {
    return t
      .slice(1, -1)
      .replace(/''/g, "'")
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  return t
}

/**
 * 解析 COLUMN_TYPE，例如
 *   'varchar(32)'        → { baseType:'varchar', length:32 }
 *   'decimal(10,2)'      → { baseType:'decimal', precision:10, scale:2 }
 *   'enum('a','b')'      → { baseType:'enum', enumValues:['a','b'] }
 *   'int unsigned'       → { baseType:'int', unsigned:true }
 */
export function parseColumnType(columnType) {
  const raw = String(columnType || '').trim()
  const m = /^([a-z]+)\s*(?:\(([\s\S]*)\))?/i.exec(raw)
  const baseType = m ? m[1].toLowerCase() : raw.toLowerCase()
  const args = m && m[2] !== undefined ? splitArgs(m[2]) : []
  const unsigned = /\bunsigned\b/i.test(raw)
  const zerofill = /\bzerofill\b/i.test(raw)

  const info = {
    raw,
    baseType,
    length: null,
    precision: null,
    scale: null,
    unsigned,
    zerofill,
    enumValues: [],
    setValues: []
  }

  if (baseType === 'enum' || baseType === 'set') {
    const members = args.map(unquote)
    if (baseType === 'enum') info.enumValues = members
    else info.setValues = members
  } else if (baseType === 'decimal' || baseType === 'numeric') {
    info.precision = args.length ? parseInt(args[0], 10) : null
    info.scale = args.length > 1 ? parseInt(args[1], 10) : 0
  } else if (args.length === 1 && /^\d+$/.test(args[0])) {
    info.length = parseInt(args[0], 10)
  }
  return info
}

// ---------- 类型分组 ----------

const TEXT_TYPES = ['tinytext', 'text', 'mediumtext', 'longtext']
const BLOB_TYPES = ['tinyblob', 'blob', 'mediumblob', 'longblob']
const STRING_TYPES = ['char', 'varchar', ...TEXT_TYPES]
const BINARY_TYPES = ['binary', 'varbinary', ...BLOB_TYPES]

// 各整型取值范围（BigInt 统一处理，避免 bigint 精度丢失）
const INT_RANGE = {
  tinyint: { signed: [-128n, 127n], unsigned: [0n, 255n] },
  smallint: { signed: [-32768n, 32767n], unsigned: [0n, 65535n] },
  mediumint: { signed: [-8388608n, 8388607n], unsigned: [0n, 16777215n] },
  int: { signed: [-2147483648n, 2147483647n], unsigned: [0n, 4294967295n] },
  integer: { signed: [-2147483648n, 2147483647n], unsigned: [0n, 4294967295n] },
  bigint: {
    signed: [-9223372036854775808n, 9223372036854775807n],
    unsigned: [0n, 18446744073709551615n]
  }
}

// ---------- 只读判定 ----------

/**
 * 判断列在逻辑上是否禁止修改：
 *   - AUTO_INCREMENT：自增列由数据库维护
 *   - GENERATED：虚拟/存储生成列由表达式计算
 *   - 视图列：MySQL 视图默认不可写
 */
function readOnlyReason(col) {
  if (col.isAutoIncrement) return '自增列由数据库自动维护，不可修改'
  if (col.isGenerated) return '生成列由表达式自动计算，不可修改'
  if (col.isView) return '视图字段不可修改'
  return null
}

/**
 * 把原始列信息规整为统一描述符
 * @param {object} raw { name, columnType, isNullable, extra, defaultValue, columnKey, comment, isView }
 */
export function describeColumn(raw) {
  const t = parseColumnType(raw.columnType)
  const extra = String(raw.extra || '')
  const col = {
    name: raw.name,
    type: t.raw,
    baseType: t.baseType,
    length: t.length,
    precision: t.precision,
    scale: t.scale,
    unsigned: t.unsigned,
    enumValues: t.enumValues,
    setValues: t.setValues,
    nullable: String(raw.isNullable ?? 'YES').toUpperCase() === 'YES',
    default: raw.defaultValue === undefined ? null : raw.defaultValue,
    extra,
    comment: raw.comment || '',
    key: raw.columnKey || '',
    isPrimary: raw.columnKey === 'PRI',
    isAutoIncrement: /auto_increment/i.test(extra),
    isGenerated: /generated/i.test(extra),
    isView: !!raw.isView,
    isForeign: !!raw.isForeign
  }
  col.readOnlyReason = readOnlyReason(col)
  col.readOnly = !!col.readOnlyReason
  return col
}

// ---------- 取值校验 ----------

const pad = (n, len = 2) => String(n).padStart(len, '0')

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

function daysInMonth(y, m) {
  const days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return m === 2 && isLeap(y) ? 29 : days[m - 1]
}

/** 解析 YYYY-MM-DD，返回规范化字符串；非法返回 null */
function parseDate(text) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (!m) return null
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (mo < 1 || mo > 12) return null
  if (d < 1 || d > daysInMonth(y, mo)) return null
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`
}

/** 解析日期时间，允许只填日期（自动补 00:00:00）与 T 分隔 */
function parseDateTime(text) {
  const m =
    /^(\d{4}-\d{1,2}-\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,6}))?)?$/.exec(text)
  if (!m) return null
  const date = parseDate(m[1])
  if (!date) return null
  const h = m[2] !== undefined ? +m[2] : 0
  const mi = m[3] !== undefined ? +m[3] : 0
  const s = m[4] !== undefined ? +m[4] : 0
  if (h > 23 || mi > 59 || s > 59) return null
  const frac = m[5] ? '.' + m[5] : ''
  return `${date} ${pad(h)}:${pad(mi)}:${pad(s)}${frac}`
}

/** 解析 HH:MM:SS（允许负号与 3 位小时） */
function parseTime(text) {
  const m = /^([+-]?)(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!m) return null
  const mi = +m[3]
  const s = m[4] !== undefined ? +m[4] : 0
  if (mi > 59 || s > 59) return null
  const h = +m[2]
  if (h > 838) return null
  const sign = m[1] === '-' ? '-' : ''
  return `${sign}${pad(h)}:${pad(mi)}:${pad(s)}`
}

/**
 * 校验单元格取值
 * @param {object} col describeColumn() 的结果
 * @param {string} raw 用户输入（原始字符串）
 * @param {boolean} isNull 是否置为 NULL
 * @returns {{ ok: true, value: any } | { ok: false, message: string }}
 */
export function validateCellValue(col, raw, isNull) {
  const name = col.name
  const typeLabel = col.type
  const fail = (message) => ({ ok: false, message })

  // ---- NULL ----
  if (isNull) {
    if (!col.nullable) return fail(`列「${name}」为 NOT NULL，不能置为 NULL`)
    return { ok: true, value: null }
  }

  // 原始输入保留（字符串列的前后空格有意义），校验时用去空格后的文本
  const rawText = String(raw ?? '')
  const text = rawText.trim()
  const base = col.baseType
  const isText = STRING_TYPES.includes(base) || BINARY_TYPES.includes(base)

  // ---- 空值 ----
  if (text === '') {
    if (!col.nullable) return fail(`列「${name}」为 NOT NULL，不能保存空值`)
    if (isText) return { ok: true, value: rawText }
    return fail(`列「${name}」为 ${typeLabel} 类型，不能为空`)
  }

  switch (base) {
    case 'tinyint':
    case 'smallint':
    case 'mediumint':
    case 'int':
    case 'integer':
    case 'bigint': {
      if (!/^[+-]?\d+$/.test(text)) {
        return fail(`列「${name}」为 ${typeLabel} 类型，需要整数（当前输入 “${text}”）`)
      }
      const v = BigInt(text)
      const range = INT_RANGE[base]
      const [min, max] = col.unsigned ? range.unsigned : range.signed
      if (col.unsigned && v < 0n) return fail(`列「${name}」为无符号整数，不能为负数`)
      if (v < min || v > max) {
        return fail(`列「${name}」超出 ${typeLabel} 取值范围（${min} ~ ${max}）`)
      }
      break
    }

    case 'bit': {
      if (!/^[01]+$/.test(text)) return fail(`列「${name}」为 BIT 类型，只能填 0 或 1`)
      if (col.length && col.length > 1 && text.length > col.length) {
        return fail(`列「${name}」为 BIT(${col.length})，最多 ${col.length} 位`)
      }
      break
    }

    case 'bool':
    case 'boolean': {
      if (!/^(0|1|true|false)$/i.test(text)) {
        return fail(`列「${name}」为 BOOLEAN 类型，只能是 0 / 1 / true / false`)
      }
      return { ok: true, value: /^(1|true)$/i.test(text) ? 1 : 0 }
    }

    case 'decimal':
    case 'numeric': {
      const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
      if (!m || (!m[2] && !m[3])) {
        return fail(`列「${name}」为 ${typeLabel} 类型，需要数字（当前输入 “${text}”）`)
      }
      const intDigits = (m[2] || '').replace(/^0+(?=\d)/, '').length
      const fracDigits = (m[3] || '').length
      if (col.scale != null && fracDigits > col.scale) {
        return fail(`列「${name}」小数位数不能超过 ${col.scale} 位（当前 ${fracDigits} 位）`)
      }
      if (col.precision != null && intDigits + fracDigits > col.precision) {
        return fail(`列「${name}」数字总位数不能超过 ${col.precision} 位`)
      }
      break
    }

    case 'float':
    case 'double':
    case 'real': {
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
        return fail(`列「${name}」为 ${typeLabel} 类型，需要数字（当前输入 “${text}”）`)
      }
      break
    }

    case 'year': {
      if (!/^\d{4}$/.test(text)) return fail(`列「${name}」为 YEAR 类型，需要 4 位年份`)
      const y = +text
      if (y !== 0 && (y < 1901 || y > 2155)) {
        return fail(`列「${name}」年份需在 1901–2155 之间（当前 ${y}）`)
      }
      break
    }

    case 'date': {
      const d = parseDate(text)
      if (!d) {
        return fail(`列「${name}」日期无效，应为 YYYY-MM-DD（当前输入 “${text}”）`)
      }
      return { ok: true, value: d }
    }

    case 'datetime':
    case 'timestamp': {
      const dt = parseDateTime(text)
      if (!dt) {
        return fail(`列「${name}」日期时间无效，应为 YYYY-MM-DD HH:MM:SS（当前输入 “${text}”）`)
      }
      // 列未声明小数秒精度时去掉小数部分，避免 MySQL 截断告警
      const fsp = col.length ?? 0
      return { ok: true, value: fsp === 0 ? dt.slice(0, 19) : dt }
    }

    case 'time': {
      const t = parseTime(text)
      if (!t) {
        return fail(`列「${name}」时间无效，应为 HH:MM:SS（当前输入 “${text}”）`)
      }
      return { ok: true, value: t }
    }

    case 'enum': {
      if (!col.enumValues.includes(text)) {
        return fail(`列「${name}」只允许以下取值：${col.enumValues.join('、')}`)
      }
      break
    }

    case 'set': {
      const parts = text.split(',').map((s) => s.trim()).filter(Boolean)
      const bad = parts.filter((p) => !col.setValues.includes(p))
      if (bad.length) {
        return fail(`列「${name}」包含非法取值 “${bad.join('、')}”，只允许：${col.setValues.join('、')}`)
      }
      break
    }

    case 'json': {
      try {
        JSON.parse(text)
      } catch {
        return fail(`列「${name}」不是合法的 JSON`)
      }
      break
    }

    default: {
      // 字符串 / 二进制类型：长度约束（按实际入库内容计算，保留用户输入的空格）
      if (STRING_TYPES.includes(base)) {
        const len = [...rawText].length
        if (col.length != null && len > col.length) {
          return fail(`列「${name}」长度超出上限（最多 ${col.length} 个字符，当前 ${len} 个）`)
        }
        return { ok: true, value: rawText }
      }
      if (BINARY_TYPES.includes(base)) {
        const len = Buffer.byteLength(rawText, 'utf8')
        if (col.length != null && len > col.length) {
          return fail(`列「${name}」长度超出上限（最多 ${col.length} 字节，当前 ${len} 字节）`)
        }
        return { ok: true, value: rawText }
      }
      break
    }
  }

  return { ok: true, value: text }
}

export { STRING_TYPES, BINARY_TYPES }
