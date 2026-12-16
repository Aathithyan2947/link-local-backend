import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok } from '../../utils/http.js';
import { ApiError } from '../../utils/ApiError.js';
import { prisma } from '../../lib/prisma.js';
import { upload } from '../../middleware/upload.js';
import { uploadMedia } from '../../lib/storage.js';
import * as service from './profiles.service.js';
import { attemptLimiter, codeRequestLimiter } from '../../lib/authLimits.js';
import {
  availabilitySchema,
  blackoutSchema,
  changePasswordSchema,
  contactSchema,
  customFieldsSchema,
  deliverySchema,
  educationSchema,
  familySchema,
  hobbySchema,
  notificationPrefsSchema,
  paymentMethodSchema,
  paymentTermsSchema,
  privacySchema,
  productSchema,
  professionSchema,
  professionsSchema,
  ratesSchema,
  reportProfileSchema,
  aboutSchema,
  serviceTypesSchema,
  updateEmailSchema,
  emailCodeSchema,
  updatePhoneSchema,
  updateProfileSchema,
  visibilitySchema,
} from './profiles.schema.js';

export const profilesRouter = Router();
const auth = authenticate('user');

profilesRouter.get('/me', auth, asyncHandler(async (req, res) => ok(res, await service.getMyProfile(req.auth!.sub))));
// "Complete your profile": the Profile tab's meter and its checklist, worked out fresh.
profilesRouter.get('/me/completion', auth, asyncHandler(async (req, res) => ok(res, await service.getMyCompletion(req.auth!.sub))));

// Resident vs Service Provider selection (after address, per PRD).
profilesRouter.patch(
  '/me/user-type',
  auth,
  validate({ body: z.object({ userType: z.enum(['resident', 'service_provider', 'business_listing']) }) }),
  asyncHandler(async (req, res) => {
    const u = await prisma.user.update({
      where: { id: req.auth!.sub },
      data: { userType: req.body.userType },
      select: { id: true, userType: true },
    });
    // A provider's checklist has more steps than a resident's.
    await service.recomputeCompletionForUser(req.auth!.sub);
    ok(res, u);
  }),
);

profilesRouter.patch(
  '/me',
  auth,
  validate({ body: updateProfileSchema }),
  asyncHandler(async (req, res) => ok(res, await service.updateProfile(req.auth!.sub, req.body))),
);

// Referral capture (at address verification): how they heard about us + who referred them.
profilesRouter.patch(
  '/me/referral',
  auth,
  validate({
    body: z.object({
      referralCode: z.string().optional(),
      referralSourceId: z.coerce.number().int().optional(),
    }),
  }),
  asyncHandler(async (req, res) => ok(res, await service.setReferral(req.auth!.sub, req.body))),
);

profilesRouter.post(
  '/me/photo',
  auth,
  upload.single('photo'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('photo file is required');
    const { url } = await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'profile-photos' });
    ok(res, await service.setPhoto(req.auth!.sub, url));
  }),
);

profilesRouter.get(
  '/me/offer-help/suggest',
  auth,
  asyncHandler(async (req, res) => ok(res, await service.suggestOfferHelp(req.auth!.sub))),
);

// A new email is confirmed with a code sent to it, then set with that code.
profilesRouter.post(
  '/me/email/code',
  auth,
  codeRequestLimiter,
  validate({ body: emailCodeSchema }),
  asyncHandler(async (req, res) => ok(res, await service.requestEmailChange(req.auth!.sub, req.body.email))),
);

profilesRouter.patch(
  '/me/email',
  auth,
  attemptLimiter,
  validate({ body: updateEmailSchema }),
  asyncHandler(async (req, res) => ok(res, await service.updateEmail(req.auth!.sub, req.body.email, req.body.code))),
);

profilesRouter.patch(
  '/me/phone',
  auth,
  validate({ body: updatePhoneSchema }),
  asyncHandler(async (req, res) => ok(res, await service.updatePhone(req.auth!.sub, req.body.mobile))),
);

profilesRouter.patch(
  '/me/password',
  auth,
  validate({ body: changePasswordSchema }),
  asyncHandler(async (req, res) =>
    ok(res, await service.changePassword(req.auth!.sub, req.body.currentPassword, req.body.newPassword)),
  ),
);

// Marks the SP as having finished the onboarding chain (final step's Confirm).
profilesRouter.post(
  '/me/onboarding-complete',
  auth,
  asyncHandler(async (req, res) => ok(res, await service.markOnboardingComplete(req.auth!.sub))),
);

