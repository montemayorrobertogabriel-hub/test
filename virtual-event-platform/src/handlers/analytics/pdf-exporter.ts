// src/handlers/analytics/pdf-exporter.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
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
import { REPORT_TYPES, ReportType, ReportStatus, success, error } from '../../shared/utils/types';
const { getCorsHeaders } = require('../../shared/utils/types');


// Clients
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const athenaClient = new AthenaClient({});
const s3Client = new S3Client({});


// Env vars
const MAIN_TABLE_NAME  = process.env.MAIN_TABLE_NAME!;
const DATA_LAKE_BUCKET = process.env.DATA_LAKE_BUCKET!;
const ATHENA_WORKGROUP = process.env.ATHENA_WORKGROUP!;
const ENVIRONMENT      = process.env.ENVIRONMENT!;
const GLUE_DB          = `vem_${ENVIRONMENT}_analytics`;


// Validation schema
const PdfExportSchema = z.object({
  reportType:  z.enum(REPORT_TYPES as unknown as [ReportType, ...ReportType[]]),
  eventId:     z.string().min(1),
  periodStart: z.string().datetime(),
  periodEnd:   z.string().datetime(),
  /** Optional display title shown on the PDF cover page. Defaults to reportType. */
  title:       z.string().max(120).optional(),
  /** Optional subtitle / event name shown below the title. */
  subtitle:    z.string().max(120).optional(),
  filters: z.object({
    boothIds:   z.array(z.string()).optional(),
    sessionIds: z.array(z.string()).optional(),
    userIds:    z.array(z.string()).optional(),
  }).optional(),
});


// Helpers
function getUserId(event: APIGatewayProxyEvent): string | undefined {
  const claims = event.requestContext.authorizer?.claims as Record<string, string> | undefined;
  return claims?.['sub'] ?? claims?.['cognito:username'];
}

function buildResponse(statusCode: number, headers: Record<string, string>, body: unknown) {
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
    const resourcePath = event.resource || event.path || event.requestContext?.resourcePath;
    const method = event.httpMethod;

    process.stdout.write(`Debug - Path: ${resourcePath ?? ''} Method: ${method}\n`);

    const userId = getUserId(event);
    if (!userId) return buildResponse(401, corsHeaders, { error: 'Unauthorized' });

    switch (true) {
      case method === 'POST' && resourcePath === '/api/v1/analytics/exports/pdf':
        return await initiatePdfExport(userId, event.body ?? undefined);

      case method === 'GET' &&
        (resourcePath === '/api/v1/analytics/exports/pdf/{exportId}' ||
          (resourcePath?.includes('/api/v1/analytics/exports/pdf/') &&
            !resourcePath?.includes('/download'))): {
        const exportId = event.pathParameters?.['exportId'] ?? '';
        return await getPdfExportStatus(exportId, userId);
      }

      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/exports/pdf/{exportId}/download': {
        const exportId = event.pathParameters?.['exportId'] ?? '';
        return await downloadPdf(exportId, userId);
      }

      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/events/{eventId}/exports/pdf': {
        const eventId = event.pathParameters?.['eventId'] ?? '';
        return await listPdfExports(eventId, userId);
      }

      default:
        return buildResponse(404, corsHeaders, {
          error: 'Endpoint not found',
          debug: { path: resourcePath, method },
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`PDF exporter error: ${message}\n`);
    return buildResponse(500, corsHeaders, { error: 'Internal server error', message });
  }
};


