// src/handlers/analytics/excel-exporter.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  AthenaClient,
  StartQueryExecutionCommand,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  QueryExecutionState,
} from '@aws-sdk/client-athena';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  REPORT_TYPES,
  ReportType,
  ReportStatus,
  success,
  error,
} from '../../shared/utils/types';
const { getCorsHeaders } = require('../../shared/utils/types');


// Clients
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const athenaClient = new AthenaClient({});
const s3Client = new S3Client({});


// Env vars
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const DATA_LAKE_BUCKET = process.env.DATA_LAKE_BUCKET!;
const ATHENA_WORKGROUP = process.env.ATHENA_WORKGROUP!;
const ENVIRONMENT = process.env.ENVIRONMENT!;
const GLUE_DB = `vem_${ENVIRONMENT}_analytics`;


// Validation schema

const ExcelExportSchema = z.object({
  reportType: z.enum(REPORT_TYPES as unknown as [ReportType, ...ReportType[]]),
  eventId: z.string().min(1),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  /** Optional subset of columns to include in the export. All columns included when omitted. */
  columns: z.array(z.string()).optional(),
  filters: z
    .object({
      boothIds: z.array(z.string()).optional(),
      sessionIds: z.array(z.string()).optional(),
      userIds: z.array(z.string()).optional(),
    })
    .optional(),
  /** Sheet name inside the workbook (defaults to the reportType value). */
  sheetName: z.string().max(31).optional(),
});


// Helpers

function getUserId(event: APIGatewayProxyEvent): string | undefined {
  const claims = event.requestContext.authorizer?.claims as
    | Record<string, string>
    | undefined;
  return claims?.['sub'] ?? claims?.['cognito:username'];
}

function buildResponse(
  statusCode: number,
  headers: Record<string, string>,
  body: unknown
) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


// Handler

exports.handler = async (event: APIGatewayProxyEvent) => {
  const origin = event.headers?.origin || event.headers?.Origin;
  const corsHeaders = getCorsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return buildResponse(200, corsHeaders, { message: 'CORS preflight successful.' });
  }

  try {
    const resourcePath =
      event.resource || event.path || event.requestContext?.resourcePath;
    const method = event.httpMethod;

    process.stdout.write(`Debug - Path: ${resourcePath ?? ''} Method: ${method}\n`);

    const userId = getUserId(event);
    if (!userId) {
      return buildResponse(401, corsHeaders, { error: 'Unauthorized' });
    }

    switch (true) {
      // POST /api/v1/analytics/exports/excel  — kick off a new export
      case method === 'POST' && resourcePath === '/api/v1/analytics/exports/excel':
        return await initiateExcelExport(userId, event.body ?? undefined);

      // GET /api/v1/analytics/exports/excel/{exportId}  — poll status
      case method === 'GET' &&
        (resourcePath === '/api/v1/analytics/exports/excel/{exportId}' ||
          (resourcePath?.includes('/api/v1/analytics/exports/excel/') &&
            !resourcePath?.includes('/download'))): {
        const exportId = event.pathParameters?.['exportId'] ?? '';
        return await getExportStatus(exportId, userId);
      }

      // GET /api/v1/analytics/exports/excel/{exportId}/download  — signed URL
      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/exports/excel/{exportId}/download': {
        const exportId = event.pathParameters?.['exportId'] ?? '';
        return await downloadExcel(exportId, userId);
      }

      // GET /api/v1/analytics/events/{eventId}/exports/excel  — list exports
      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/events/{eventId}/exports/excel': {
        const eventId = event.pathParameters?.['eventId'] ?? '';
        return await listExports(eventId, userId);
      }

      default:
        process.stdout.write(`No matching route found for: ${method} ${resourcePath ?? ''}\n`);
        return buildResponse(404, corsHeaders, {
          error: 'Endpoint not found',
          debug: { path: resourcePath, method },
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Excel exporter error: ${message}\n`);
    return buildResponse(500, corsHeaders, {
      error: 'Internal server error',
      message,
    });
  }
};


// Route handlers


/** Validate, persist a PENDING record, then fire-and-forget the export job. */
async function initiateExcelExport(userId: string, body?: string) {
  let input: z.infer<typeof ExcelExportSchema>;
  try {
    input = ExcelExportSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const exportId = ulid();
  const now = new Date().toISOString();

  await docClient.send(
    new PutCommand({
      TableName: MAIN_TABLE_NAME,
      Item: {
        PK: `EXCEL_EXPORT#${exportId}`,
        SK: 'METADATA',
        GSI1PK: `USER#${userId}`,
        GSI1SK: `EXCEL_EXPORT#${now}`,
        GSI2PK: `EVENT#${input.eventId}`,
        GSI2SK: `EXCEL_EXPORT#${exportId}`,
        entityType: 'EXCEL_EXPORT',
        exportId,
        eventId: input.eventId,
        requestedBy: userId,
        reportType: input.reportType,
        columns: input.columns ?? null,
        filters: input.filters ?? {},
        sheetName: input.sheetName ?? input.reportType,
        status: 'PENDING' as ReportStatus,
        requestedAt: now,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  // Fire-and-forget — failures update DynamoDB status to FAILED.
  void processExcelExport(exportId, input).catch((err: unknown) => {
    process.stderr.write(`Excel export ${exportId} failed: ${String(err)}\n`);
    void updateExportStatus(exportId, 'FAILED');
  });

  return success({ exportId, status: 'PENDING', requestedAt: now }, 202);
}

async function getExportStatus(exportId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EXCEL_EXPORT#${exportId}`, SK: 'METADATA' },
    })
  );
  if (!result.Item) return error('Export not found', 404);
  if (result.Item['requestedBy'] !== userId) return error('Forbidden', 403);
  return success(result.Item);
}