// Work Gallery (photos + videos).
profilesRouter.post(
  '/me/media',
  auth,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('file is required');
    const mediaType = req.body.mediaType === 'video' ? 'video' : 'photo';
    const { url } = await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'work-gallery' });
    ok(res, await service.addMedia(req.auth!.sub, mediaType, url), 201);
  }),
);
profilesRouter.delete(
  '/me/media/:id',
  auth,
  asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileMedia', Number(req.params.id)))),
);

// Education
profilesRouter.post('/me/education', auth, validate({ body: educationSchema }), asyncHandler(async (req, res) => ok(res, await service.addEducation(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/education/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileEducation', Number(req.params.id)))));

// Profession
profilesRouter.post('/me/professions', auth, validate({ body: professionSchema }), asyncHandler(async (req, res) => ok(res, await service.addProfession(req.auth!.sub, req.body), 201)));
// Replace-all, for callers that own the whole set (the SP wizard) — see setProfessions.
// About Me + education + profession saved together from the profile's single About editor.
profilesRouter.put('/me/about', auth, validate({ body: aboutSchema }), asyncHandler(async (req, res) => ok(res, await service.setAbout(req.auth!.sub, req.body))));
profilesRouter.put('/me/professions', auth, validate({ body: professionsSchema }), asyncHandler(async (req, res) => ok(res, await service.setProfessions(req.auth!.sub, req.body))));
profilesRouter.delete('/me/professions/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileProfession', Number(req.params.id)))));

// Hobbies
profilesRouter.post('/me/hobbies', auth, validate({ body: hobbySchema }), asyncHandler(async (req, res) => ok(res, await service.addHobby(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/hobbies/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileHobby', Number(req.params.id)))));

// Family
profilesRouter.post('/me/family', auth, validate({ body: familySchema }), asyncHandler(async (req, res) => ok(res, await service.addFamily(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/family/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileFamily', Number(req.params.id)))));

// Pets (optional photo upload)
profilesRouter.post(
  '/me/pets',
  auth,
  upload.single('photo'),
  asyncHandler(async (req, res) => {
    const body = req.body as Record<string, string>;
    const photoUrl = req.file
      ? (await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'pet-photos' })).url
      : body.photoUrl;
    ok(
      res,
      await service.addPet(req.auth!.sub, {
        name: body.name,
        type: body.type,
        breed: body.breed,
        age: body.age ? Number(body.age) : undefined,
        photoUrl,
      }),
      201,
    );
  }),
);
profilesRouter.delete('/me/pets/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profilePet', Number(req.params.id)))));

// Contacts
profilesRouter.post('/me/contacts', auth, validate({ body: contactSchema }), asyncHandler(async (req, res) => ok(res, await service.addContact(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/contacts/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'profileContactDetail', Number(req.params.id)))));

// Service types (SP)
profilesRouter.post('/me/service-types', auth, validate({ body: serviceTypesSchema }), asyncHandler(async (req, res) => ok(res, await service.setServiceTypes(req.auth!.sub, req.body))));

// Dynamic subcategory fields (SP) — incl. file uploads like menu/rate cards.
// Just the SP's menu/booking flags — without loading the whole profile, which /me does.
profilesRouter.get('/me/features', auth, asyncHandler(async (req, res) => ok(res, await service.getMyProviderFeatures(req.auth!.sub))));
profilesRouter.get('/me/custom-fields', auth, asyncHandler(async (req, res) => ok(res, await service.getMyCustomFields(req.auth!.sub))));
profilesRouter.put('/me/custom-fields', auth, validate({ body: customFieldsSchema }), asyncHandler(async (req, res) => ok(res, await service.saveCustomFields(req.auth!.sub, req.body.values))));
profilesRouter.post(
  '/me/custom-fields/upload',
  auth,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('file is required');
    const { url } = await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'custom-fields' });
    ok(res, { url }, 201);
  }),
);