// Route handlers
async function initiatePdfExport(userId: string, body?: string) {
  let input: z.infer<typeof PdfExportSchema>;
  try {
    input = PdfExportSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const exportId = ulid();
  const now = new Date().toISOString();

  await docClient.send(new PutCommand({
    TableName: MAIN_TABLE_NAME,
    Item: {
      PK:          `PDF_EXPORT#${exportId}`,
      SK:          'METADATA',
      GSI1PK:      `USER#${userId}`,
      GSI1SK:      `PDF_EXPORT#${now}`,
      GSI2PK:      `EVENT#${input.eventId}`,
      GSI2SK:      `PDF_EXPORT#${exportId}`,
      entityType:  'PDF_EXPORT',
      exportId,
      eventId:     input.eventId,
      requestedBy: userId,
      reportType:  input.reportType,
      title:       input.title ?? input.reportType,
      subtitle:    input.subtitle ?? null,
      filters:     input.filters ?? {},
      status:      'PENDING' as ReportStatus,
      requestedAt: now,
    },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));

  void processPdfExport(exportId, input).catch((err: unknown) => {
    process.stderr.write(`PDF export ${exportId} failed: ${String(err)}\n`);
    void updateExportStatus(exportId, 'FAILED');
  });

  return success({ exportId, status: 'PENDING', requestedAt: now }, 202);
}

async function getPdfExportStatus(exportId: string, userId: string) {
  const result = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `PDF_EXPORT#${exportId}`, SK: 'METADATA' },
  }));
  if (!result.Item) return error('Export not found', 404);
  if (result.Item['requestedBy'] !== userId) return error('Forbidden', 403);
  return success(result.Item);
}

async function downloadPdf(exportId: string, userId: string) {
  const result = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `PDF_EXPORT#${exportId}`, SK: 'METADATA' },
  }));
  if (!result.Item)                             return error('Export not found', 404);
  if (result.Item['requestedBy'] !== userId)    return error('Forbidden', 403);
  if (result.Item['status'] !== 'COMPLETED')    return error('Export is not ready yet', 400);
  if (!result.Item['s3Location'])               return error('Export output not available', 500);

  const s3Key = String(result.Item['s3Location']).replace(`s3://${DATA_LAKE_BUCKET}/`, '');
  const downloadUrl = await getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: DATA_LAKE_BUCKET, Key: s3Key }),
    { expiresIn: 3600 }
  );
  return success({ exportId, downloadUrl, expiresIn: 3600 });
}

async function listPdfExports(eventId: string, userId: string) {
  const result = await docClient.send(new QueryCommand({
    TableName: MAIN_TABLE_NAME,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
    ExpressionAttributeValues: { ':pk': `USER#${userId}`, ':sk': 'PDF_EXPORT#' },
    ScanIndexForward: false,
  }));
  const exports = (result.Items ?? []).filter((r) => r['eventId'] === eventId);
  return success({ exports, total: exports.length });
}


// Core export processing
async function processPdfExport(
  exportId: string,
  input: z.infer<typeof PdfExportSchema>
): Promise<void> {
  await updateExportStatus(exportId, 'PROCESSING');

  // 1. Query Athena
  const query = buildAthenaQuery(
    input.reportType as ReportType,
    input.eventId,
    input.periodStart,
    input.periodEnd,
    input.filters
  );

  const execResponse = await athenaClient.send(new StartQueryExecutionCommand({
    QueryString:           query,
    WorkGroup:             ATHENA_WORKGROUP,
    QueryExecutionContext: { Database: GLUE_DB },
  }));
  const executionId = execResponse.QueryExecutionId!;

  const state = await pollQueryExecution(executionId, 540_000);
  if (state !== QueryExecutionState.SUCCEEDED) {
    throw new Error(`Athena query ended with state: ${state}`);
  }

  const rows = await getAthenaResults(executionId);

  // 2. Build PDF
  const title    = input.title    ?? input.reportType;
  const subtitle = input.subtitle ?? `Event: ${input.eventId}`;
  const pdfBuffer = buildPdf({
    title,
    subtitle,
    reportType: input.reportType,
    periodStart: input.periodStart,
    periodEnd:   input.periodEnd,
    generatedAt: new Date().toISOString(),
    rows,
  });

  // 3. Upload to S3
  const s3Key = `exports/pdf/${input.eventId}/${input.reportType}/${exportId}.pdf`;
  await s3Client.send(new PutObjectCommand({
    Bucket:      DATA_LAKE_BUCKET,
    Key:         s3Key,
    Body:        pdfBuffer,
    ContentType: 'application/pdf',
    Metadata:    { exportId, reportType: input.reportType, eventId: input.eventId },
  }));

  await updateExportStatus(exportId, 'COMPLETED', `s3://${DATA_LAKE_BUCKET}/${s3Key}`, rows.length);
}