async function downloadExcel(exportId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EXCEL_EXPORT#${exportId}`, SK: 'METADATA' },
    })
  );
  if (!result.Item) return error('Export not found', 404);
  if (result.Item['requestedBy'] !== userId) return error('Forbidden', 403);
  if (result.Item['status'] !== 'COMPLETED') return error('Export is not ready yet', 400);
  if (!result.Item['s3Location']) return error('Export output not available', 500);

  const s3Key = String(result.Item['s3Location']).replace(
    `s3://${DATA_LAKE_BUCKET}/`,
    ''
  );

  const downloadUrl = await getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: DATA_LAKE_BUCKET, Key: s3Key }),
    { expiresIn: 3600 }
  );

  return success({ exportId, downloadUrl, expiresIn: 3600 });
}

async function listExports(eventId: string, userId: string) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'EXCEL_EXPORT#',
      },
      ScanIndexForward: false,
    })
  );

  const exports = (result.Items ?? []).filter((r) => r['eventId'] === eventId);
  return success({ exports, total: exports.length });
}


// Core export processing


async function processExcelExport(
  exportId: string,
  input: z.infer<typeof ExcelExportSchema>
): Promise<void> {
  await updateExportStatus(exportId, 'PROCESSING');

  // 1. Query Athena for the raw data
  const query = buildAthenaQuery(
    input.reportType as ReportType,
    input.eventId,
    input.periodStart,
    input.periodEnd,
    input.filters
  );

  const execResponse = await athenaClient.send(
    new StartQueryExecutionCommand({
      QueryString: query,
      WorkGroup: ATHENA_WORKGROUP,
      QueryExecutionContext: { Database: GLUE_DB },
    })
  );
  const executionId = execResponse.QueryExecutionId!;

  const state = await pollQueryExecution(executionId, 540_000);
  if (state !== QueryExecutionState.SUCCEEDED) {
    throw new Error(`Athena query ended with state: ${state}`);
  }

  const rows = await getAthenaResults(executionId);

  // 2. Apply optional column projection
  const filteredRows = input.columns
    ? rows.map((row) => {
        const projected: Record<string, unknown> = {};
        for (const col of input.columns!) {
           
          Object.assign(projected, { [col]: Object.prototype.hasOwnProperty.call(row, col) ? row[col as keyof typeof row] : '' });
        }
        return projected;
      })
    : rows;

  // 3. Build the XLSX workbook as a Buffer using a pure-JS implementation
  //    (no native add-ons — safe for Lambda).
  const sheetName = input.sheetName ?? input.reportType;
  const xlsxBuffer = buildXlsxBuffer(sheetName, filteredRows);

  // 4. Upload to S3
  const s3Key = `exports/excel/${input.eventId}/${input.reportType}/${exportId}.xlsx`;

  await s3Client.send(
    new PutObjectCommand({
      Bucket: DATA_LAKE_BUCKET,
      Key: s3Key,
      Body: xlsxBuffer,
      ContentType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      Metadata: {
        exportId,
        reportType: input.reportType,
        eventId: input.eventId,
        rowCount: String(filteredRows.length),
      },
    })
  );

  await updateExportStatus(
    exportId,
    'COMPLETED',
    `s3://${DATA_LAKE_BUCKET}/${s3Key}`,
    filteredRows.length
  );
}


// XLSX builder — pure TypeScript, zero native deps
// Produces a minimal but spec-compliant .xlsx (OOXML) workbook.


