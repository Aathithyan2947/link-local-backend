import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { authenticate } from '../../middleware/auth.js';
import { validate, getValidatedQuery } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok, paginated } from '../../utils/http.js';
import { ApiError } from '../../utils/ApiError.js';
import { upload } from '../../middleware/upload.js';
import { uploadMedia } from '../../lib/storage.js';
import * as service from './addresses.service.js';
import { recomputeCompletion, recomputeCompletionForUser } from '../profiles/profiles.service.js';
import { writeAudit } from '../admin/audit.js';
import {
  createAddressSchema,
  nearbySchema,
  listMasterSchema,
  reviewMasterSchema,
  createMasterSchema,
  updateMasterSchema,
  bulkMasterSchema,
  listAddressDocsSchema,
  cityFieldsSchema,
  setCitySchema,
} from './addresses.schema.js';

export const addressesRouter = Router();

// In-memory upload for spreadsheet imports (.xlsx / .csv).
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

// ── Directory autocomplete (app) ─────────────────────────────
addressesRouter.get(
  '/directory',
  authenticate('user'),
  // cityId is optional only so app builds from before city-scoped search keep working.
  validate({ query: z.object({ q: z.string().default(''), cityId: z.coerce.number().int().positive().optional() }) }),
  asyncHandler(async (req, res) => {
    const { q, cityId } = getValidatedQuery<{ q: string; cityId?: number }>(req);
    ok(res, await service.searchDirectory(q, cityId));
  }),
);

// Nearby Address Master lookup — maps the user's GPS pin to approved localities within 2 km.
addressesRouter.get(
  '/nearby',
  authenticate('user'),
  validate({ query: nearbySchema }),
  asyncHandler(async (req, res) => {
    const { lat, lng, radiusKm } = getValidatedQuery<{ lat: number; lng: number; radiusKm?: number }>(req);
    ok(res, await service.findNearbyMaster(lat, lng, radiusKm ?? 2));
  }),
);

// Per-city address-form config the app uses to render the address form (visible only).
addressesRouter.get(
  '/city-fields/:cityId',
  authenticate('user'),
  asyncHandler(async (req, res) => {
    const fields = await service.getCityAddressFields(Number(req.params.cityId));
    ok(res, fields.filter((f) => f.isVisible));
  }),
);

// ── User-facing ──────────────────────────────────────────────
addressesRouter.post(
  '/',
  authenticate('user'),
  validate({ body: createAddressSchema }),
  asyncHandler(async (req, res) => {
    const address = await service.createAddressForUser(req.auth!.sub, req.body);
    // A new address needs its own proof: the checklist drops back.
    await recomputeCompletionForUser(req.auth!.sub);
    ok(res, address, 201);
  }),
);

// The city alone (sign-up "Skip for now"): no address, so the checklist doesn't change.
addressesRouter.post(
  '/city',
  authenticate('user'),
  validate({ body: setCitySchema }),
  asyncHandler(async (req, res) => {
    ok(res, await service.setCityOnly(req.auth!.sub, req.body.cityId));
  }),
);

addressesRouter.get(
  '/me',
  authenticate('user'),
  asyncHandler(async (req, res) => {
    ok(res, await service.getMyAddress(req.auth!.sub));
  }),
);

addressesRouter.post(
  '/documents',
  authenticate('user'),
  upload.single('document'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('Choose a document to upload.');
    const docType = (req.body.docType as string) || 'other';
    const description = (req.body.description as string)?.trim() || undefined;
    // Private: only the owner and admins see a proof, through signed links.
    const { url } = await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'address-proofs', private: true });
    const doc = await service.addVerificationDoc({
      userId: req.auth!.sub,
      docType,
      description,
      docUrl: url,
    });
    await recomputeCompletionForUser(req.auth!.sub);
    ok(res, doc, 201);
  }),
);

// ── Admin "Address Master" ───────────────────────────────────
// Deduped localities (lane1/lane2/area/suburb/city/pincode) with approval status.
// Exposes no user/building/flat data.
addressesRouter.get(
  '/admin/master',
  authenticate('admin'),
  validate({ query: listMasterSchema }),
  asyncHandler(async (req, res) => {
    const query = getValidatedQuery<{
      page: number;
      pageSize: number;
      q?: string;
      status?: string;
      cityId?: number;
    }>(req);
    const { items, meta } = await service.listMaster(query);
    paginated(res, items, meta);
  }),
);

// Create a master locality manually (admin-created → approved)
addressesRouter.post(
  '/admin/master',
  authenticate('admin'),
  validate({ body: createMasterSchema }),
  asyncHandler(async (req, res) => {
    const created = await service.createMaster(req.body, req.auth!.sub);
    await writeAudit(req.auth!.sub, 'create_address_master', 'address_master', created.id);
    ok(res, created, 201);
  }),
);