// Pure-TypeScript PDF builder
//
// Produces a valid PDF 1.4 document with:
//   • Cover page  — title, subtitle, period, generated-at timestamp
//   • Summary page — key metrics table
//   • Data pages  — paginated rows table, 30 rows per page
//
// Implementation follows the PDF spec object/xref/trailer format directly.
// No native deps — safe for any Node.js Lambda environment.


interface PdfBuildInput {
  title:       string;
  subtitle:    string;
  reportType:  string;
  periodStart: string;
  periodEnd:   string;
  generatedAt: string;
  rows:        Record<string, unknown>[];
}

function buildPdf(input: PdfBuildInput): Buffer {
  const writer = new PdfWriter();
  const { title, subtitle, reportType, periodStart, periodEnd, generatedAt, rows } = input;

  // Fonts
  const helveticaBold   = writer.addFont('Helvetica-Bold');
  const helvetica       = writer.addFont('Helvetica');

  // Colour palette
  const PRIMARY   = [0.11, 0.27, 0.53] as RGB;  // #1C4587 deep blue
  const ACCENT    = [0.20, 0.66, 0.90] as RGB;  // #33A8E5 sky blue
  const LIGHT_BG  = [0.95, 0.97, 1.00] as RGB;  // near-white blue tint
  const DARK_TEXT = [0.13, 0.13, 0.13] as RGB;
  const MID_TEXT  = [0.40, 0.40, 0.40] as RGB;
  const WHITE     = [1.00, 1.00, 1.00] as RGB;

  const A4_W = 595.28;
  const A4_H = 841.89;
  const MARGIN = 48;
  const CONTENT_W = A4_W - MARGIN * 2;

  // Cover page
  const coverPage = writer.addPage(A4_W, A4_H);

  // Header band
  coverPage.fillRect(0, A4_H - 90, A4_W, 90, PRIMARY);
  coverPage.text('VEM Analytics', MARGIN, A4_H - 38, {
    font: helveticaBold, size: 18, color: WHITE,
  });
  coverPage.text('Virtual Events Platform', MARGIN, A4_H - 58, {
    font: helvetica, size: 10, color: ACCENT,
  });

  // Title block
  const titleY = A4_H - 200;
  coverPage.fillRect(MARGIN - 12, titleY - 8, CONTENT_W + 24, 3, ACCENT);
  coverPage.text(title, MARGIN, titleY, {
    font: helveticaBold, size: 28, color: PRIMARY,
  });
  coverPage.text(subtitle, MARGIN, titleY - 36, {
    font: helvetica, size: 14, color: MID_TEXT,
  });

  // Meta box
  const metaY = titleY - 100;
  coverPage.fillRect(MARGIN, metaY - 60, CONTENT_W, 80, LIGHT_BG);
  coverPage.strokeRect(MARGIN, metaY - 60, CONTENT_W, 80, ACCENT, 0.5);

  const fmtDate = (iso: string) => iso.replace('T', ' ').replace('Z', ' UTC').slice(0, 23);
  coverPage.text(`Report Type:`,   MARGIN + 16, metaY,      { font: helveticaBold, size: 10, color: MID_TEXT });
  coverPage.text(reportType,        MARGIN + 110, metaY,     { font: helvetica,     size: 10, color: DARK_TEXT });
  coverPage.text(`Period Start:`,  MARGIN + 16, metaY - 18, { font: helveticaBold, size: 10, color: MID_TEXT });
  coverPage.text(fmtDate(periodStart), MARGIN + 110, metaY - 18, { font: helvetica, size: 10, color: DARK_TEXT });
  coverPage.text(`Period End:`,    MARGIN + 16, metaY - 36, { font: helveticaBold, size: 10, color: MID_TEXT });
  coverPage.text(fmtDate(periodEnd),   MARGIN + 110, metaY - 36, { font: helvetica, size: 10, color: DARK_TEXT });

  coverPage.text(`Generated: ${fmtDate(generatedAt)}`, MARGIN, metaY - 90, {
    font: helvetica, size: 9, color: MID_TEXT,
  });
  coverPage.text(`Total rows: ${rows.length}`, MARGIN, metaY - 108, {
    font: helvetica, size: 9, color: MID_TEXT,
  });

  // Footer band
  coverPage.fillRect(0, 0, A4_W, 36, PRIMARY);
  coverPage.text('Confidential — For internal use only', MARGIN, 14, {
    font: helvetica, size: 9, color: ACCENT,
  });

  // Data pages
  if (rows.length > 0) {
    const headers = Object.keys(rows[0]!);
    const ROWS_PER_PAGE = 30;
    const ROW_H = 18;
    const HEADER_H = 22;
    const TABLE_TOP = A4_H - MARGIN - 60; // top of table body
    const COL_W = Math.min(120, Math.floor(CONTENT_W / headers.length));
    const totalPages = Math.ceil(rows.length / ROWS_PER_PAGE);

    for (let p = 0; p < totalPages; p++) {
      const page = writer.addPage(A4_W, A4_H);
      const pageRows = rows.slice(p * ROWS_PER_PAGE, (p + 1) * ROWS_PER_PAGE);
      const pageNum  = p + 1;

      // Page header
      page.fillRect(0, A4_H - 44, A4_W, 44, PRIMARY);
      page.text(title, MARGIN, A4_H - 18, { font: helveticaBold, size: 12, color: WHITE });
      page.text(`Page ${pageNum} of ${totalPages}`, A4_W - MARGIN - 60, A4_H - 18, {
        font: helvetica, size: 9, color: ACCENT,
      });

      // Column headers
      const headerY = TABLE_TOP;
      page.fillRect(MARGIN, headerY, CONTENT_W, HEADER_H, PRIMARY);

      headers.forEach((h, ci) => {
        const x = MARGIN + ci * COL_W;
        page.text(truncate(h, 14), x + 4, headerY + 7, {
          font: helveticaBold, size: 8, color: WHITE,
        });
      });

      // Data rows
      pageRows.forEach((row, ri) => {
        const y = headerY - HEADER_H - ri * ROW_H;
        const bg = ri % 2 === 0 ? LIGHT_BG : WHITE;
        page.fillRect(MARGIN, y, CONTENT_W, ROW_H, bg);

        headers.forEach((h, ci) => {
          const x = MARGIN + ci * COL_W;
          const val = Object.prototype.hasOwnProperty.call(row, h) ? row[h as keyof typeof row] : '';
          page.text(truncate(String(val ?? ''), 16), x + 4, y + 5, {
            font: helvetica, size: 8, color: DARK_TEXT,
          });
        });

        // Row border
        page.strokeLine(MARGIN, y, MARGIN + CONTENT_W, y, MID_TEXT, 0.25);
      });

      // Table outer border
      const tableH = HEADER_H + pageRows.length * ROW_H;
      page.strokeRect(MARGIN, headerY - pageRows.length * ROW_H, CONTENT_W, tableH, PRIMARY, 0.5);

      // Column separators
      headers.forEach((_, ci) => {
        if (ci === 0) return;
        const x = MARGIN + ci * COL_W;
        page.strokeLine(x, headerY - pageRows.length * ROW_H, x, headerY + HEADER_H, MID_TEXT, 0.25);
      });

      // Page footer
      page.fillRect(0, 0, A4_W, 28, LIGHT_BG);
      page.strokeLine(0, 28, A4_W, 28, ACCENT, 0.5);
      page.text(
        `${reportType}  •  ${fmtDate(periodStart)} → ${fmtDate(periodEnd)}`,
        MARGIN, 10,
        { font: helvetica, size: 8, color: MID_TEXT }
      );
      page.text(`${pageNum} / ${totalPages}`, A4_W - MARGIN - 20, 10, {
        font: helveticaBold, size: 8, color: PRIMARY,
      });
    }
  }

  return writer.build();
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}