function buildXlsxBuffer(
  sheetName: string,
  rows: Record<string, unknown>[]
): Buffer {
  if (rows.length === 0) {
    return buildEmptyWorkbook(sheetName);
  }

  const headers = Object.keys(rows[0]!);
  const xmlRows: string[] = [];

  // Header row (row index 1)
  const headerCells = headers
    .map((h, ci) => `<c r="${colName(ci)}1" t="inlineStr"><is><t>${escapeXml(h)}</t></is></c>`)
    .join('');
  xmlRows.push(`<row r="1">${headerCells}</row>`);

  // Data rows
  for (let ri = 0; ri < rows.length; ri++) {
    // eslint-disable-next-line security/detect-object-injection
    const row = rows[ri]!;
    const cells = headers
      .map((h, ci) => {
        const val = Object.prototype.hasOwnProperty.call(row, h) ? row[h as keyof typeof row] : '';
        const addr = `${colName(ci)}${ri + 2}`;
        if (val === null || val === undefined || val === '') {
          return `<c r="${addr}"/>`;
        }
        const num = Number(val);
        if (!isNaN(num) && String(val).trim() !== '') {
          return `<c r="${addr}" t="n"><v>${num}</v></c>`;
        }
        return `<c r="${addr}" t="inlineStr"><is><t>${escapeXml(String(val))}</t></is></c>`;
      })
      .join('');
    xmlRows.push(`<row r="${ri + 2}">${cells}</row>`);
  }

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${xmlRows.join('')}</sheetData>` +
    `</worksheet>`;

  return packWorkbook(sanitiseSheetName(sheetName), sheetXml);
}

function buildEmptyWorkbook(sheetName: string): Buffer {
  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData/>` +
    `</worksheet>`;
  return packWorkbook(sanitiseSheetName(sheetName), sheetXml);
}

/** Convert zero-based column index to Excel column letter(s): 0→A, 25→Z, 26→AA … */
function colName(index: number): string {
  let name = '';
  let i = index;
  while (i >= 0) {
    name = String.fromCharCode(65 + (i % 26)) + name;
    i = Math.floor(i / 26) - 1;
  }
  return name;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitiseSheetName(name: string): string {
  // Excel sheet names: max 31 chars, no special chars
  return name.replace(/[\\/:*?[\]]/g, '_').slice(0, 31);
}

/**
 * Pack a single-sheet XLSX using a hand-rolled minimal ZIP (PKZIP store method).
 * We avoid the `zlib` deflate step to keep this pure and dependency-free; the
 * resulting .xlsx is larger than a compressed one but fully valid.
 */
function packWorkbook(sheetName: string, sheetXml: string): Buffer {
  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `</Types>`;

  const entries: Array<{ name: string; data: Buffer }> = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ];

  return buildZip(entries);
}

/** Minimal PKZIP implementation (store / no compression). */
function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const centralDirectory: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const size = entry.data.length;

    // Local file header
    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);  // signature
    localHeader.writeUInt16LE(20, 4);           // version needed
    localHeader.writeUInt16LE(0, 6);            // flags
    localHeader.writeUInt16LE(0, 8);            // compression: STORED
    localHeader.writeUInt16LE(0, 10);           // mod time
    localHeader.writeUInt16LE(0, 12);           // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    parts.push(localHeader, entry.data);

    // Central directory entry
    const cdEntry = Buffer.alloc(46 + nameBytes.length);
    cdEntry.writeUInt32LE(0x02014b50, 0);   // signature
    cdEntry.writeUInt16LE(20, 4);           // version made by
    cdEntry.writeUInt16LE(20, 6);           // version needed
    cdEntry.writeUInt16LE(0, 8);            // flags
    cdEntry.writeUInt16LE(0, 10);           // compression
    cdEntry.writeUInt16LE(0, 12);           // mod time
    cdEntry.writeUInt16LE(0, 14);           // mod date
    cdEntry.writeUInt32LE(crc, 16);
    cdEntry.writeUInt32LE(size, 20);
    cdEntry.writeUInt32LE(size, 24);
    cdEntry.writeUInt16LE(nameBytes.length, 28);
    cdEntry.writeUInt16LE(0, 30);           // extra
    cdEntry.writeUInt16LE(0, 32);           // comment
    cdEntry.writeUInt16LE(0, 34);           // disk start
    cdEntry.writeUInt16LE(0, 36);           // internal attr
    cdEntry.writeUInt32LE(0, 38);           // external attr
    cdEntry.writeUInt32LE(offset, 42);
    nameBytes.copy(cdEntry, 46);
    centralDirectory.push(cdEntry);

    offset += localHeader.length + size;
  }

  const cdBuffer = Buffer.concat(centralDirectory);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...parts, cdBuffer, eocd]);
}