// Products (SP)
profilesRouter.get('/me/products', auth, asyncHandler(async (req, res) => ok(res, await service.listMyProducts(req.auth!.sub))));
// Labels the SP already used elsewhere — suggestions for the add-product customization editor.
profilesRouter.get('/me/product-customizations', auth, asyncHandler(async (req, res) => ok(res, await service.myCustomizationLabels(req.auth!.sub))));
profilesRouter.post('/me/products', auth, validate({ body: productSchema }), asyncHandler(async (req, res) => ok(res, await service.addProduct(req.auth!.sub, req.body), 201)));
profilesRouter.patch('/me/products/:id', auth, validate({ body: productSchema.partial() }), asyncHandler(async (req, res) => ok(res, await service.updateProduct(req.auth!.sub, Number(req.params.id), req.body))));
profilesRouter.delete('/me/products/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'spProduct', Number(req.params.id)))));

// Service charges / rates (service SP)
profilesRouter.get('/me/rates', auth, asyncHandler(async (req, res) => ok(res, await service.getMyRates(req.auth!.sub))));
profilesRouter.put('/me/rates', auth, validate({ body: ratesSchema }), asyncHandler(async (req, res) => ok(res, await service.setRates(req.auth!.sub, req.body))));

// Availability (weekly template) + blackout dates (SP)
profilesRouter.get('/me/availability', auth, asyncHandler(async (req, res) => ok(res, await service.getMyAvailability(req.auth!.sub))));
profilesRouter.put('/me/availability', auth, validate({ body: availabilitySchema }), asyncHandler(async (req, res) => ok(res, await service.setAvailability(req.auth!.sub, req.body))));
profilesRouter.get('/me/availability/blackouts', auth, asyncHandler(async (req, res) => ok(res, await service.listBlackouts(req.auth!.sub))));
profilesRouter.post('/me/availability/blackouts', auth, validate({ body: blackoutSchema }), asyncHandler(async (req, res) => ok(res, await service.addBlackout(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/availability/blackouts/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteBlackout(req.auth!.sub, Number(req.params.id)))));

// Delivery + payment (SP)
profilesRouter.put('/me/delivery', auth, validate({ body: deliverySchema }), asyncHandler(async (req, res) => ok(res, await service.setDelivery(req.auth!.sub, req.body))));
profilesRouter.put('/me/payment-terms', auth, validate({ body: paymentTermsSchema }), asyncHandler(async (req, res) => ok(res, await service.setPaymentTerms(req.auth!.sub, req.body))));
profilesRouter.post('/me/payment-methods', auth, validate({ body: paymentMethodSchema }), asyncHandler(async (req, res) => ok(res, await service.addPaymentMethod(req.auth!.sub, req.body), 201)));
profilesRouter.delete('/me/payment-methods/:id', auth, asyncHandler(async (req, res) => ok(res, await service.deleteChild(req.auth!.sub, 'spPaymentMethod', Number(req.params.id)))));

// Privacy settings (SP)
profilesRouter.get('/me/privacy', auth, asyncHandler(async (req, res) => ok(res, await service.getMyPrivacy(req.auth!.sub))));
profilesRouter.put('/me/privacy', auth, validate({ body: privacySchema }), asyncHandler(async (req, res) => ok(res, await service.setMyPrivacy(req.auth!.sub, req.body))));

// Profile / Contact Details visibility (all members)
profilesRouter.get('/me/visibility', auth, asyncHandler(async (req, res) => ok(res, await service.getMyVisibility(req.auth!.sub))));
profilesRouter.put('/me/visibility', auth, validate({ body: visibilitySchema }), asyncHandler(async (req, res) => ok(res, await service.setMyVisibility(req.auth!.sub, req.body))));

// Notifications & Alerts prefs
profilesRouter.get('/me/notification-prefs', auth, asyncHandler(async (req, res) => ok(res, await service.getMyNotificationPrefs(req.auth!.sub))));
profilesRouter.put('/me/notification-prefs', auth, validate({ body: notificationPrefsSchema }), asyncHandler(async (req, res) => ok(res, await service.setMyNotificationPrefs(req.auth!.sub, req.body))));

profilesRouter.post(
  '/:id/share',
  auth,
  asyncHandler(async (req, res) => ok(res, await service.shareProfile(req.auth!.sub, Number(req.params.id), req.body?.channel), 201)),
);

profilesRouter.post(
  '/:id/report',
  auth,
  validate({ body: reportProfileSchema }),
  asyncHandler(async (req, res) => ok(res, await service.reportProfile(req.auth!.sub, Number(req.params.id), req.body), 201)),
);

// Public profile view (any member). Declared last so it never shadows /me/*.
profilesRouter.get('/:id', auth, asyncHandler(async (req, res) => ok(res, await service.getPublicProfile(Number(req.params.id), req.auth!.sub))));