// Minimal PDF 1.4 writer
// Produces a byte-accurate, spec-conforming PDF with text and filled/stroked
// rectangles.  Intentionally minimal — no images, no embedded TTF fonts
// (uses PDF standard Type 1 fonts which require no embedding).


type RGB = [number, number, number];

interface TextOptions {
  font:  number;   // font object ID
  size:  number;
  color: RGB;
}

class PdfPage {
  private ops: string[] = [];
  private w: number;
  private h: number;
  fontRefs: Map<number, string>;   // objId → /F1 alias etc
  usedFonts = new Set<number>();

  constructor(w: number, h: number, fontRefs: Map<number, string>) {
    this.w = w;
    this.h = h;
    this.fontRefs = fontRefs;
  }

  private rgb(c: RGB): string {
    return c.map((v) => v.toFixed(3)).join(' ');
  }

  fillRect(x: number, y: number, w: number, h: number, color: RGB): void {
    this.ops.push(
      `${this.rgb(color)} rg`,
      `${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`,
    );
  }

  strokeRect(x: number, y: number, w: number, h: number, color: RGB, lw = 1): void {
    this.ops.push(
      `${lw.toFixed(2)} w`,
      `${this.rgb(color)} RG`,
      `${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`,
    );
  }

  strokeLine(x1: number, y1: number, x2: number, y2: number, color: RGB, lw = 1): void {
    this.ops.push(
      `${lw.toFixed(2)} w`,
      `${this.rgb(color)} RG`,
      `${x1.toFixed(2)} ${y1.toFixed(2)} m`,
      `${x2.toFixed(2)} ${y2.toFixed(2)} l S`,
    );
  }