/** CRC-32 — standard PKZIP checksum. */
function crc32(buf: Buffer): number {
  const table = makeCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    // eslint-disable-next-line security/detect-object-injection
    const byte = buf[i] ?? 0;
    const tableIdx = (crc ^ byte) & 0xff;
    // eslint-disable-next-line security/detect-object-injection
    crc = (table[tableIdx]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

let _crcTable: Uint32Array | null = null;
function makeCrcTable(): Uint32Array {
  if (_crcTable) return _crcTable;
  _crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    // eslint-disable-next-line security/detect-object-injection
    _crcTable[n] = c;
  }
  return _crcTable;
}


// Athena helpers (mirrored from report-generator for self-containment)


function buildAthenaQuery(
  reportType: ReportType,
  eventId: string,
  periodStart: string,
  periodEnd: string,
  filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): string {
  const ps = periodStart.replace('T', ' ').replace('Z', '');
  const pe = periodEnd.replace('T', ' ').replace('Z', '');
  const d = new Date(periodStart);
  const year = d.getUTCFullYear().toString();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');

  const boothFilter = filters?.boothIds?.length
    ? `AND booth_id IN (${filters.boothIds.map((b) => `'${b}'`).join(', ')})`
    : '';
  const sessionFilter = filters?.sessionIds?.length
    ? `AND session_id IN (${filters.sessionIds.map((s) => `'${s}'`).join(', ')})`
    : '';

  const base = [
    `FROM "${GLUE_DB}"."events"`,
    `WHERE event_context_id = '${eventId}'`,
    `  AND year = '${year}' AND month = '${month}' AND day = '${day}'`,
    `  AND timestamp >= TIMESTAMP '${ps}'`,
    `  AND timestamp <  TIMESTAMP '${pe}'`,
  ];

  switch (reportType) {
    case 'ATTENDANCE':
      return [
        'SELECT event_type,',
        '  COUNT(*) AS event_count,',
        '  COUNT(DISTINCT user_id) AS unique_users,',
        '  COUNT(DISTINCT session_id) AS unique_sessions,',
        '  MIN(timestamp) AS period_start,',
        '  MAX(timestamp) AS period_end',
        ...base,
        "  AND event_type IN ('TicketCheckedIn','AttendeeJoinedSession','BoothVisitStarted')",
        'GROUP BY event_type ORDER BY event_count DESC',
      ].join(' ');

    case 'REVENUE':
      return [
        'SELECT event_type,',
        '  COUNT(*) AS total_transactions,',
        '  COUNT(DISTINCT user_id) AS unique_buyers,',
        '  MIN(timestamp) AS period_start,',
        '  MAX(timestamp) AS period_end',
        ...base,
        "  AND event_type IN ('OrderCreated','OrderConfirmed','RefundIssued')",
        'GROUP BY event_type ORDER BY total_transactions DESC',
      ].join(' ');

    case 'ENGAGEMENT':
      return [
        'SELECT session_id,',
        '  COUNT(*) AS total_events,',
        '  COUNT(DISTINCT user_id) AS unique_users,',
        "  SUM(CASE WHEN event_type = 'ChatMessageSent'   THEN 1 ELSE 0 END) AS messages,",
        "  SUM(CASE WHEN event_type = 'QuestionSubmitted' THEN 1 ELSE 0 END) AS questions,",
        "  SUM(CASE WHEN event_type = 'PollVoted'         THEN 1 ELSE 0 END) AS poll_votes",
        ...base,
        sessionFilter,
        'GROUP BY session_id ORDER BY total_events DESC',
      ].join(' ');

    case 'LEADS':
      return [
        'SELECT booth_id,',
        '  COUNT(DISTINCT user_id) AS unique_visitors,',
        "  SUM(CASE WHEN event_type = 'LeadCaptured'      THEN 1 ELSE 0 END) AS leads_captured,",
        "  SUM(CASE WHEN event_type = 'BoothVisitStarted' THEN 1 ELSE 0 END) AS visits,",
        "  SUM(CASE WHEN event_type = 'BoothVisitEnded'   THEN 1 ELSE 0 END) AS completed_visits",
        ...base,
        boothFilter,
        'GROUP BY booth_id ORDER BY leads_captured DESC',
      ].join(' ');

    case 'EXHIBITOR_ROI':
      return [
        'SELECT booth_id,',
        '  COUNT(DISTINCT user_id) AS unique_visitors,',
        "  SUM(CASE WHEN event_type = 'LeadCaptured'       THEN 1 ELSE 0 END) AS total_leads,",
        "  SUM(CASE WHEN event_type = 'BoothVisitStarted'  THEN 1 ELSE 0 END) AS total_visits,",
        "  SUM(CASE WHEN event_type = 'ConnectionAccepted' THEN 1 ELSE 0 END) AS connections_made,",
        "  SUM(CASE WHEN event_type = 'MeetingScheduled'   THEN 1 ELSE 0 END) AS meetings_scheduled,",
        '  ROUND(CAST(SUM(CASE WHEN event_type = \'LeadCaptured\' THEN 1 ELSE 0 END) AS double)',
        '    / NULLIF(SUM(CASE WHEN event_type = \'BoothVisitStarted\' THEN 1 ELSE 0 END), 0), 4) AS lead_conversion_rate',
        ...base,
        boothFilter,
        'GROUP BY booth_id ORDER BY total_leads DESC',
      ].join(' ');

    case 'SESSION_FEEDBACK':
      return [
        'SELECT session_id,',
        '  COUNT(*) AS feedback_count,',
        "  AVG(CAST(json_extract_scalar(detail, '$.rating') AS double)) AS avg_rating,",
        '  COUNT(DISTINCT user_id) AS unique_respondents',
        ...base,
        "  AND event_type = 'SessionFeedbackSubmitted'",
        sessionFilter,
        'GROUP BY session_id ORDER BY avg_rating DESC',
      ].join(' ');

    case 'NETWORKING':
      return [
        'SELECT event_type,',
        '  COUNT(*) AS total_events,',
        '  COUNT(DISTINCT user_id) AS unique_users,',
        '  MIN(timestamp) AS period_start,',
        '  MAX(timestamp) AS period_end',
        ...base,
        "  AND event_type IN ('ConnectionAccepted','MeetingScheduled','ChatMessageSent')",
        'GROUP BY event_type ORDER BY total_events DESC',
      ].join(' ');

    case 'CUSTOM':
      throw new Error('CUSTOM report type is not supported for Excel exports');

    default: {
      const _exhaustive: never = reportType;
      throw new Error(`Unknown report type: ${String(_exhaustive)}`);
    }
  }
}

async function getAthenaResults(
  executionId: string
): Promise<Record<string, unknown>[]> {
  const result = await athenaClient.send(
    new GetQueryResultsCommand({ QueryExecutionId: executionId })
  );
  const rows = result.ResultSet?.Rows ?? [];
  const headerRow = rows[0];
  if (!headerRow) return [];

  const headers = (headerRow.Data ?? []).map((c) => c.VarCharValue ?? '');

  return rows.slice(1).map((row) => {
    const record: Record<string, unknown> = {};
    row.Data?.forEach((cell, i) => {
      const key = headers.at(i);
       
      if (key) Object.assign(record, { [key]: cell.VarCharValue ?? '' });
    });
    return record;
  });
}

async function pollQueryExecution(
  executionId: string,
  timeoutMs: number
): Promise<QueryExecutionState> {
  const start = Date.now();
  const POLL_INTERVAL = 5_000;

  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_INTERVAL);
    const response = await athenaClient.send(
      new GetQueryExecutionCommand({ QueryExecutionId: executionId })
    );
    const state = response.QueryExecution?.Status?.State;
    if (
      state === QueryExecutionState.SUCCEEDED ||
      state === QueryExecutionState.FAILED ||
      state === QueryExecutionState.CANCELLED
    )
      return state;
  }
  throw new Error(`Athena query ${executionId} timed out after ${timeoutMs}ms`);
}

// DynamoDB status helper
async function updateExportStatus(
  exportId: string,
  status: ReportStatus,
  s3Location?: string,
  rowCount?: number
): Promise<void> {
  const { UpdateCommand: UC } = await import('@aws-sdk/lib-dynamodb');
  await docClient.send(
    new UC({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EXCEL_EXPORT#${exportId}`, SK: 'METADATA' },
      ConditionExpression: 'attribute_exists(PK)',
      UpdateExpression:
        'SET #status = :status, updatedAt = :now' +
        (s3Location ? ', s3Location = :s3' : '') +
        (rowCount !== undefined ? ', rowCount = :rc' : '') +
        (status === 'COMPLETED' ? ', completedAt = :now' : ''),
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': status,
        ':now': new Date().toISOString(),
        ...(s3Location ? { ':s3': s3Location } : {}),
        ...(rowCount !== undefined ? { ':rc': rowCount } : {}),
      },
    })
  );
}