// Edit a master locality's fields
addressesRouter.patch(
  '/admin/master/:id',
  authenticate('admin'),
  validate({ body: updateMasterSchema }),
  asyncHandler(async (req, res) => {
    const updated = await service.updateMaster(Number(req.params.id), req.body);
    await writeAudit(req.auth!.sub, 'update_address_master', 'address_master', updated.id);
    ok(res, updated);
  }),
);

// Approve, reject or delete ticked localities together (BUG-110)
addressesRouter.post(
  '/admin/master/bulk',
  authenticate('admin'),
  validate({ body: bulkMasterSchema }),
  asyncHandler(async (req, res) => {
    const result = await service.bulkMaster(req.body, req.auth!.sub);
    await writeAudit(req.auth!.sub, `bulk_${req.body.action}_address_master`, 'address_master', undefined, {
      ids: req.body.ids,
      count: result.count,
    });
    ok(res, result);
  }),
);

// Delete a master locality (BUG-110)
addressesRouter.delete(
  '/admin/master/:id',
  authenticate('admin'),
  asyncHandler(async (req, res) => {
    const deleted = await service.deleteMaster(Number(req.params.id));
    await writeAudit(req.auth!.sub, 'delete_address_master', 'address_master', deleted.id);
    ok(res, deleted);
  }),
);

// Approve / reject a pending master locality
addressesRouter.patch(
  '/admin/master/:id/review',
  authenticate('admin'),
  validate({ body: reviewMasterSchema }),
  asyncHandler(async (req, res) => {
    const updated = await service.reviewMaster(Number(req.params.id), req.body.status, req.auth!.sub);
    await writeAudit(req.auth!.sub, `${req.body.status}_address_master`, 'address_master', updated.id);
    ok(res, updated);
  }),
);

// The columns the importer reads, with sample rows — shown before an upload.
addressesRouter.get(
  '/admin/import/format',
  authenticate('admin'),
  asyncHandler(async (_req, res) => {
    ok(res, service.IMPORT_FORMAT);
  }),
);

// The same format as a ready-to-fill .xlsx: the header row plus the sample rows.
addressesRouter.get(
  '/admin/import/template',
  authenticate('admin'),
  asyncHandler(async (_req, res) => {
    const headers = service.IMPORT_FORMAT.columns.map((c) => c.header);
    const sheet = XLSX.utils.json_to_sheet(service.IMPORT_FORMAT.sampleRows, { header: headers });
    sheet['!cols'] = headers.map((h) => ({ wch: Math.max(14, h.length + 2) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Localities');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="address-master-sample.xlsx"');
    res.send(buffer);
  }),
);

// Bulk import localities into the master from an Excel/CSV sheet
addressesRouter.post(
  '/admin/import',
  authenticate('admin'),
  sheetUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('Spreadsheet file is required (field "file")');
    let rows: Array<Record<string, unknown>>;
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    } catch {
      throw ApiError.badRequest('Could not parse the spreadsheet');
    }
    if (!rows.length) throw ApiError.badRequest('The sheet has no data rows under the header row');
    if (!Object.keys(rows[0]).some((k) => k.trim().toLowerCase() === 'city')) {
      throw ApiError.badRequest('No "City" column found — use the headers from the sample sheet');
    }
    const result = await service.importAddresses(rows);
    await writeAudit(req.auth!.sub, 'import_addresses', 'address', undefined, result);
    ok(res, result, 201);
  }),
);

// Per-city address-form configuration (admin)
addressesRouter.get(
  '/admin/city-fields/:cityId',
  authenticate('admin'),
  asyncHandler(async (req, res) => {
    ok(res, await service.getCityAddressFields(Number(req.params.cityId)));
  }),
);

addressesRouter.put(
  '/admin/city-fields/:cityId',
  authenticate('admin'),
  validate({ body: cityFieldsSchema }),
  asyncHandler(async (req, res) => {
    const fields = await service.saveCityAddressFields(Number(req.params.cityId), req.body.fields);
    await writeAudit(req.auth!.sub, 'save_city_address_fields', 'city', Number(req.params.cityId));
    ok(res, fields);
  }),
);

// Address-proof review queue
addressesRouter.get(
  '/admin/docs',
  authenticate('admin'),
  validate({ query: listAddressDocsSchema }),
  asyncHandler(async (req, res) => {
    const query = getValidatedQuery<{ page: number; pageSize: number; status?: string }>(req);
    const { items, meta } = await service.listAddressDocs(query);
    paginated(res, items, meta);
  }),
);

addressesRouter.patch(
  '/admin/docs/:id',
  authenticate('admin'),
  validate({ body: z.object({ status: z.enum(['approved', 'rejected']) }) }),
  asyncHandler(async (req, res) => {
    const doc = await service.reviewAddressDoc(Number(req.params.id), req.body.status, req.auth!.sub);
    // Approving a proof affects the owner's profile completeness.
    for (const p of doc.address.profiles) await recomputeCompletion(p.id);
    await writeAudit(req.auth!.sub, `${req.body.status}_address_doc`, 'address_doc', doc.id);
    ok(res, { id: doc.id, status: doc.status });
  }),
);

export default addressesRouter;