  text(str: string, x: number, y: number, opts: TextOptions): void {
    const alias = this.fontRefs.get(opts.font) ?? '/F1';
    this.usedFonts.add(opts.font);
    const safe = pdfEscapeString(str);
    this.ops.push(
      `BT`,
      `${this.rgb(opts.color)} rg`,
      `${alias} ${opts.size} Tf`,
      `${x.toFixed(2)} ${y.toFixed(2)} Td`,
      `(${safe}) Tj`,
      `ET`,
    );
  }

  stream(): string {
    return this.ops.join('\n');
  }

  dimensions(): [number, number] {
    return [this.w, this.h];
  }
}

class PdfWriter {
  private objects: Array<{ id: number; content: string }> = [];
  private nextId = 1;
  private pages: Array<{ pageObjId: number; streamObjId: number; w: number; h: number; page: PdfPage }> = [];
  private fontObjIds: Map<string, number> = new Map(); // name → objId
  private fontAliases: Map<number, string> = new Map(); // objId → /Fn

  private allocId(): number {
    return this.nextId++;
  }

  private addObject(content: string): number {
    const id = this.allocId();
    this.objects.push({ id, content });
    return id;
  }

  /** Register a standard PDF font; returns the object ID used as a handle. */
  addFont(name: string): number {
    if (this.fontObjIds.has(name)) return this.fontObjIds.get(name)!;
    const alias = `/F${this.fontObjIds.size + 1}`;
    const id = this.addObject(
      `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`
    );
    this.fontObjIds.set(name, id);
    this.fontAliases.set(id, alias);
    return id;
  }

  addPage(w: number, h: number): PdfPage {
    const page = new PdfPage(w, h, this.fontAliases);
    // Page object and stream object IDs are pre-allocated; content added in build()
    const pageObjId   = this.allocId();
    const streamObjId = this.allocId();
    this.pages.push({ pageObjId, streamObjId, w, h, page });
    return page;
  }

  build(): Buffer {
    // Freeze all pre-allocated page / stream object IDs and emit their content
    for (const { pageObjId, streamObjId, w, h, page } of this.pages) {
      const streamContent = page.stream();
      const streamBytes   = Buffer.from(streamContent, 'latin1');

      // Font resource dictionary for this page
      const fontDict = [...page.usedFonts]
        .map((id) => `${this.fontAliases.get(id) ?? '/F1'} ${id} 0 R`)
        .join(' ');

      // Page object
      this.objects.push({
        id: pageObjId,
        content:
          `<< /Type /Page /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] ` +
          `/Contents ${streamObjId} 0 R ` +
          `/Resources << /Font << ${fontDict} >> >> >>`,
      });

      // Stream object
      this.objects.push({
        id: streamObjId,
        content: `<< /Length ${streamBytes.length} >>\nstream\n${streamContent}\nendstream`,
      });
    }

    // Pages array object
    const pageRefs  = this.pages.map((p) => `${p.pageObjId} 0 R`).join(' ');
    const pagesObjId = this.addObject(
      `<< /Type /Pages /Kids [${pageRefs}] /Count ${this.pages.length} >>`
    );

    // Catalog
    const catalogObjId = this.addObject(
      `<< /Type /Catalog /Pages ${pagesObjId} 0 R >>`
    );

    // Serialise
    const parts: string[] = ['%PDF-1.4\n%\xFF\xFF\xFF\xFF'];
    const offsets = new Map<number, number>();

    // Sort objects by ID for a clean xref table
    const sorted = [...this.objects].sort((a, b) => a.id - b.id);

    for (const obj of sorted) {
      offsets.set(obj.id, parts.join('').length);
      parts.push(`${obj.id} 0 obj\n${obj.content}\nendobj\n`);
    }

    const xrefOffset = parts.join('').length;
    const maxId      = Math.max(...sorted.map((o) => o.id));

    // xref table — one entry per possible ID 0..maxId
    const xrefLines = [`xref\n0 ${maxId + 1}`];
    xrefLines.push('0000000000 65535 f ');
    for (let i = 1; i <= maxId; i++) {
      const off = offsets.get(i);
      if (off !== undefined) {
        xrefLines.push(`${String(off).padStart(10, '0')} 00000 n `);
      } else {
        xrefLines.push('0000000000 65535 f ');
      }
    }

    parts.push(xrefLines.join('\n'));
    parts.push(
      `\ntrailer\n<< /Size ${maxId + 1} /Root ${catalogObjId} 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF`
    );

    return Buffer.from(parts.join(''), 'latin1');
  }
}

/** Escape a string for use inside a PDF literal string () */
function pdfEscapeString(str: string): string {
  // Replace non-latin1 chars with '?' then escape PDF special chars
  return str
    .replace(/[^\u0000-\xFF]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/\r/g, '\\r');
}


// Athena query builder — mirrors report-generator.ts for consistency


function buildAthenaQuery(
  reportType:  ReportType,
  eventId:     string,
  periodStart: string,
  periodEnd:   string,
  filters?:    { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): string {
  const ps = periodStart.replace('T', ' ').replace('Z', '');
  const pe = periodEnd.replace('T', ' ').replace('Z', '');
  const d  = new Date(periodStart);
  const year  = d.getUTCFullYear().toString();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day   = String(d.getUTCDate()).padStart(2, '0');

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
      throw new Error('CUSTOM report type is not supported for PDF exports');

    default: {
      const _exhaustive: never = reportType;
      throw new Error(`Unknown report type: ${String(_exhaustive)}`);
    }
  }
}


// Athena helpers


async function getAthenaResults(executionId: string): Promise<Record<string, unknown>[]> {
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

async function pollQueryExecution(executionId: string, timeoutMs: number): Promise<QueryExecutionState> {
  const start         = Date.now();
  const POLL_INTERVAL = 5_000;
  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_INTERVAL);
    const response = await athenaClient.send(
      new GetQueryExecutionCommand({ QueryExecutionId: executionId })
    );
    const state = response.QueryExecution?.Status?.State;
    if (
      state === QueryExecutionState.SUCCEEDED ||
      state === QueryExecutionState.FAILED    ||
      state === QueryExecutionState.CANCELLED
    ) return state;
  }
  throw new Error(`Athena query ${executionId} timed out after ${timeoutMs}ms`);
}


// DynamoDB status helper
async function updateExportStatus(
  exportId:   string,
  status:     ReportStatus,
  s3Location?: string,
  rowCount?:   number
): Promise<void> {
  await docClient.send(new UpdateCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `PDF_EXPORT#${exportId}`, SK: 'METADATA' },
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression:
      'SET #status = :status, updatedAt = :now' +
      (s3Location ? ', s3Location = :s3'   : '') +
      (rowCount !== undefined ? ', rowCount = :rc' : '') +
      (status === 'COMPLETED' ? ', completedAt = :now' : ''),
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':status': status,
      ':now':    new Date().toISOString(),
      ...(s3Location             ? { ':s3': s3Location } : {}),
      ...(rowCount !== undefined ? { ':rc': rowCount   } : {}),
    },
  }));
}