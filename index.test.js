const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const test = require('node:test');
const {
  activeSessionQuery,
  acceptedBookingAtTimeQuery,
  addApprovedSalonRatings,
  applyDirectSalonContent,
  applyPendingContent,
  buildContentDraft,
  buildGeoLocation,
  buildMerchantSalonPayload,
  buildPublicSalonDetail,
  buildPublicStaffSummary,
  buildStaffPayload,
  buildMerchantBookingScope,
  campaignPayload,
  couponPayload,
  couponDiscountForOrder,
  couponStatus,
  clearPublicSalonDetailCache,
  createClientUserWithSignupCoupons,
  createSession,
  ensureSalonForMerchant,
  getNearbySalons,
  generateSlotsForStaffAndDate,
  getApprovedReviewsByStaffIds,
  getApprovedRatingSummariesByStaffIds,
  getApprovedReviewTagCountsByStaffIds,
  getCoordinates,
  generateSlotsForNoPreferenceAndDate,
  hashPassword,
  hasReviewableContentChanges,
  INPUT_LIMITS,
  isSalonClosedOnDate,
  isSameDayBookingBlocked,
  isStaffUnavailable,
  logoutSession,
  normalizeBooking,
  normalizeMerchantBooking,
  normalizeClosedDates,
  normalizeServiceTagIds,
  normalizeAdLink,
  normalizePagination,
  normalizeRadiusKm,
  normalizeSalonTags,
  parseMerchantRescheduleTime,
  readFavoriteSalonIds,
  readFavoriteSalons,
  server,
  socketCanReceiveBooking,
  stripSensitiveSalonFields,
  verifyPassword,
  validateCampaignInput,
  validateSalonStaffIds,
} = require('./index');
const { issueSignupCoupons } = require('./src/coupons');
const {
  isAllowedOrigin,
  ossBucket,
  ossPublicBaseUrl,
  ossRegion,
  resolveTrustProxyHops,
} = require('./src/config');
const { publicImageUrl } = require('./src/images');
const {
  Booking,
  ClientUser,
  CouponCampaign,
  FavoriteSalon,
  MerchantUser,
  Salon,
  SlotOccupancy,
  StaffProfile,
  StaffRatingSummary,
} = require('./src/models');
const { refreshStaffRatingSummaries } = require('./src/services/staff-ratings');

// Public ratings are read from stored stylist totals: StaffRatingSummary.find(...).select(...).lean().
const stubStoredRatings = (rows) => {
  const original = StaffRatingSummary.find;
  const queries = [];
  StaffRatingSummary.find = (filter) => {
    queries.push(filter);
    const chain = { select() { return chain; }, lean: async () => rows };
    return chain;
  };
  return Object.assign(() => { StaffRatingSummary.find = original; }, { queries });
};
// A salon's review page query that finds no reviews.
const emptyReviewQuery = () => {
  const chain = {
    sort: () => chain, skip: () => chain, limit: () => chain, select: () => chain, maxTimeMS: () => chain,
    lean: async () => [],
  };
  return chain;
};
const registerAdminRoutes = require('./src/routes/admin');
const registerAuthEntryRoutes = require('./src/routes/auth-entry');
const registerClientBookingRoutes = require('./src/routes/client-bookings');
const registerClientRoutes = require('./src/routes/client');
const registerMerchantRoutes = require('./src/routes/merchant');
const registerPublicRoutes = require('./src/routes/public');
const bookingDomain = require('./src/services/booking');
const salonDomain = require('./src/services/salon');
const { bookingPatch, serviceForMigration } = require('./scripts/migrate-booking-domain');
const { staffForMigration } = require('./scripts/migrate-staff-role-ids');

test('public image URLs use the custom OSS domain', () => {
  assert.equal(
    publicImageUrl(`https://${ossBucket}.${ossRegion}.aliyuncs.com/uploads/image.jpg`),
    `${ossPublicBaseUrl}/uploads/image.jpg`,
  );
  assert.equal(
    publicImageUrl('https://oss.hothaircc.cn/uploads/legacy.jpg'),
    `${ossPublicBaseUrl}/uploads/legacy.jpg`,
  );
  assert.equal(
    publicImageUrl('https://hothairapp.oss-cn-beijing.aliyuncs.com/uploads/legacy-endpoint.jpg'),
    `${ossPublicBaseUrl}/uploads/legacy-endpoint.jpg`,
  );
  assert.equal(
    publicImageUrl('https://oss.hothaircc.cn/merchant-app/index.html'),
    'https://oss.hothaircc.cn/merchant-app/index.html',
  );
});

test('salon tags are trimmed, deduplicated and capped for homepage cards', () => {
  assert.deepEqual(
    normalizeSalonTags([' 人气店铺 ', '好评No.1', '人气店铺', '回头客No.1', '新客优选', '附近热门', '不应保留']),
    ['人气店铺', '好评No.1', '回头客No.1', '新客优选', '附近热门'],
  );

  const salon = new Salon({ id: 'tagged-salon', tags: ['人气店铺', '好评No.1'] });
  assert.deepEqual(salon.toObject().tags, ['人气店铺', '好评No.1']);
});

test('admin merchant updates persist selected tags on the real salon document', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method,
    (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  const salon = new Salon({ id: 'salon-tags-route', tags: [] });
  const user = new MerchantUser({
    id: 'merchant-tags-route',
    username: 'tag-editor',
    displayName: '标签测试',
    salonId: salon.id,
    passwordHash: 'hash',
    passwordSalt: 'salt',
  });
  let salonSaved = false;
  salon.save = async () => { salonSaved = true; return salon; };
  user.save = async () => user;

  registerAdminRoutes(app, {
    rateLimits: { upload: [] },
    MerchantUser: { findOne: async () => user },
    Salon: { findOne: async () => salon },
    normalizeDeposit: value => Number(value),
    normalizeSalonTags,
    ensureSalonForMerchant: async () => salon,
    buildMerchantUserPayload: value => ({ id: value.id }),
    hashPassword: async () => ({ salt: 'salt', hash: 'hash' }),
    revokeSessionHash: async () => {},
    clearPublicSalonDetailCache: () => {},
  });

  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };
  await routes.get('patch:/api/admin/merchants/:id')({
    params: { id: user.id },
    body: {
      username: user.username,
      displayName: user.displayName,
      salonId: salon.id,
      deposit: '100',
      tags: ['人气店铺', '好评No.1'],
    },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(salonSaved, true);
  assert.deepEqual(salon.toObject().tags, ['人气店铺', '好评No.1']);
});

test('merchant publishing can temporarily skip qualification without removing the original guard', async () => {
  const salon = new Salon({
    id: 'salon-publish-without-qualification',
    publishStatus: 'offline',
    licenseStatus: 'unsubmitted',
    contentReviewStatus: 'approved',
  });
  let saveCount = 0;
  salon.save = async () => { saveCount += 1; return salon; };
  const user = { id: 'merchant-publish', salonId: salon.id };

  const publish = async (requireQualificationForPublishing) => {
    const routes = new Map();
    const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
      method,
      (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
    ]));
    registerAdminRoutes(app, {
      MerchantUser: { findOne: () => ({ lean: async () => user }) },
      Salon: { findOne: async () => salon },
      buildAdminMerchantPayload: async () => ({ publishStatus: salon.publishStatus }),
      requireQualificationForPublishing,
      rateLimits: { upload: [] },
    });
    const response = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return body; },
    };
    await routes.get('patch:/api/admin/merchants/:id/publish')({
      params: { id: user.id },
      body: { action: 'online' },
    }, response);
    return response;
  };

  const relaxed = await publish(false);
  assert.equal(relaxed.statusCode, 200);
  assert.equal(salon.publishStatus, 'online');
  assert.equal(saveCount, 1);

  salon.publishStatus = 'offline';
  salon.contentReviewStatus = 'pending';
  const contentPending = await publish(false);
  assert.equal(contentPending.statusCode, 409);
  assert.equal(contentPending.body.message, '店铺内容审核通过后才能上架');
  assert.equal(saveCount, 1);

  salon.contentReviewStatus = 'approved';
  const restored = await publish(true);
  assert.equal(restored.statusCode, 409);
  assert.equal(restored.body.message, '营业执照审核通过后才能上架');
  assert.equal(salon.publishStatus, 'offline');
  assert.equal(saveCount, 1);
});

const collectRoutePaths = (register, context = {}) => {
  const paths = [];
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method,
    path => paths.push(path),
  ]));
  app.use = () => {};
  register(app, {
    rateLimits: new Proxy({}, { get: () => [] }),
    ...context,
  });
  return paths;
};

test('route modules stay inside their trust boundaries', () => {
  const authEntry = collectRoutePaths(registerAuthEntryRoutes);
  const client = collectRoutePaths(registerClientRoutes);
  const clientBookings = collectRoutePaths(registerClientBookingRoutes);
  const merchant = collectRoutePaths(registerMerchantRoutes);
  const admin = collectRoutePaths(registerAdminRoutes);
  const publicPaths = collectRoutePaths(registerPublicRoutes);

  assert.deepEqual(authEntry.sort(), [
    '/api/admin/auth/login',
    '/api/auth/wechat/phone',
    '/api/merchant/auth/login',
  ]);
  assert.ok(client.every(path => /^\/api\/(auth|favorites|support-messages|uploads)/.test(path)));
  assert.ok(clientBookings.every(path => path.startsWith('/api/bookings')));
  assert.ok(merchant.every(path => path.startsWith('/api/merchant')));
  assert.ok(admin.every(path => path.startsWith('/api/admin')));
  assert.ok(publicPaths.every(path => /^\/api\/(ad|coupon-campaign|salons|staff|service-area$)/.test(path)));
  assert.ok(publicPaths.some(path => path === '/api/coupon-campaign'));
  assert.ok(publicPaths.some(path => path === '/api/salons'));
  assert.ok(publicPaths.some(path => path === '/api/staff/:id/slots'));
});

test('booking domain stores fen, minutes and an explicit Shanghai timezone', () => {
  const service = salonDomain.serviceForStorage({
    id: 'service-1',
    name: '剪发',
    priceFen: 8850,
    durationMinutes: 45,
  });
  assert.equal(service.priceFen, 8850);
  assert.equal(service.durationMinutes, 45);
  assert.equal(Object.hasOwn(service, 'price'), false);
  const servicePayload = salonDomain.servicePayload(service);
  assert.equal(Object.hasOwn(servicePayload, 'price'), false);
  assert.equal(Object.hasOwn(servicePayload, 'duration'), false);
  assert.equal(servicePayload.promotionEnabled, false);
  const staffPayload = salonDomain.staffPayload({
    id: 'staff-1',
    extraServiceFeeFen: 20000,
  });
  assert.equal(staffPayload.extraServiceFeeFen, 20000);
  assert.equal(Object.hasOwn(staffPayload, 'extraServiceFee'), false);
  assert.equal(bookingDomain.slotStartTime('2030-01-02', '10:30'), '2030-01-02T10:30:00+08:00');
  assert.equal(
    bookingDomain.parseBookingTime('2030-01-02T10:30:00').toISOString(),
    '2030-01-02T02:30:00.000Z',
  );
  assert.equal(bookingDomain.localBookingDateKey('2030-01-02T16:30:00Z'), '2030-01-03');

  const normalized = bookingDomain.normalizeBookingPayload({
    status: 'completed',
    serviceBasePrice: 80,
    serviceDuration: '60分钟',
    payableAmountFen: 0,
  });
  assert.equal(normalized.servicePriceFen, 8000);
  assert.equal(normalized.serviceDurationMinutes, 60);
  assert.equal(normalized.payableAmountFen, 0);
  assert.equal(normalized.timeZone, 'Asia/Shanghai');
});

test('service promotion is opt-in and old clients preserve its approved value', () => {
  const previous = {
    id: 'service-promotion',
    name: '男士精剪',
    promotionEnabled: true,
    tagIds: ['men'],
    priceFen: 8800,
    durationMinutes: 45,
  };
  assert.equal(
    salonDomain.serviceForStorage({ ...previous, promotionEnabled: undefined }, previous.id, previous).promotionEnabled,
    true,
  );
  assert.equal(
    salonDomain.serviceForStorage({ ...previous, promotionEnabled: false }, previous.id, previous).promotionEnabled,
    false,
  );
});

test('enabling promotion creates a separate pending promotion review', async () => {
  const salon = new Salon({
    id: 'promotion-review',
    services: [{
      id: 'service-1',
      name: '精剪',
      promotionEnabled: false,
      tagIds: ['women'],
      priceFen: 8800,
      durationMinutes: 45,
      imageUrls: ['cut.jpg'],
    }],
  });
  const liveBefore = { services: salon.services.map(service => service.toObject()), staff: [] };
  const payload = {
    services: [{ ...liveBefore.services[0], promotionEnabled: true, tagIds: ['men'] }],
  };
  const draft = await buildContentDraft(salon, payload, liveBefore);

  await applyDirectSalonContent(salon, payload);
  const liveAfter = { services: salon.services.map(service => service.toObject()), staff: [] };

  assert.equal(liveAfter.services[0].promotionEnabled, false);
  assert.equal(liveAfter.services[0].promotionReviewStatus, 'pending');
  assert.deepEqual([...liveAfter.services[0].tagIds], ['men']);
  assert.equal(draft.services[0].promotionEnabled, true);
  assert.deepEqual(draft.services[0].tagIds, ['men']);
  assert.equal(hasReviewableContentChanges(liveAfter, draft), false);
});

test('a new promoted service enters promotion review only after content approval', async () => {
  const salon = new Salon({
    id: 'new-service-promotion-review',
    pendingContent: {
      services: [{
        id: 'S1',
        name: '女士精剪',
        promotionEnabled: true,
        tagIds: ['women'],
        priceFen: 8800,
        durationMinutes: 45,
        imageUrls: ['cut.jpg'],
      }],
    },
  });

  await applyPendingContent(salon);

  assert.equal(salon.services[0].promotionEnabled, false);
  assert.equal(salon.services[0].promotionReviewStatus, 'pending');
});

test('booking migration derives canonical booking fields', () => {
  assert.deepEqual(bookingPatch({
    servicePrice: '¥68',
    serviceDuration: '30分钟',
    staffExtraServiceFee: 20,
    totalPrice: 88,
    couponDiscountFen: 1000,
  }), {
    servicePriceFen: 6800,
    serviceDurationMinutes: 30,
    staffExtraServiceFeeFen: 2000,
    originalAmountFen: 8800,
    payableAmountFen: 7800,
    timeZone: 'Asia/Shanghai',
  });
  assert.deepEqual(serviceForMigration({
    id: 'service-1',
    name: '剪发',
    tags: ['洗剪吹'],
    price: '¥68',
    durationMinutes: 30,
  }), {
    id: 'service-1',
    name: '剪发',
    staffSelectionDisabled: false,
    staffSelectionRestricted: false,
    selectableStaffIds: [],
    promotionEnabled: false,
    promotionReviewStatus: 'unsubmitted',
    promotionRejectReason: '',
    promotionReviewedAt: undefined,
    tags: ['洗剪吹'],
    tagIds: ['wash_cut_blow'],
    priceFen: 6800,
    originalPriceFen: undefined,
    discountTenths: undefined,
    durationMinutes: 30,
    note: '',
    imageUrl: '',
    imageUrls: [],
  });
  assert.deepEqual(staffForMigration({
    id: 'staff-1',
    name: '理发师',
    role: '资深设计师',
    experience: '8年',
    extraServiceFeeFen: 2000,
  }), {
    id: 'staff-1',
    name: '理发师',
    roleId: 'senior_designer',
    experience: '8年',
    extraServiceFeeFen: 2000,
    imageUrl: undefined,
    bio: undefined,
    weeklyClosedDays: undefined,
    unavailableSlots: undefined,
  });
});

test('service, review, complaint and pending content use child schemas instead of Mixed', async () => {
  assert.ok(Salon.schema.path('services').schema);
  assert.ok(Salon.schema.path('pendingContent').schema);
  assert.equal(Salon.schema.path('contentSubmittedAt').instance, 'Date');
  assert.equal(Salon.schema.path('afterSalesPolicyIds').instance, 'Array');
  assert.equal(Salon.schema.path('pendingContent').schema.path('afterSalesPolicyIds').instance, 'Array');
  assert.ok(Booking.schema.path('review').schema);
  assert.ok(Booking.schema.path('complaint').schema);
  assert.equal(Salon.schema.path('services').schema.path('priceFen').instance, 'Number');
  assert.equal(Salon.schema.path('services').schema.path('priceFen').isRequired, true);
  assert.equal(Salon.schema.path('services').schema.path('tagIds').instance, 'Array');
  assert.equal(Salon.schema.path('services').schema.path('tags').instance, 'Array');
  assert.equal(Salon.schema.path('services').schema.path('price'), undefined);
  assert.equal(Salon.schema.path('services').schema.path('duration'), undefined);
  assert.equal(Salon.schema.path('services').schema.path('durationMinutes').isRequired, true);
  assert.equal(StaffProfile.schema.path('extraServiceFee'), undefined);
  assert.equal(StaffProfile.schema.path('extraServiceFeeFen').isRequired, true);
  assert.equal(StaffProfile.schema.path('role'), undefined);
  assert.equal(StaffProfile.schema.path('roleId').isRequired, true);
  assert.equal(StaffProfile.schema.path('weeklyClosedDays').instance, 'Array');
  assert.equal(Booking.schema.path('serviceDurationMinutes').instance, 'Number');

  const invalid = new Booking({
    id: 'booking-invalid-domain',
    serviceId: 'service-1',
    servicePriceFen: 10.5,
    serviceDurationMinutes: 30.5,
    startTime: new Date('2030-01-02T02:30:00Z'),
  });
  await assert.rejects(invalid.validate(), (error) => {
    assert.ok(error.errors.servicePriceFen);
    assert.ok(error.errors.serviceDurationMinutes);
    return true;
  });
});

test('getCoordinates accepts common location shapes', () => {
  assert.deepEqual(getCoordinates('121.4737,31.2304'), { latitude: 31.2304, longitude: 121.4737 });
  assert.deepEqual(getCoordinates({ lat: '31.2304', lng: '121.4737' }), { latitude: 31.2304, longitude: 121.4737 });
  assert.deepEqual(getCoordinates({ coordinates: [121.4737, 31.2304] }), { latitude: 31.2304, longitude: 121.4737 });
  assert.equal(getCoordinates({ latitude: 91, longitude: 121.4737 }), null);
  assert.equal(getCoordinates({ latitude: 31.2304, longitude: -181 }), null);
});

test('public salon details share a bounded short-lived cache entry', async () => {
  clearPublicSalonDetailCache();
  let builds = 0;
  const salon = { id: 'salon-cache', updatedAt: new Date('2030-01-01T00:00:00Z') };
  const builder = async () => ({ build: ++builds });

  const [first, second] = await Promise.all([
    buildPublicSalonDetail(salon, builder, 1000),
    buildPublicSalonDetail(salon, builder, 1000),
  ]);
  assert.deepEqual(first, { build: 1 });
  assert.deepEqual(second, { build: 1 });
  assert.equal(builds, 1);

  assert.deepEqual(await buildPublicSalonDetail(salon, builder, 16_001), { build: 2 });
  clearPublicSalonDetailCache();
});

test('public salon details expose weekly closures and fold them into closedDates', async () => {
  clearPublicSalonDetailCache();
  const now = Date.parse('2026-07-20T01:00:00Z');
  const result = await buildPublicSalonDetail(
    {
      id: 'salon-weekly-closures',
      updatedAt: new Date('2026-07-19T00:00:00Z'),
      closedDates: ['2026-07-25'],
      weeklyClosedDays: [1, 3],
      afterSalesPolicyIds: ['haircut_7_day_adjustment'],
    },
    async salon => salon,
    now,
  );

  assert.deepEqual(result.weeklyClosedDays, [1, 3]);
  assert.deepEqual(result.afterSalesPolicyIds, ['haircut_7_day_adjustment']);
  assert.deepEqual(result.closedDates.slice(0, 3), ['2026-07-20', '2026-07-22', '2026-07-25']);
  clearPublicSalonDetailCache();
});

test('public staff summaries expose rating totals without review text or legacy profile fields', () => {
  const summary = buildPublicStaffSummary({
    id: 'staff-1',
    roleId: 'technical_director',
    role: '不应返回的旧字段',
    reviews: [{ rating: 1 }],
    rating: 1,
  }, { rating: 4.5, reviewCount: 12, ratingTotal: 54, techniqueRating: 3 });
  assert.equal('reviews' in summary, false);
  assert.equal(summary.rating, 3);
  assert.equal(summary.reviewCount, 12);
  assert.equal(summary.roleId, 'technical_director');
  assert.equal('role' in summary, false);
  assert.deepEqual(
    [buildPublicStaffSummary({ id: 'staff-2' }).rating, buildPublicStaffSummary({ id: 'staff-2' }).reviewCount],
    [null, 0],
  );
});

test('public staff payloads use supplied booking reviews and ignore legacy profile reviews', () => {
  const reviews = Array.from({ length: 205 }, (_, index) => ({
    id: `review-${index}`,
    rating: 5,
    ratings: { environment: 5, technique: 3, service: 5, price: 5 },
    reviewStatus: 'approved',
  }));
  const payload = buildStaffPayload({
    id: 'staff-1',
    roleId: 'technical_director',
    role: '不应返回的旧字段',
    reviews: [{ rating: 1 }],
  }, reviews);
  assert.equal(payload.reviews.length, 50);
  assert.equal(payload.rating, 3);
  assert.equal(payload.reviewCount, 205);
  assert.equal(payload.roleId, 'technical_director');
  assert.equal('role' in payload, false);
});

test('public staff payloads do not invent a rating when there are no approved reviews', () => {
  const payload = buildStaffPayload({ id: 'staff-without-reviews' }, []);
  assert.equal(payload.rating, null);
  assert.equal(payload.reviewCount, 0);
});

test('staff scores ignore unapproved reviews and missing technique scores without discarding review counts', () => {
  const review = (technique, reviewStatus = 'approved') => ({
    reviewStatus, rating: 4.5, ratings: { technique },
    pendingEdit: { ratings: { technique: 1 }, reviewStatus: 'pending' },
  });
  const reviews = [review(3), review(4), review(undefined), review(1, 'pending'), review(1, 'rejected')];
  const payload = buildStaffPayload({ id: 'staff' }, reviews);
  assert.equal(payload.rating, 3.5);
  assert.equal(payload.reviewCount, 3);
  assert.equal(buildStaffPayload({ id: 'staff' }, [review(undefined)]).rating, null);
});

test('rating summaries round averages to two decimal places', () => {
  assert.equal(salonDomain.ratingSummary(3, 14).rating, 4.67);
  assert.equal(salonDomain.ratingSummary(3, 13).rating, 4.33);
  assert.equal(salonDomain.ratingSummary(2, 9).rating, 4.5);
  assert.equal(salonDomain.ratingSummary(8, 33).rating, 4.13);
  assert.equal(salonDomain.ratingSummary(200, 829).rating, 4.15);
  assert.equal(salonDomain.ratingSummary(0, 0).rating, null);
});

test('stored stylist review statistics are recomputed from every approved review and never replaced by an older snapshot', async () => {
  const originalAggregate = Booking.aggregate;
  const originalUpdateOne = StaffRatingSummary.updateOne;
  let pipeline;
  const writes = [];
  Booking.aggregate = async (value) => {
    pipeline = value;
    return [{
      ratings: [{ _id: 'staff-1', reviewCount: 2, ratingTotal: 9, techniqueCount: 2, techniqueTotal: 7,
        negativeCount: 0, neutralCount: 1, photoCount: 1 }],
      tags: [
        { _id: { staffId: 'staff-1', name: '服务周到' }, count: 2 },
        { _id: { staffId: 'staff-1', name: '善于沟通' }, count: 1 },
      ],
    }];
  };
  StaffRatingSummary.updateOne = async (filter, update, options) => {
    writes.push({ filter, update, options });
    if (filter.staffId === 'staff-2') throw Object.assign(new Error('duplicate key'), { code: 11000 });
  };
  try {
    await refreshStaffRatingSummaries(['staff-1', 'staff-2', 'staff-1', '']);
    assert.deepEqual(pipeline[0], { $match: { staffId: { $in: ['staff-1', 'staff-2'] }, 'review.reviewStatus': 'approved' } });
    // Ratings and list counts only use valid scores; tag counts use every approved review.
    assert.deepEqual(pipeline[1].$facet.ratings[0], { $match: { 'review.rating': { $gte: 1, $lte: 5 } } });
    assert.equal(pipeline[1].$facet.tags[0].$unwind, '$review.tags');
    assert.equal(writes.length, 2);
    const [first, second] = writes;
    assert.equal(first.options.upsert, true);
    assert.ok(first.filter.computedAt.$lt instanceof Date);
    assert.equal(first.update.$set.computedAt, first.filter.computedAt.$lt);
    assert.deepEqual({ ...first.update.$set, computedAt: undefined }, {
      reviewCount: 2, ratingTotal: 9, techniqueCount: 2, techniqueTotal: 7,
      negativeCount: 0, neutralCount: 1, photoCount: 1,
      tagCounts: [{ name: '善于沟通', count: 1 }, { name: '服务周到', count: 2 }],
      computedAt: undefined,
    });
    // A stylist without approved reviews is reset to zero; a duplicate key means a newer refresh already won.
    assert.deepEqual({ ...second.update.$set, computedAt: undefined }, {
      reviewCount: 0, ratingTotal: 0, techniqueCount: 0, techniqueTotal: 0,
      negativeCount: 0, neutralCount: 0, photoCount: 0, tagCounts: [], computedAt: undefined,
    });
    StaffRatingSummary.updateOne = async () => { throw new Error('connection lost'); };
    await assert.rejects(refreshStaffRatingSummaries(['staff-1']), /connection lost/);
  } finally {
    Booking.aggregate = originalAggregate;
    StaffRatingSummary.updateOne = originalUpdateOne;
  }
});


test('rating summaries are read from stored stylist totals', async () => {
  const restore = stubStoredRatings([
    { staffId: 'staff-1', reviewCount: 2, ratingTotal: 9, techniqueCount: 2, techniqueTotal: 7 },
    { staffId: 'staff-2', reviewCount: 1, ratingTotal: 3, techniqueCount: 0, techniqueTotal: 0 },
    { staffId: 'staff-3', reviewCount: 0, ratingTotal: 0, techniqueCount: 0, techniqueTotal: 0 },
  ]);
  try {
    const summaries = await getApprovedRatingSummariesByStaffIds(['staff-1', 'staff-2', 'staff-1', 'staff-3']);
    assert.deepEqual(restore.queries, [{ staffId: { $in: ['staff-1', 'staff-2', 'staff-3'] } }]);
    assert.deepEqual(summaries, {
      'staff-1': { rating: 4.5, reviewCount: 2, ratingTotal: 9, techniqueRating: 3.5 },
      'staff-2': { rating: 3, reviewCount: 1, ratingTotal: 3, techniqueRating: null },
    });
    assert.deepEqual(await getApprovedRatingSummariesByStaffIds([]), {});
    assert.equal(restore.queries.length, 1);
  } finally {
    restore();
  }
});


test('review tag counts sum stored stylist statistics and keep the configured display order', async () => {
  const restore = stubStoredRatings([
    { staffId: 'staff-1', reviewCount: 3, tagCounts: [{ name: '善于沟通', count: 2 }, { name: '服务周到', count: 2 }, { name: '好沟通', count: 1 }] },
    { staffId: 'staff-2', reviewCount: 2, tagCounts: [{ name: '接待热情', count: 4 }, { name: '善于沟通', count: 1 }, { name: '守时商家', count: 2 }] },
  ]);
  try {
    const tags = await getApprovedReviewTagCountsByStaffIds(['staff-1', 'staff-2', 'staff-1']);
    assert.deepEqual(restore.queries, [{ staffId: { $in: ['staff-1', 'staff-2'] } }]);
    assert.deepEqual(tags, [
      { name: '善于沟通', count: 3 },
      { name: '服务周到', count: 2 },
      { name: '接待热情', count: 4 },
      { name: '守时商家', count: 2 },
      { name: '好沟通', count: 1 },
    ]);
  } finally {
    restore();
  }
});


test('salon rating summaries expose an explicit unrated state', async () => {
  const originalAggregate = Booking.aggregate;
  Booking.aggregate = async () => [];
  const restoreRatings = stubStoredRatings([]);

  try {
    const [salon] = await addApprovedSalonRatings([{
      id: 'salon-without-reviews',
      staffIds: ['staff-without-reviews'],
    }]);
    assert.equal(salon.rating, null);
    assert.equal(salon.reviewCount, 0);
  } finally {
    Booking.aggregate = originalAggregate;
    restoreRatings();
  }
});

test('public reviews include the current approved customer avatar', async () => {
  const originalBookingFind = Booking.find;
  const originalClientUserFind = ClientUser.find;
  const bookingCursor = {
    select() { return bookingCursor; },
    sort() { return bookingCursor; },
    limit() { return bookingCursor; },
    async lean() {
      return [{
        id: 'booking-1',
        userId: 'user-customer-1',
        staffId: 'staff-1',
        review: { id: 'review-1', rating: 5, reviewStatus: 'approved' },
      }];
    },
  };
  const userCursor = {
    select() { return userCursor; },
    async lean() {
      return [{
        id: 'customer-1',
        avatarUrl: 'https://hothairapp.oss-cn-beijing.aliyuncs.com/uploads/avatar.jpg',
      }];
    },
  };
  Booking.find = () => bookingCursor;
  ClientUser.find = () => userCursor;

  try {
    const reviews = await getApprovedReviewsByStaffIds(['staff-1']);
    assert.equal(reviews[0].avatarUrl, `${ossPublicBaseUrl}/uploads/avatar.jpg`);
  } finally {
    Booking.find = originalBookingFind;
    ClientUser.find = originalClientUserFind;
  }
});

test('health, readiness and centralized auth boundaries work without database access', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const [health, ready, client, merchant, admin] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/ready`),
      fetch(`${baseUrl}/api/auth/me`),
      fetch(`${baseUrl}/api/merchant/auth/me`),
      fetch(`${baseUrl}/api/admin/auth/me`),
    ]);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    assert.equal(ready.status, 503);
    assert.equal((await ready.json()).mongodb, 'down');
    assert.equal(client.status, 401);
    assert.equal(merchant.status, 401);
    assert.equal(admin.status, 401);

    const emptyLogin = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
    const adminUpload = await fetch(`${baseUrl}/api/admin/uploads/sign`, emptyLogin);
    assert.equal(adminUpload.status, 401);
    const [wechatLogin, merchantLogin, adminLogin] = await Promise.all([
      fetch(`${baseUrl}/api/auth/wechat/phone`, emptyLogin),
      fetch(`${baseUrl}/api/merchant/auth/login`, emptyLogin),
      fetch(`${baseUrl}/api/admin/auth/login`, emptyLogin),
    ]);
    assert.equal(wechatLogin.status, 400);
    assert.equal(merchantLogin.status, 400);
    assert.equal(adminLogin.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('analytics rejects an oversized body after checking the IP rate limit', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/analytics/events`;
    const request = body => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.121' },
      body,
    });
    const first = await request(JSON.stringify({ padding: 'x'.repeat(100 * 1024) }));
    assert.equal(first.status, 413);
    await first.arrayBuffer();

    for (let index = 1; index < 120; index += 1) {
      const response = await request('{}');
      assert.equal(response.status, 400);
      await response.arrayBuffer();
    }
    // HTTP round trips can replenish tokens; drain that small refill before checking parser ordering.
    let limited = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await request('{invalid JSON');
      await response.arrayBuffer();
      if (response.status === 429) {
        limited = true;
        break;
      }
      assert.equal(response.status, 400);
    }
    assert.equal(limited, true, 'rate limit must reject invalid JSON before the body parser runs');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('buildGeoLocation stores MongoDB GeoJSON coordinates', () => {
  assert.deepEqual(buildGeoLocation({ latitude: 31.2304, longitude: 121.4737 }), {
    type: 'Point',
    coordinates: [121.4737, 31.2304],
  });
});

test('normalizeServiceTagIds keeps supported unique IDs and limits selections', () => {
  assert.deepEqual(normalizeServiceTagIds([' men ', 'curly', 'men', '', 'nutrition', 'care', 'color', 'unknown']), [
    'men',
    'curly',
    'nutrition',
    'care',
  ]);
  assert.deepEqual(normalizeServiceTagIds('men,curly'), []);
});

test('closed dates are normalized and matched by calendar date', () => {
  assert.deepEqual(
    normalizeClosedDates(['2026-07-18', ' 2026-07-17 ', '2026-07-18', 'invalid']),
    ['2026-07-17', '2026-07-18'],
  );
  assert.equal(isSalonClosedOnDate({ closedDates: ['2026-07-18'] }, '2026-07-18T10:00:00'), true);
  assert.equal(isSalonClosedOnDate({ closedDates: ['2026-07-18'] }, '2026-07-19T10:00:00'), false);
  assert.equal(isSalonClosedOnDate({ weeklyClosedDays: [1, 3] }, '2026-07-20T10:00:00'), true);
  assert.equal(isSalonClosedOnDate({ weeklyClosedDays: [1, 3] }, '2026-07-21T10:00:00'), false);
  assert.equal(isSalonClosedOnDate({ weeklyClosedDays: [1, 7] }, '2026-07-19'), true);
  assert.deepEqual(bookingDomain.normalizeWeeklyClosedDays([3, 1, 3, 0, 8]), [1, 3]);
  assert.deepEqual(
    bookingDomain.expandedSalonClosedDates(
      { closedDates: ['2026-07-25'], weeklyClosedDays: [1, 3] },
      new Date('2026-07-20T01:00:00Z'),
      7,
    ),
    ['2026-07-20', '2026-07-22', '2026-07-25'],
  );
});

test('same-day booking policy blocks only today', () => {
  const now = new Date('2026-07-20T09:00:00+08:00');
  const salon = { acceptsSameDayBooking: false };

  assert.equal(isSameDayBookingBlocked(salon, '2026-07-20T18:00:00', now), true);
  assert.equal(isSameDayBookingBlocked(salon, '2026-07-21T10:00:00', now), false);
  assert.equal(isSameDayBookingBlocked({ acceptsSameDayBooking: true }, '2026-07-20T18:00:00', now), false);
});

test('normalizeAdLink accepts HTTPS H5 URLs and legacy mini program page paths', () => {
  assert.equal(normalizeAdLink('/pages/ad/ad'), '/pages/ad/ad');
  assert.equal(normalizeAdLink('/pages/detail/detail?id=1'), '/pages/detail/detail?id=1');
  assert.equal(normalizeAdLink('https://media.hothaircc.cn/ad/trends.html'), 'https://media.hothaircc.cn/ad/trends.html');
  assert.equal(normalizeAdLink('http://example.com'), '');
  assert.equal(normalizeAdLink('https://user@example.com/ad'), '');
  assert.equal(normalizeAdLink('/pages/../admin'), '');
});

test('normalizePagination applies defaults and caps page size', () => {
  assert.deepEqual(normalizePagination({}), { page: 1, limit: 50, skip: 0 });
  assert.deepEqual(normalizePagination({ page: '3', limit: '500' }), { page: 3, limit: 100, skip: 200 });
  assert.deepEqual(normalizePagination({ page: 'Infinity' }), { page: 1, limit: 50, skip: 0 });
});

test('coupon campaigns use activity dates and validate both discount tiers', () => {
  const parsed = validateCampaignInput({
    enabled: true,
    promotionImageUrl: 'https://example.com/new-user-gift.jpg',
    registrationStartAt: '2030-01-01T00:00:00.000Z',
    registrationEndAt: '2030-02-01T00:00:00.000Z',
    coupons: [
      {
        key: '99-20',
        minimumSpendFen: 9900,
        discountFen: 2000,
        title: '满99减20',
      },
      {
        key: '199-30',
        minimumSpendFen: 19900,
        discountFen: 3000,
        title: '满199减30',
      },
    ],
  });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.value.promotionImageUrl, 'https://example.com/new-user-gift.jpg');
  assert.equal(parsed.value.coupons.length, 2);
  assert.equal(Object.hasOwn(parsed.value, 'validFrom'), false);
  assert.equal(Object.hasOwn(parsed.value, 'validUntil'), false);
  const payload = campaignPayload({
    ...parsed.value,
    validFrom: new Date(),
    validUntil: new Date(),
  });
  assert.equal(Object.hasOwn(payload, 'validFrom'), false);
  assert.equal(Object.hasOwn(payload, 'validUntil'), false);

  const now = new Date('2030-01-15T00:00:00.000Z');
  const coupon = {
    id: 'coupon-1',
    validFrom: parsed.value.registrationStartAt,
    validUntil: parsed.value.registrationEndAt,
  };
  assert.equal(couponStatus(coupon, now), 'unclaimed');
  assert.equal(couponStatus({ ...coupon, claimedAt: now }, now), 'available');
  assert.equal(
    couponStatus({ ...coupon, claimedAt: now, reservedBookingId: 'BK-1' }, now),
    'reserved',
  );
  assert.equal(couponStatus({ ...coupon, claimedAt: now, redeemedAt: now }, now), 'redeemed');
  assert.equal(
    couponPayload({ ...coupon, claimedAt: now }, now).validUntil,
    parsed.value.registrationEndAt,
  );
  assert.equal(
    couponDiscountForOrder(9899, { minimumSpendFen: 9900, discountFen: 2000 }),
    null,
  );
  assert.equal(
    couponDiscountForOrder(9900, { minimumSpendFen: 9900, discountFen: 2000 }),
    2000,
  );
});

test('signup coupon validity matches the campaign', async () => {
  const registrationStartAt = new Date('2030-01-01T00:00:00.000Z');
  const registrationEndAt = new Date('2030-03-01T00:00:00.000Z');
  let createdCoupons;
  let createOptions;
  await issueSignupCoupons({
    CouponCampaign: {
      findOne() {
        return {
          session() {
            return {
              registrationStartAt,
              registrationEndAt,
              coupons: [{
                key: '99-20',
                minimumSpendFen: 9900,
                discountFen: 2000,
                title: '满99减20',
                description: '',
              }],
            };
          },
        };
      },
    },
    UserCoupon: {
      create(coupons, options) {
        createdCoupons = coupons;
        createOptions = options;
        return coupons;
      },
    },
    crypto: { randomUUID: () => 'coupon-1' },
    userId: 'user-1',
  });

  assert.equal(createdCoupons[0].validFrom, registrationStartAt);
  assert.equal(createdCoupons[0].validUntil, registrationEndAt);
  assert.equal(createdCoupons[0].claimedAt, undefined);
  assert.equal(createOptions.ordered, true);
});

test('new-user gift stays hidden until the home promotion claims it', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    put() {},
    patch() {},
    delete() {},
    use() {},
  };
  let couponUpdate;
  registerClientRoutes(app, {
    CouponCampaign: {
      findOne() {
        return {
          select() { return this; },
          async lean() {
            return {
              _id: 'campaign-1',
              promotionImageUrl: 'https://example.com/new-user-gift.jpg',
            };
          },
        };
      },
      async exists() { return { _id: 'campaign-1' }; },
    },
    UserCoupon: {
      async exists() { return { _id: 'coupon-1' }; },
      async updateMany(...args) {
        couponUpdate = args;
        return { modifiedCount: 2 };
      },
      find() {
        return {
          sort() { return this; },
          async lean() {
            return [
              { id: 'coupon-1', claimedAt: new Date() },
              { id: 'coupon-2', claimedAt: new Date() },
            ];
          },
        };
      },
    },
    userIdAliases: id => [id],
    couponPayload: value => value,
    publicImageUrl,
    requireClientAuth() {},
    rateLimits: { upload: [], login: [], booking: [] },
  });

  let campaignPayload;
  await routes.get('GET /api/auth/coupon-campaign')(
    { clientUser: { id: 'user-1' } },
    { json(value) { campaignPayload = value; } },
  );
  assert.deepEqual(campaignPayload, {
    enabled: true,
    promotionImageUrl: 'https://example.com/new-user-gift.jpg',
  });

  let claimPayload;
  await routes.get('POST /api/auth/coupon-campaign/claim')(
    { clientUser: { id: 'user-1' } },
    {
      status() { return this; },
      json(value) { claimPayload = value; },
    },
  );
  assert.equal(couponUpdate[0].claimedAt.$exists, false);
  assert.equal(couponUpdate[1].$set.claimedAt instanceof Date, true);
  assert.equal(claimPayload.coupons.length, 2);
});

test('public coupon campaign exposes only the active promotion image', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    put() {},
    patch() {},
    delete() {},
    use() {},
  };
  registerPublicRoutes(app, {
    CouponCampaign: {
      findOne() {
        return {
          select() { return this; },
          async lean() {
            return { promotionImageUrl: 'https://example.com/new-user-gift.jpg' };
          },
        };
      },
    },
    publicImageUrl,
    rateLimits: { publicRead: [] },
  });

  let payload;
  await routes.get('/api/coupon-campaign')(
    {},
    {
      set() {},
      json(value) { payload = value; },
    },
  );
  assert.deepEqual(payload, {
    enabled: true,
    promotionImageUrl: 'https://example.com/new-user-gift.jpg',
  });
});

test('current mini-program salon-list request returns an explicit unrated contract', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    put() {},
    patch() {},
    delete() {},
    use() {},
  };
  const originalAggregate = Booking.aggregate;
  Booking.aggregate = async () => [];
  const restoreRatings = stubStoredRatings([]);
  registerPublicRoutes(app, {
    rateLimits: { publicRead: [] },
    getCoordinates,
    normalizeRadiusKm: (_value, fallback) => fallback,
    normalizeLimit: (value, fallback = 50) => Number(value) || fallback,
    normalizePagination,
    async getNearbySalons() {
      return [{
        id: 'salon-without-reviews',
        businessDistrict: '龙湖天街',
        name: '零评价店铺',
        staffIds: ['staff-without-reviews'],
      }];
    },
    addApprovedSalonRatings,
    getCutPriceFromFenBySalonIds: async salonIds => new Map(salonIds.map(id => [id, 6800])),
    stripSensitiveSalonFields,
    existingSalonImages: async () => [],
    salonCoverImage: async () => '',
  });

  try {
    let payload;
    await routes.get('/api/salons')(
      { query: { latitude: '39.9042', longitude: '116.4074', page: '1', limit: '10' } },
      { set() {}, json(value) { payload = value; } },
    );
    assert.equal(payload[0].businessDistrict, '龙湖天街');
    assert.equal(payload[0].cutPriceFromFen, 6800);
    assert.equal(Object.hasOwn(payload[0], 'services'), false);
    assert.equal(payload[0].rating, null);
    assert.equal(payload[0].reviewCount, 0);
    assert.equal(Object.hasOwn(payload[0], 'staffIds'), false);
  } finally {
    Booking.aggregate = originalAggregate;
    restoreRatings();
  }
});

test('promoted service gallery returns only the requested approved live category', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    put() {},
    patch() {},
    delete() {},
    use() {},
  };
  let pipeline;
  const SalonModel = {
    aggregate(value) {
      pipeline = value;
      return { async option() { return [{
        items: [{ salonId: 'salon-1', serviceId: 'men', imageIndex: 1, imageUrl: 'b.jpg' }],
        total: [{ count: 2 }],
      }]; } };
    },
  };
  registerPublicRoutes(app, {
    Salon: SalonModel,
    rateLimits: { publicRead: [] },
    normalizePagination: () => ({ page: 2, limit: 1, skip: 1 }),
    setPaginationHeaders(res, _pagination, total) { res.set('X-Total-Count', String(total)); },
    publicImageUrl: value => `https://media.example/${value}`,
  });

  const response = {
    headers: {},
    set(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; },
  };
  await routes.get('/api/salons/promoted-services')(
    { query: { category: 'men-cut', page: '2', limit: '1' } },
    response,
  );

  assert.deepEqual(pipeline[0].$match, {
    publishStatus: 'online',
    services: { $elemMatch: { promotionEnabled: true, promotionReviewStatus: 'approved', tagIds: 'men' } },
  });
  assert.deepEqual(pipeline.at(-1).$facet.items.slice(0, 2), [{ $skip: 1 }, { $limit: 1 }]);
  assert.equal(response.headers['X-Total-Count'], '2');
  assert.deepEqual(response.body, [{
    id: 'salon-1:men:1',
    salonId: 'salon-1',
    serviceId: 'men',
    imageUrl: 'https://media.example/b.jpg',
  }]);
});

test('women-cut gallery requires wash-cut-blow and women tags and excludes perm, color, curly and straight', async () => {
  const routes = new Map();
  let pipeline;
  registerPublicRoutes({
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  }, {
    Salon: {
      aggregate(value) {
        pipeline = value;
        return { async option() { return [{ items: [], total: [] }]; } };
      },
    },
    rateLimits: { publicRead: [] },
    normalizePagination,
    getCoordinates,
    setPaginationHeaders() {},
  });

  for (const query of [
    { category: 'women-cut', sort: 'latest', page: '1', limit: '30' },
    { category: 'women-cut', sort: 'distance', latitude: '39.9', longitude: '116.4', page: '2', limit: '30' },
  ]) {
    await routes.get('/api/salons/promoted-services')(
      { query },
      { set() {}, json() {} },
    );
    const tagFilter = {
      $all: ['wash_cut_blow', 'women'],
      $nin: ['perm', 'color', 'curly', 'straight'],
    };
    // Filter the same service both before and after unwind so sibling packages cannot leak in.
    assert.deepEqual(pipeline[0].$match, {
      publishStatus: 'online',
      services: { $elemMatch: {
        promotionEnabled: true, promotionReviewStatus: 'approved', tagIds: tagFilter,
      } },
    });
    assert.deepEqual(pipeline[2].$match, {
      'services.promotionEnabled': true,
      'services.promotionReviewStatus': 'approved',
      'services.tagIds': tagFilter,
    });
  }
});

test('promoted service gallery sorts by publish time or distance before pagination', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    put() {},
    patch() {},
    delete() {},
    use() {},
  };
  const sorts = [];
  const SalonModel = {
    aggregate(pipeline) {
      const sort = pipeline.find(stage => stage.$sort).$sort;
      sorts.push(sort);
      const salonId = sort.distanceKm ? 'near-old' : 'far-new';
      return { async option() { return [{
        items: [{ salonId, serviceId: 'service', imageIndex: 0, imageUrl: 'image.jpg' }],
        total: [{ count: 2 }],
      }]; } };
    },
  };
  registerPublicRoutes(app, {
    Salon: SalonModel,
    rateLimits: { publicRead: [] },
    normalizePagination: () => ({ page: 1, limit: 1, skip: 0 }),
    getCoordinates(value) {
      const latitude = Number(value?.latitude);
      const longitude = Number(value?.longitude);
      return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
    },
    calculateDistanceKm(from, to) { return Math.abs(from.latitude - to.latitude); },
    setPaginationHeaders() {},
    publicImageUrl: value => `https://media.example/${value}`,
  });
  const respond = () => ({ set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } });

  const latestResponse = respond();
  await routes.get('/api/salons/promoted-services')(
    { query: { category: 'men-cut', sort: 'latest' } },
    latestResponse,
  );
  assert.equal(latestResponse.body[0].salonId, 'far-new');

  const distanceResponse = respond();
  await routes.get('/api/salons/promoted-services')(
    { query: { category: 'men-cut', sort: 'distance', latitude: '39', longitude: '116' } },
    distanceResponse,
  );
  assert.equal(distanceResponse.body[0].salonId, 'near-old');
  assert.deepEqual(sorts[0], { publishedAt: -1, salonId: 1, serviceId: 1, imageIndex: 1 });
  assert.equal(sorts[1].distanceKm, 1);
});

test('signup transaction saves a client with its MongoDB session', async () => {
  const originalStartSession = mongoose.startSession;
  const originalClientSave = ClientUser.prototype.save;
  const originalCampaignFindOne = CouponCampaign.findOne;
  const session = {
    async withTransaction(work) { await work(); },
    async endSession() {},
  };
  let saveOptions;
  mongoose.startSession = async () => session;
  ClientUser.prototype.save = async function save(options) {
    saveOptions = options;
    return this;
  };
  CouponCampaign.findOne = () => ({ session: async () => null });

  try {
    const user = await createClientUserWithSignupCoupons({ id: 'user-1' });
    assert.equal(user.id, 'user-1');
    assert.equal(saveOptions.session, session);
  } finally {
    mongoose.startSession = originalStartSession;
    ClientUser.prototype.save = originalClientSave;
    CouponCampaign.findOne = originalCampaignFindOne;
  }
});

test('support messages are validated, trimmed and stored with the current user', async () => {
  const routes = new Map();
  const app = {
    get() {},
    patch() {},
    put() {},
    delete() {},
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  let saved;
  registerClientRoutes(app, {
    SupportMessage: {
      async create(value) {
        saved = value;
        return value;
      },
    },
    normalizeUserId: value => value.replace(/^user-/, ''),
    requireClientAuth() {},
    crypto: { randomUUID: () => 'message-1' },
    rateLimits: {
      support: [],
      upload: [],
      login: [],
    },
  });

  let status;
  let payload;
  await routes.get('/api/support-messages')(
    {
      clientUser: { id: 'user-1', displayName: '测试用户' },
      body: { problem: '  被强迫充值  ', contact: ' 13800138000 ' },
    },
    {
      status(value) { status = value; return this; },
      json(value) { payload = value; },
    },
  );

  assert.equal(status, 201);
  assert.deepEqual(saved, {
    id: 'support-message-1',
    userId: '1',
    userName: '测试用户',
    problem: '被强迫充值',
    contact: '13800138000',
  });
  assert.deepEqual(payload, { id: 'support-message-1' });
});

test('client authentication exposes only the WeChat phone login entry', () => {
  const routes = new Map();
  const app = {
    get(path) { routes.set(`GET ${path}`, true); },
    patch(path) { routes.set(`PATCH ${path}`, true); },
    post(path) { routes.set(`POST ${path}`, true); },
    put(path) { routes.set(`PUT ${path}`, true); },
    delete(path) { routes.set(`DELETE ${path}`, true); },
  };
  registerClientRoutes(app, {
    requireClientAuth() {},
    rateLimits: {
      support: [],
      upload: [],
      login: [],
      booking: [],
    },
  });
  registerAuthEntryRoutes(app, {
    rateLimits: { login: [] },
  });

  assert.equal(routes.has('POST /api/auth/wechat/phone'), true);
  assert.equal(routes.has('POST /api/auth/sms/request'), false);
  assert.equal(routes.has('POST /api/auth/sms/verify'), false);
  assert.equal(routes.has('POST /api/auth/register'), false);
  assert.equal(routes.has('POST /api/auth/login'), false);
  assert.equal(ClientUser.schema.path('passwordHash'), undefined);
  assert.equal(ClientUser.schema.path('passwordSalt'), undefined);
  assert.equal(ClientUser.schema.path('authProvider').isRequired, true);
});

test('client profile rejects attempts to change the WeChat-bound phone', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    put() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  let databaseRead = false;
  registerClientRoutes(app, {
    ClientUser: {
      async findOne() { databaseRead = true; },
    },
    requireClientAuth() {},
    rateLimits: { support: [], upload: [], login: [], booking: [] },
  });

  let status;
  let payload;
  await routes.get('/api/auth/profile')(
    {
      clientUser: { id: 'user-1', account: '13800138000', phone: '13800138000' },
      body: { displayName: '测试用户', phone: '13900139000' },
    },
    {
      status(value) { status = value; return this; },
      json(value) { payload = value; },
    },
  );

  assert.equal(status, 400);
  assert.equal(payload.message, '手机号只能通过微信授权绑定，不能在资料中修改');
  assert.equal(databaseRead, false);
});

test('async password hashing remains verifiable', async () => {
  const password = await hashPassword('correct horse battery staple');
  assert.equal(await verifyPassword('correct horse battery staple', {
    passwordSalt: password.salt,
    passwordHash: password.hash,
  }), true);
  assert.equal(await verifyPassword('wrong', {
    passwordSalt: password.salt,
    passwordHash: password.hash,
  }), false);
  assert.equal(await verifyPassword('wrong', null), false);
  const legacySalt = 'legacy-salt';
  assert.equal(await verifyPassword('legacy-password', {
    passwordSalt: legacySalt,
    passwordHash: crypto.createHash('sha256').update(`${legacySalt}:legacy-password`).digest('hex'),
  }), false);
});

test('sessions have an expiry and authentication queries reject expired tokens', () => {
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const session = createSession(now);
  const query = activeSessionQuery('token-1', new Date(now));

  assert.equal(session.token.length, 64);
  assert.equal(session.tokenHash, crypto.createHash('sha256').update(session.token).digest('hex'));
  assert.ok(session.expiresAt.getTime() > now);
  assert.equal(query.sessionTokenHash, crypto.createHash('sha256').update('token-1').digest('hex'));
  assert.equal(query.sessionExpiresAt.$gt.getTime(), now);
  assert.equal(ClientUser.schema.path('sessionToken'), undefined);
  assert.ok(ClientUser.schema.path('sessionTokenHash'));
});

test('logout atomically clears the active session token', async () => {
  let update;
  const Model = {
    async updateOne(filter, changes) { update = { filter, changes }; },
  };

  await logoutSession(Model, { id: 'user-1' }, {
    headers: { authorization: 'Bearer token-1' },
  });

  assert.equal(update.filter.id, 'user-1');
  assert.equal(update.filter.sessionTokenHash, crypto.createHash('sha256').update('token-1').digest('hex'));
  assert.ok(update.filter.sessionExpiresAt.$gt instanceof Date);
  assert.deepEqual(update.changes, { $set: { sessionTokenHash: '', sessionExpiresAt: null } });
});

test('input limits cap query amplification and user content', () => {
  assert.equal('candidateStaff' in INPUT_LIMITS, false);
  assert.equal(INPUT_LIMITS.note, 500);
  assert.equal(INPUT_LIMITS.services, 50);
});

test('no-preference booking can remain unassigned until merchant acceptance', async () => {
  const booking = new Booking({
    id: 'BK-unassigned',
    serviceId: 'service-1',
    startTime: new Date('2030-01-01T10:00:00.000Z'),
    isNoPreference: true,
    staffName: '无需指定',
  });

  await booking.validate();
  assert.equal(booking.staffId, '');
});

test('slot occupancies enforce one booking per staff and start time', () => {
  const uniqueSlotIndex = SlotOccupancy.schema.indexes().find(
    ([fields]) => fields.staffId === 1 && fields.slots === 1,
  );

  assert.equal(uniqueSlotIndex?.[1]?.unique, true);
});

test('a 60-minute booking occupies both half-hour slots', () => {
  assert.deepEqual(
    bookingDomain.occupiedSlotStarts('2030-01-01T10:00:00+08:00', 60)
      .map(date => date.toISOString()),
    ['2030-01-01T02:00:00.000Z', '2030-01-01T02:30:00.000Z'],
  );
  assert.equal(bookingDomain.isHalfHourStart(new Date('2030-01-01T02:15:00Z')), false);
});

test('query indexes match geospatial and filtered booking access patterns', () => {
  const bookingIndexes = Booking.schema.indexes().map(([fields]) => fields);
  const salonIndexes = Salon.schema.indexes().map(([fields]) => fields);

  assert.ok(bookingIndexes.some(fields =>
    fields.userId === 1 && fields.status === 1 && fields.createdAt === -1));
  assert.ok(bookingIndexes.some(fields =>
    fields.salonId === 1 && fields.status === 1 && fields.createdAt === -1));
  assert.ok(bookingIndexes.some(fields =>
    fields.salonId === 1 && fields.startTime === 1 && fields.status === 1));
  assert.ok(bookingIndexes.some(fields =>
    fields.staffId === 1 && fields['review.reviewStatus'] === 1 && fields.updatedAt === -1));
  assert.ok(salonIndexes.some(fields =>
    fields.geoLocation === '2dsphere' && fields.publishStatus === 1));
});

test('merchant booking day range defaults to today and accepts an explicit date', () => {
  const today = registerMerchantRoutes.bookingDayRange(undefined, new Date('2030-01-02T15:30:00+08:00'));
  assert.deepEqual(today, {
    start: new Date('2030-01-02T00:00:00+08:00'),
    end: new Date('2030-01-03T00:00:00+08:00'),
  });
  assert.deepEqual(
    registerMerchantRoutes.bookingDayRange(undefined, new Date('2030-01-02T23:30:00+08:00')),
    today,
  );
  assert.deepEqual(registerMerchantRoutes.bookingDayRange('2030-02-03'), {
    start: new Date('2030-02-03T00:00:00+08:00'),
    end: new Date('2030-02-04T00:00:00+08:00'),
  });
  assert.equal(registerMerchantRoutes.bookingDayRange('03/02/2030'), null);
  assert.equal(registerMerchantRoutes.bookingDayRange('2030-02-30'), null);
});

test('booking times given as Date objects keep their instant regardless of process time zone', (t) => {
  const originalTimeZone = process.env.TZ;
  t.after(() => {
    if (originalTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimeZone;
  });
  const startTime = new Date('2030-01-01T11:00:00+08:00');
  for (const timeZone of ['UTC', 'America/Los_Angeles', 'Asia/Shanghai']) {
    process.env.TZ = timeZone;
    const parsed = bookingDomain.parseBookingTime(startTime);
    assert.equal(parsed.toISOString(), '2030-01-01T03:00:00.000Z', timeZone);
    assert.notEqual(parsed, startTime, 'returns a copy so callers cannot mutate the input');
    assert.deepEqual(
      bookingDomain.occupiedSlotStarts(startTime, 60).map(slot => slot.toISOString()),
      ['2030-01-01T03:00:00.000Z', '2030-01-01T03:30:00.000Z'],
      timeZone,
    );
    assert.equal(bookingDomain.localTimeMinutes(startTime), 11 * 60, timeZone);
    assert.equal(bookingDomain.localDateKey(new Date('2030-01-01T16:30:00Z')), '2030-01-02', timeZone);
    assert.equal(bookingDomain.isHalfHourStart(parsed), true, timeZone);
  }
  assert.equal(bookingDomain.parseBookingTime(new Date(Number.NaN)), null);
});

test('booking IDs are eight numeric digits', () => {
  assert.equal(registerMerchantRoutes.generateBookingId(() => 0), '00000000');
  assert.equal(registerMerchantRoutes.generateBookingId(() => 99999999), '99999999');
});

test('merchant booking list does not hide future orders when no date is requested', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    patch() {},
    delete() {},
    use() {},
  };
  let query;
  const emptyQuery = {
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    async lean() { return []; },
  };
  registerMerchantRoutes(app, {
    Salon: {
      findOne() {
        return { select() { return this; }, async lean() { return { staffIds: ['staff-1'] }; } };
      },
    },
    Booking: {
      find(value) { query = value; return emptyQuery; },
      async countDocuments() { return 0; },
    },
    buildMerchantBookingScope,
    normalizeMerchantBooking: value => value,
    normalizePagination: () => ({ page: 1, limit: 50, skip: 0 }),
    setPaginationHeaders() {},
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  await routes.get('/api/merchant/bookings')(
    { query: {}, merchantUser: { salonId: 'salon-1' } },
    { json() {} },
  );

  assert.equal(JSON.stringify(query).includes('startTime'), false);
});

test('merchant booking list includes the current user phone', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    post() {},
    patch() {},
    delete() {},
    use() {},
  };
  const bookingQuery = {
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    async lean() { return [{ id: 'BK-1', userId: 'user-client-1' }]; },
  };
  let userQuery;
  registerMerchantRoutes(app, {
    Salon: {
      findOne() {
        return { select() { return this; }, async lean() { return { staffIds: [] }; } };
      },
    },
    Booking: {
      find() { return bookingQuery; },
      async countDocuments() { return 1; },
    },
    ClientUser: {
      find(value) {
        userQuery = value;
        return {
          select() { return this; },
          async lean() { return [{ id: 'client-1', phone: '13800138000' }]; },
        };
      },
    },
    buildMerchantBookingScope: () => ({ salonId: 'salon-1' }),
    normalizeMerchantBooking: value => value,
    normalizeUserId: value => String(value).replace(/^user-/, ''),
    normalizePagination,
    setPaginationHeaders() {},
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let response;
  await routes.get('/api/merchant/bookings')(
    {
      query: { page: '1', limit: '100' },
      merchantUser: { salonId: 'salon-1' },
    },
    { json(value) { response = value; } },
  );

  assert.deepEqual(userQuery, { id: { $in: ['client-1'] } });
  assert.equal(response[0].userPhone, '13800138000');
});

test('merchant active booking scope follows current salon staff ownership', () => {
  assert.deepEqual(buildMerchantBookingScope('1', ['tina']), {
    salonId: '1',
    $or: [
      { staffId: { $in: ['tina'] }, status: { $in: ['pending', 'accepted'] } },
      { salonId: '1', staffId: '' },
      { salonId: '1', status: { $nin: ['pending', 'accepted'] } },
    ],
  });
});

test('salon staff IDs accept own live and pending staff but reject foreign and duplicate IDs', async () => {
  const originalSalonExists = Salon.exists;
  const originalStaffExists = StaffProfile.exists;
  let foreignIds = [];
  let existingIds = [];
  Salon.exists = async query => {
    assert.deepEqual(query.id, { $ne: 'salon-1' });
    return query.staffIds.$in.some(id => foreignIds.includes(id)) ? { _id: 'foreign' } : null;
  };
  StaffProfile.exists = async query =>
    query.id.$in.some(id => existingIds.includes(id)) ? { _id: 'existing' } : null;
  try {
    const salon = new Salon({
      id: 'salon-1', staffIds: ['own-staff'],
      pendingContent: { staff: [{ id: 'pending-staff', name: 'New', roleId: 'barber' }] },
    });
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'own-staff' }]), '');
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'pending-staff' }], true), '');
    assert.equal(await validateSalonStaffIds(salon, [{ id: '' }], true), '');
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'pending-staff' }]), '理发师不属于当前店铺');
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'foreign-staff' }], true), '理发师不属于当前店铺');
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'own-staff' }, { id: 'own-staff' }], true), '理发师 ID 不能重复');
    foreignIds = ['own-staff'];
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'own-staff' }]), '理发师已关联其他店铺');
    foreignIds = [];
    existingIds = ['pending-staff'];
    assert.equal(await validateSalonStaffIds(salon, [{ id: 'pending-staff' }], true), '理发师 ID 已存在');
  } finally {
    Salon.exists = originalSalonExists;
    StaffProfile.exists = originalStaffExists;
  }
});

test('approval gives independent new staff IDs to simultaneous drafts with the same legacy ID', async () => {
  const originalSalonExists = Salon.exists;
  const originalStaffExists = StaffProfile.exists;
  const originalUpsert = StaffProfile.findOneAndUpdate;
  const updatedIds = [];
  Salon.exists = async () => null;
  StaffProfile.exists = async () => null;
  StaffProfile.findOneAndUpdate = async (query, update) => {
    assert.equal(query.id, update.$set.id);
    updatedIds.push(query.id);
    return update.$set;
  };
  try {
    const draft = { staff: [{ id: 'merchant-staff-legacy-collision', name: 'New', roleId: 'barber' }] };
    const first = new Salon({ id: 'first', pendingContent: draft });
    const second = new Salon({ id: 'second', pendingContent: draft });
    await Promise.all([applyPendingContent(first), applyPendingContent(second)]);
    assert.equal(first.staffIds.length, 1);
    assert.equal(second.staffIds.length, 1);
    assert.notEqual(first.staffIds[0], second.staffIds[0]);
    assert.deepEqual(updatedIds.sort(), [first.staffIds[0], second.staffIds[0]].sort());
  } finally {
    Salon.exists = originalSalonExists;
    StaffProfile.exists = originalStaffExists;
    StaffProfile.findOneAndUpdate = originalUpsert;
  }
});

test('normalizeRadiusKm applies defaults and bounds', () => {
  assert.equal(normalizeRadiusKm(undefined, 10, 50), 10);
  assert.equal(normalizeRadiusKm('5000', 10, 50), 50);
  assert.equal(normalizeRadiusKm('-1', 10, 50), 0.1);
});

test('nearby salons retain expanded-radius results after reaching the minimum count', async () => {
  const originalFind = Salon.find;
  let queries = 0;
  const projections = [];
  Salon.find = () => {
    queries += 1;
    const chain = {
      select(value) { projections.push(value); return chain; },
      skip() { return chain; },
      limit() { return chain; },
      async lean() {
        return [
          { id: 'near', geoLocation: { type: 'Point', coordinates: [121.4738, 31.2305] } },
          { id: 'farther', geoLocation: { type: 'Point', coordinates: [121.6, 31.3] } },
        ];
      },
    };
    return chain;
  };

  try {
    const salons = await getNearbySalons({ latitude: 31.2304, longitude: 121.4737 }, 1, 10, 1, 50);
    assert.equal(queries, 1);
    // List cards never return detail fields, so the query must not read them.
    const excluded = projections[0].split(' ');
    for (const field of ['-services', '-fullDescription', '-pendingContent', '-licenseUrl']) assert.ok(excluded.includes(field), field);
    for (const field of ['-staffIds', '-image', '-images', '-promoImages', '-geoLocation', '-location']) assert.ok(!excluded.includes(field), field);
    assert.deepEqual(salons.map(salon => salon.id), ['near', 'farther']);
  } finally {
    Salon.find = originalFind;
  }
});

test('nearby salon pagination keeps the same location and distance ordering query', async () => {
  const originalFind = Salon.find;
  const calls = [];
  Salon.find = (query) => {
    const call = { query, skip: null, limit: null };
    calls.push(call);
    const chain = {
      select() { return chain; },
      skip(value) { call.skip = value; return chain; },
      limit(value) { call.limit = value; return chain; },
      async lean() {
        return Array.from({ length: call.limit }, (_, index) => ({
          id: `salon-${call.skip + index}`,
          geoLocation: { type: 'Point', coordinates: [121.4738, 31.2305] },
        }));
      },
    };
    return chain;
  };

  try {
    await getNearbySalons(
      { latitude: 31.2304, longitude: 121.4737 },
      10,
      11,
      10,
      50,
      10,
      '测试店铺',
    );
    assert.deepEqual(calls.map(call => ({
      coordinates: call.query.geoLocation.$nearSphere.$geometry.coordinates,
      maxDistance: call.query.geoLocation.$nearSphere.$maxDistance,
      keyword: call.query.name.$regex,
      skip: call.skip,
      limit: call.limit,
    })), [
      { coordinates: [121.4737, 31.2304], maxDistance: 50000, keyword: '测试店铺', skip: 0, limit: 10 },
      { coordinates: [121.4737, 31.2304], maxDistance: 50000, keyword: '测试店铺', skip: 10, limit: 11 },
    ]);
  } finally {
    Salon.find = originalFind;
  }
});

test('rating sort pages all nearby salons by approved ratings, then distance', async () => {
  const originalAggregate = Salon.aggregate;
  const pipelines = [];
  Salon.aggregate = pipeline => {
    pipelines.push(pipeline);
    if (pipeline.some(stage => stage.$count)) return Promise.resolve([{ count: 3 }]);
    const skip = pipeline.find(stage => Object.hasOwn(stage, '$skip')).$skip;
    return { option: async () => (skip ? [{ id: 'unrated' }] : [{ id: 'high' }, { id: 'near' }]) };
  };
  try {
    const location = { latitude: 31.2304, longitude: 121.4737 };
    const first = await getNearbySalons(location, 10, 2, 1, 50, 0, '', 'rating');
    const second = await getNearbySalons(location, 10, 2, 1, 50, 2, '', 'rating');
    assert.deepEqual(first.map(salon => salon.id), ['high', 'near']);
    assert.deepEqual(second.map(salon => salon.id), ['unrated']);
    assert.equal(pipelines[1][0].$geoNear.maxDistance, 50000);
    // Heavy detail fields are dropped first; the stored rating totals must survive for the sort.
    assert.ok(pipelines[1][1].$unset.includes('services'));
    assert.ok(pipelines[1][1].$unset.includes('fullDescription'));
    assert.ok(!pipelines[1][1].$unset.includes('ratingStats'));
    // Ratings come from the totals stored on each salon: no lookup per salon, no scan of booking reviews.
    assert.equal(pipelines[1].some(stage => stage.$lookup), false);
    assert.deepEqual(pipelines[1].find(stage => stage.$set?.ratingTotal).$set, {
      reviewCount: { $ifNull: ['$ratingStats.reviewCount', 0] },
      ratingTotal: { $ifNull: ['$ratingStats.ratingTotal', 0] },
    });
    // The stored totals are internal and never returned.
    assert.ok(pipelines[1].at(-1).$unset.includes('ratingStats'));
    assert.equal(pipelines[1].find(stage => stage.$set?.rating).$set.rating.$cond[1].$divide[1], 100);
    assert.deepEqual(pipelines[1].find(stage => stage.$sort).$sort, { rating: -1, distanceKm: 1, id: 1 });
    assert.deepEqual(pipelines[3].slice(-3, -1), [{ $skip: 2 }, { $limit: 2 }]);
  } finally {
    Salon.aggregate = originalAggregate;
  }
});

test('nearby salons fall back to the nearest online salons when fewer than the minimum are within range', async () => {
  const originalFind = Salon.find;
  const queries = [];
  Salon.find = (query) => {
    queries.push(query);
    const chain = {
      select() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      async lean() {
        return query.geoLocation.$nearSphere.$maxDistance
          ? [{ id: 'within-radius', geoLocation: { type: 'Point', coordinates: [121.4738, 31.2305] } }]
          : [
            { id: 'within-radius', geoLocation: { type: 'Point', coordinates: [121.4738, 31.2305] } },
            { id: 'outside-radius-1', geoLocation: { type: 'Point', coordinates: [122.4737, 31.2304] } },
            { id: 'outside-radius-2', geoLocation: { type: 'Point', coordinates: [123.4737, 31.2304] } },
          ];
      },
    };
    return chain;
  };

  try {
    const salons = await getNearbySalons({ latitude: 31.2304, longitude: 121.4737 }, 10, 50, 3, 50);
    assert.equal(queries.length, 2);
    assert.equal(queries[0].geoLocation.$nearSphere.$maxDistance, 50000);
    assert.equal(Object.hasOwn(queries[1].geoLocation.$nearSphere, '$maxDistance'), false);
    assert.deepEqual(salons.map(salon => salon.id), [
      'within-radius',
      'outside-radius-1',
      'outside-radius-2',
    ]);
  } finally {
    Salon.find = originalFind;
  }
});

test('favorite reads return ids or card summaries without building salon details', async () => {
  const originalFavoriteFind = FavoriteSalon.find;
  const originalSalonFind = Salon.find;
  const originalBookingAggregate = Booking.aggregate;
  let salonQuery;
  let salonProjection;
  FavoriteSalon.find = () => {
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      async lean() { return [{ salonId: 'salon-1' }, { salonId: 'salon-1' }]; },
    };
    return chain;
  };
  Salon.find = (query) => {
    salonQuery = query;
    return {
      select(value) { salonProjection = value; return this; },
      async lean() {
        return [{
          id: 'salon-1', name: '最新店名', description: '摘要', image: '',
          ratingStats: { reviewCount: 2, ratingTotal: 9 },
        }];
      },
    };
  };
  Booking.aggregate = async () => [];
  // The rating comes with the salon read: no stylist rating query.
  const restoreRatings = stubStoredRatings([]);

  try {
    assert.deepEqual(await readFavoriteSalonIds('user-1'), ['salon-1']);
    const favorites = await readFavoriteSalons('user-1');
    assert.equal(FavoriteSalon.schema.path('salon'), undefined);
    assert.deepEqual(salonQuery, { id: { $in: ['salon-1'] }, publishStatus: 'online' });
    assert.equal(salonProjection, 'id name description image images promoImages +ratingStats');
    assert.deepEqual(favorites, [{
      id: 'salon-1',
      name: '最新店名',
      description: '摘要',
      rating: 4.5,
      reviewCount: 2,
      image: '',
    }]);
    assert.equal(restoreRatings.queries.length, 0);
  } finally {
    FavoriteSalon.find = originalFavoriteFind;
    Salon.find = originalSalonFind;
    Booking.aggregate = originalBookingAggregate;
    restoreRatings();
  }
});

test('favorite writes are idempotent upserts and deletes', async () => {
  const routes = new Map();
  const app = {
    get(path, handler) { routes.set(`GET ${path}`, handler); },
    post() {},
    patch() {},
    put(path, handler) { routes.set(`PUT ${path}`, handler); },
    delete(path, handler) { routes.set(`DELETE ${path}`, handler); },
  };
  let updateCall;
  let deleteCall;
  registerClientRoutes(app, {
    FavoriteSalon: {
      async updateOne(...args) { updateCall = args; },
      async deleteMany(query) { deleteCall = query; },
    },
    normalizeUserId: value => value,
    async readFavoriteSalonIds() { return ['salon-1']; },
    async readFavoriteSalons() { return []; },
    userIdAliases: userId => [userId, 'legacy-user-1'],
    rateLimits: { support: [], upload: [], booking: [] },
  });
  let responseBody;
  const response = { json(value) { responseBody = value; }, status() { return this; } };
  const request = { clientUser: { id: 'user-1' }, params: { id: 'salon-1' } };

  await routes.get('GET /api/favorites/ids')(request, response);
  assert.deepEqual(responseBody, { salonIds: ['salon-1'] });
  await routes.get('PUT /api/favorites/:id')(request, response);
  await routes.get('PUT /api/favorites/:id')(request, response);
  await routes.get('DELETE /api/favorites/:id')(request, response);

  assert.deepEqual(updateCall, [
    { userId: 'user-1', salonId: 'salon-1' },
    { $setOnInsert: { userId: 'user-1', salonId: 'salon-1' } },
    { upsert: true },
  ]);
  assert.deepEqual(deleteCall, {
    userId: { $in: ['user-1', 'legacy-user-1'] },
    salonId: 'salon-1',
  });
});

test('client booking reads require authentication and ignore claimed user ids', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post() {},
    patch() {},
    delete() {},
    use() {},
  };
  let bookingQuery;
  const cursor = {
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    async lean() { return []; },
  };
  registerClientBookingRoutes(app, {
    Booking: {
      find(query) { bookingQuery = query; return cursor; },
      async countDocuments() { return 0; },
    },
    normalizeUserId: value => value,
    userIdAliases: value => [value, `legacy-${value}`],
    normalizePagination: () => ({ page: 1, limit: 20, skip: 0 }),
    setPaginationHeaders() {},
    normalizeBooking: value => value,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  await routes.get('GET /api/bookings')(
    {
      clientUser: { id: 'owner-1' },
      query: { userId: 'victim-1', status: 'pending' },
    },
    { json() {} },
  );

  assert.deepEqual(bookingQuery, {
    userId: { $in: ['owner-1', 'legacy-owner-1'] },
    status: 'pending',
  });
});

test('client booking detail is scoped to the authenticated owner', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post() {},
    patch() {},
    delete() {},
    use() {},
  };
  let bookingQuery;
  const bookingCursor = {
    select() { return this; },
    async lean() {
      return { id: 'booking-1', userId: 'owner-1', salonId: 'salon-1' };
    },
  };
  registerClientBookingRoutes(app, {
    Booking: {
      findOne(query) { bookingQuery = query; return bookingCursor; },
    },
    normalizeUserId: value => value,
    userIdAliases: value => [value, `legacy-${value}`],
    normalizeBooking: value => value,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let payload;
  await routes.get('GET /api/bookings/:id')(
    {
      clientUser: { id: 'owner-1' },
      params: { id: 'booking-1' },
    },
    {
      status() { throw new Error('unexpected status'); },
      json(value) { payload = value; },
    },
  );

  assert.deepEqual(bookingQuery, {
    id: 'booking-1',
    userId: { $in: ['owner-1', 'legacy-owner-1'] },
  });
  assert.equal(payload.id, 'booking-1');
  assert.equal(payload.salonId, 'salon-1');
});

test('staff slots load daily bookings and unavailability with fixed query count', async () => {
  const originalSalonFindOne = Salon.findOne;
  const originalBookingFind = Booking.find;
  const originalStaffFindOne = StaffProfile.findOne;
  let bookingQueries = 0;
  let staffQueries = 0;

  Salon.findOne = () => ({ select() { return this; }, lean: async () => ({ openingHours: '10:00 - 11:00' }) });
  Booking.find = () => {
    bookingQueries += 1;
    return { select: () => ({ lean: async () => [{ startTime: new Date('2030-01-01T10:30:00+08:00') }] }) };
  };
  StaffProfile.findOne = () => {
    staffQueries += 1;
    return { select: () => ({ lean: async () => ({ unavailableSlots: ['2030-01-01 11:00'] }) }) };
  };

  try {
    const slots = await generateSlotsForStaffAndDate('staff-1', '2030-01-01');
    assert.equal(bookingQueries, 1);
    assert.equal(staffQueries, 1);
    assert.equal(slots.find(slot => slot.time === '10:30').reason, '已有订单');
    assert.equal(slots.find(slot => slot.time === '11:00').reason, '理发师缺勤');
  } finally {
    Salon.findOne = originalSalonFindOne;
    Booking.find = originalBookingFind;
    StaffProfile.findOne = originalStaffFindOne;
  }
});

test('staff availability checks the full requested service against existing bookings', async () => {
  const originalSalonFindOne = Salon.findOne;
  const originalBookingFind = Booking.find;
  const originalStaffFindOne = StaffProfile.findOne;
  Salon.findOne = () => ({ select() { return this; }, lean: async () => ({ openingHours: '10:00 - 12:00' }) });
  Booking.find = () => ({ select: () => ({ lean: async () => [{
    startTime: new Date('2030-01-01T02:30:00.000Z'), serviceDurationMinutes: 60,
  }] }) });
  StaffProfile.findOne = () => ({ select: () => ({ lean: async () => ({ unavailableSlots: [] }) }) });
  try {
    const slots = await generateSlotsForStaffAndDate('staff-1', '2030-01-01', 60);
    assert.equal(slots.find(slot => slot.time === '10:00').isAvailable, false);
    assert.equal(slots.find(slot => slot.time === '10:30').isAvailable, false);
    assert.equal(slots.find(slot => slot.time === '11:00').isAvailable, false);
    assert.equal(slots.find(slot => slot.time === '11:30').isAvailable, true);
  } finally {
    Salon.findOne = originalSalonFindOne;
    Booking.find = originalBookingFind;
    StaffProfile.findOne = originalStaffFindOne;
  }
});

test('staff weekly closed days block direct checks and every displayed slot', async () => {
  const originalSalonFindOne = Salon.findOne;
  const originalBookingFind = Booking.find;
  const originalStaffFindOne = StaffProfile.findOne;
  Salon.findOne = () => ({ select() { return this; }, lean: async () => ({ openingHours: '10:00 - 11:00' }) });
  Booking.find = () => ({ select: () => ({ lean: async () => [] }) });
  StaffProfile.findOne = () => ({
    select: () => ({ lean: async () => ({ weeklyClosedDays: [2], unavailableSlots: [] }) }),
    lean: async () => ({ weeklyClosedDays: [2], unavailableSlots: [] }),
  });
  try {
    assert.equal(await isStaffUnavailable('staff-1', '2030-01-01T10:00:00+08:00'), true);
    const slots = await generateSlotsForStaffAndDate('staff-1', '2030-01-01');
    assert.ok(slots.length > 0);
    assert.ok(slots.every(slot => !slot.isAvailable && slot.reason === '理发师定休日'));
  } finally {
    Salon.findOne = originalSalonFindOne;
    Booking.find = originalBookingFind;
    StaffProfile.findOne = originalStaffFindOne;
  }
});

test('no-preference slots exclude every staff member on their weekly closed day', async () => {
  const originalBookingFind = Booking.find;
  const originalStaffFind = StaffProfile.find;
  Booking.find = () => ({ select: () => ({ lean: async () => [] }) });
  StaffProfile.find = () => ({
    select: () => ({
      lean: async () => [
        { id: 'staff-1', weeklyClosedDays: [2], unavailableSlots: [] },
        { id: 'staff-2', weeklyClosedDays: [2], unavailableSlots: [] },
      ],
    }),
  });
  try {
    const slots = await generateSlotsForNoPreferenceAndDate({
      openingHours: '10:00 - 11:00',
      staffIds: ['staff-1', 'staff-2'],
    }, '2030-01-01');
    assert.ok(slots.length > 0);
    assert.ok(slots.every(slot => !slot.isAvailable && slot.reason === '暂无可用理发师'));
  } finally {
    Booking.find = originalBookingFind;
    StaffProfile.find = originalStaffFind;
  }
});

test('slot endpoint uses the selected service duration for no-preference bookings', async () => {
  const routes = new Map();
  const app = { get(path, ...handlers) { routes.set(path, handlers.at(-1)); } };
  let requestedDuration;
  registerPublicRoutes(app, {
    rateLimits: { publicRead: [] },
    Salon: { findOne: () => ({ select() { return this; }, lean: async () => ({
      id: 'salon-1', services: [{ id: 'service-1', durationMinutes: 90 }],
    }) }) },
    async generateSlotsForNoPreferenceAndDate(_salon, _date, duration) {
      requestedDuration = duration;
      return [];
    },
  });
  let response;
  await routes.get('/api/staff/:id/slots')({
    params: { id: '__no_preference__' },
    query: { date: '2030-01-01', salonId: 'salon-1', serviceId: 'service-1' },
  }, { json(value) { response = value; } });
  assert.equal(requestedDuration, 90);
  assert.deepEqual(response, []);
});

test('acceptedBookingAtTimeQuery only blocks already accepted bookings', () => {
  const query = acceptedBookingAtTimeQuery('S1', '2026-06-21T03:30:00.000Z', 'BK1');

  assert.equal(query.staffId, 'S1');
  assert.equal(query.startTime.getTime(), Date.parse('2026-06-21T03:30:00.000Z'));
  assert.deepEqual(query.id, { $ne: 'BK1' });
  assert.equal(query.status, 'accepted');
});

test('merchant rescheduling only accepts future times for active bookings', () => {
  const now = Date.parse('2026-06-21T03:00:00.000Z');

  assert.equal(parseMerchantRescheduleTime('completed', '2030-01-01', now).status, 409);
  assert.equal(parseMerchantRescheduleTime('pending', 'invalid', now).status, 400);
  assert.equal(parseMerchantRescheduleTime('pending', '2030-01-01T10:15:00.000Z', now).status, 400);
  assert.equal(parseMerchantRescheduleTime('accepted', '2026-06-21T02:00:00.000Z', now).status, 409);
  assert.equal(
    parseMerchantRescheduleTime('accepted', '2026-06-21T04:00:00.000Z', now).value.getTime(),
    Date.parse('2026-06-21T04:00:00.000Z'),
  );
});

test('websocket booking subscriptions only receive their own user or salon events', () => {
  const booking = { userId: 'user-7', salonId: 'salon-3' };

  assert.equal(socketCanReceiveBooking({ role: 'client', userId: '7' }, booking), true);
  assert.equal(socketCanReceiveBooking({ role: 'client', userId: '8' }, booking), false);
  assert.equal(socketCanReceiveBooking({ role: 'merchant', salonId: 'salon-3' }, booking), true);
  assert.equal(socketCanReceiveBooking({ role: 'merchant', salonId: 'salon-4' }, booking), false);
  assert.equal(socketCanReceiveBooking({ role: 'admin' }, booking), true);
  assert.equal(socketCanReceiveBooking(null, booking), false);
});

test('isAllowedOrigin only allows the production frontend', () => {
  assert.equal(isAllowedOrigin('http://localhost:61234'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:61234'), false);
  assert.equal(isAllowedOrigin('https://oss.hothaircc.cn'), true);
  assert.equal(isAllowedOrigin('http://oss.hothair.top'), false);
  assert.equal(isAllowedOrigin('http://example.com'), false);
});

test('production trusts one proxy hop by default while explicit topology wins', () => {
  assert.equal(resolveTrustProxyHops(undefined, 'production'), 1);
  assert.equal(resolveTrustProxyHops(undefined, 'development'), 0);
  assert.equal(resolveTrustProxyHops('2', 'production'), 2);
  assert.equal(resolveTrustProxyHops('invalid', 'production'), 1);
});

test('merchant salon payload merges pending content from a real Mongoose document', async () => {
  const originalSalonFindOne = Salon.findOne;
  const originalStaffFind = StaffProfile.find;
  const salon = new Salon({
    id: 'salon-pending',
    name: '已发布店名',
    staffIds: [],
    services: [],
    pendingContent: {
      name: '待审核店名',
      fullDescription: '待审核详情',
    },
  });
  const originalBookingFind = Booking.find;
  let salonProjection;
  Salon.findOne = () => ({ async select(value) { salonProjection = value; return salon; } });
  StaffProfile.find = () => ({ lean: async () => [] });
  Booking.find = () => emptyReviewQuery();

  try {
    const payload = await buildMerchantSalonPayload(salon.id);
    assert.equal(salonProjection, '+ratingStats');
    assert.equal(payload.name, '待审核店名');
    assert.equal(payload.fullDescription, '待审核详情');
    assert.equal(Object.hasOwn(payload, '$__parent'), false);
    assert.equal(Object.hasOwn(payload, '_doc'), false);
  } finally {
    Salon.findOne = originalSalonFindOne;
    StaffProfile.find = originalStaffFind;
    Booking.find = originalBookingFind;
  }
});

test('stripSensitiveSalonFields removes license fields from public salon payloads', () => {
  const payload = stripSensitiveSalonFields({
    id: '1',
    name: 'Hot Hair',
    licenseUrl: 'licenses/license.png',
    legalPersonIdFrontUrl: 'licenses/legal-person-id-front.png',
    legalPersonIdBackUrl: 'licenses/legal-person-id-back.png',
    addressProofUrl: 'licenses/address-proof.png',
    licenseStatus: 'pending',
    licenseRejectReason: 'bad image',
    licenseSubmittedAt: new Date(),
    licenseReviewedAt: new Date(),
    pendingContent: { name: 'unreviewed' },
    contentRejectReason: 'internal reason',
    bookingCreationFence: 42,
  });

  assert.deepEqual(payload, { id: '1', name: 'Hot Hair', isFeatured: false });
});

test('content review only covers merchant text and uploaded images', () => {
  const current = {
    name: '店铺',
    description: '介绍',
    fullDescription: '详情',
    promoImages: ['cover.jpg', 'detail.jpg'],
    services: [{ id: 'S1', name: '剪发', note: '备注', imageUrl: 'service.jpg' }],
    staff: [{ id: 'P1', name: '理发师', bio: '简介', imageUrl: 'staff.jpg' }],
  };

  assert.equal(hasReviewableContentChanges(current, {
    phone: '13800000000',
    openingHours: '09:00 - 21:00',
    closedDates: ['2026-07-20'],
    services: [{ id: 'S1', priceFen: 80000, durationMinutes: 60, tagIds: ['wash_cut_blow'] }],
    staff: [{ id: 'P1', roleId: 'store_manager', experience: '10年', extraServiceFeeFen: 20000 }],
  }), false);
  assert.equal(hasReviewableContentChanges(current, { address: '新地址' }), true);
  assert.equal(hasReviewableContentChanges(current, { description: '新介绍' }), true);
  assert.equal(hasReviewableContentChanges(current, {
    services: [{ id: 'S1', note: '新备注' }],
  }), true);
  assert.equal(hasReviewableContentChanges(current, {
    services: [{ id: 'S1', promotionEnabled: true }],
  }), false);
  assert.equal(hasReviewableContentChanges({
    ...current,
    services: [{ ...current.services[0], promotionEnabled: true }],
  }, {
    services: [{ ...current.services[0], promotionEnabled: false }],
  }), false);
  assert.equal(hasReviewableContentChanges({
    ...current,
    services: [{ ...current.services[0], promotionEnabled: true, tagIds: ['men'] }],
  }, {
    services: [{ ...current.services[0] }],
  }), false);
  assert.equal(hasReviewableContentChanges({
    ...current,
    services: [{ ...current.services[0], promotionEnabled: true, tagIds: ['women'] }],
  }, {
    services: [{ ...current.services[0], promotionEnabled: true, tagIds: ['men'] }],
  }), false);
  assert.equal(hasReviewableContentChanges(current, {
    promoImages: ['detail.jpg', 'cover.jpg'],
  }), false);
  assert.equal(hasReviewableContentChanges(current, { promoImages: ['new-cover.jpg'] }), true);
});

test('admin promotion review approves only the selected service', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    put() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const salon = new Salon({
    id: 'promotion-admin-review',
    services: [
      {
        id: 'S1', name: '男士精剪', promotionReviewStatus: 'pending',
        tagIds: ['men'], priceFen: 8000, durationMinutes: 60,
      },
      {
        id: 'S2', name: '女士精剪', promotionReviewStatus: 'pending',
        tagIds: ['women'], priceFen: 9000, durationMinutes: 60,
      },
    ],
  });
  salon.save = async () => salon;
  registerAdminRoutes(app, {
    MerchantUser: {
      findOne() { return { async lean() { return { id: 'merchant-1', salonId: salon.id }; } }; },
    },
    Salon: { async findOne() { return salon; } },
    async buildAdminMerchantPayload() { return { id: 'merchant-1' }; },
    rateLimits: { upload: [] },
  });

  const response = {
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; },
  };
  await routes.get('/api/admin/merchants/:id/services/:serviceId/promotion')(
    {
      params: { id: 'merchant-1', serviceId: 'S1' },
      body: { action: 'approve' },
    },
    response,
  );

  assert.equal(salon.services[0].promotionEnabled, true);
  assert.equal(salon.services[0].promotionReviewStatus, 'approved');
  assert.equal(salon.services[1].promotionEnabled, false);
  assert.equal(salon.services[1].promotionReviewStatus, 'pending');
  assert.deepEqual(response.body, { merchant: { id: 'merchant-1' } });
});

test('reordering existing promo images publishes directly without review', async () => {
  const salon = new Salon({
    id: 'salon-reorder-images',
    images: ['a.jpg', 'b.jpg', 'c.jpg'],
    promoImages: ['a.jpg', 'b.jpg', 'c.jpg'],
  });
  const payload = { promoImages: ['c.jpg', 'a.jpg', 'b.jpg'] };

  await applyDirectSalonContent(salon, payload);

  assert.deepEqual(salon.promoImages, payload.promoImages);
  assert.deepEqual(salon.images, payload.promoImages);
  assert.equal(hasReviewableContentChanges(salon, payload), false);
});

test('turning off service promotion publishes directly without review', async () => {
  const salon = new Salon({
    id: 'salon-disable-service-promotion',
    services: [{
      id: 'S1',
      name: '男士精剪',
      promotionEnabled: true,
      tagIds: ['men'],
      priceFen: 8000,
      durationMinutes: 60,
      imageUrl: 'service.jpg',
    }],
  });

  await applyDirectSalonContent(salon, {
    services: [{ ...salon.services[0].toObject(), promotionEnabled: false }],
  });

  assert.equal(salon.services[0].promotionEnabled, false);
  assert.equal(salon.services[0].promotionReviewStatus, 'unsubmitted');
});

test('changing an approved promotion category sends it back to promotion review', async () => {
  const salon = new Salon({
    id: 'salon-change-promotion-category',
    services: [{
      id: 'S1',
      name: '男士精剪',
      promotionEnabled: true,
      promotionReviewStatus: 'approved',
      tagIds: ['men'],
      priceFen: 8000,
      durationMinutes: 60,
    }],
  });

  await applyDirectSalonContent(salon, {
    services: [{ ...salon.services[0].toObject(), tagIds: ['women'] }],
  });

  assert.deepEqual([...salon.services[0].tagIds], ['women']);
  assert.equal(salon.services[0].promotionEnabled, false);
  assert.equal(salon.services[0].promotionReviewStatus, 'pending');
});

test('merchant deletions publish immediately while additions and edits stay in review', async () => {
  const salon = new Salon({
    id: 'salon-delete-content',
    image: 'cover.jpg',
    images: ['a.jpg', 'b.jpg'],
    promoImages: ['a.jpg', 'b.jpg'],
    services: [
      { id: 'S1', name: '剪发', tagIds: ['wash_cut_blow'], priceFen: 8000, durationMinutes: 30, note: '旧备注', imageUrl: 'old.jpg' },
      { id: 'S2', name: '染发', tagIds: ['color'], priceFen: 12000, durationMinutes: 60, note: '', imageUrl: 'dye.jpg' },
    ],
  });
  const payload = {
    promoImages: ['a.jpg', 'new.jpg'],
    services: [{
      id: 'S1',
      name: '新名称',
      tagIds: ['wash_cut_blow'],
      priceFen: 9000,
      durationMinutes: 30,
      note: '新备注',
      imageUrl: '',
    }],
  };

  await applyDirectSalonContent(salon, payload);
  assert.deepEqual(salon.promoImages, ['a.jpg']);
  assert.deepEqual(salon.images, ['a.jpg']);
  assert.equal(salon.services.length, 1);
  assert.equal(salon.services[0].name, '剪发');
  assert.equal(salon.services[0].note, '旧备注');
  assert.equal(salon.services[0].imageUrl, '');
  assert.equal(salon.services[0].priceFen, 9000);

  const liveContent = {
    image: salon.image,
    promoImages: [...salon.promoImages],
    services: salon.services.map(service => service.toObject()),
    staff: [],
  };
  const draft = await buildContentDraft(salon, payload, liveContent);
  assert.equal(hasReviewableContentChanges(liveContent, draft), true);
  assert.deepEqual(draft.promoImages, ['a.jpg', 'new.jpg']);
  assert.equal(draft.services[0].name, '新名称');
  assert.equal(draft.services[0].note, '新备注');

  const deletionSalon = new Salon({
    id: 'salon-delete-only',
    images: ['only.jpg'],
    promoImages: ['only.jpg'],
    services: [{
      id: 'S3',
      name: '护理',
      tagIds: ['care'],
      priceFen: 6000,
      durationMinutes: 30,
      note: '',
      imageUrl: 'care.jpg',
    }],
  });
  const deletionPayload = { promoImages: [], services: [] };
  await applyDirectSalonContent(deletionSalon, deletionPayload);
  const deletionLive = {
    promoImages: [...deletionSalon.promoImages],
    services: deletionSalon.services.map(service => service.toObject()),
    staff: [],
  };
  const deletionDraft = await buildContentDraft(deletionSalon, deletionPayload, deletionLive);
  assert.equal(hasReviewableContentChanges(deletionLive, deletionDraft), false);
});

test('merchant salon route publishes weekly and exceptional closures without review', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const salon = new Salon({
    id: 'salon-delete-pending',
    name: '门店',
    address: '地址',
    description: '介绍',
    fullDescription: '详情',
    image: 'cover.jpg',
    images: ['approved.jpg', 'second.jpg'],
    promoImages: ['approved.jpg', 'second.jpg'],
    weeklyClosedDays: [],
    afterSalesPolicyIds: [],
    services: [],
    staffIds: [],
    contentReviewStatus: 'pending',
    pendingContent: {
      name: '门店',
      address: '地址',
      description: '介绍',
      fullDescription: '详情',
      image: 'cover.jpg',
      images: ['approved.jpg', 'second.jpg', 'pending.jpg'],
      promoImages: ['approved.jpg', 'second.jpg', 'pending.jpg'],
      services: [],
      staff: [],
    },
  });
  salon.save = async () => salon;
  const originalStaffFind = StaffProfile.find;
  StaffProfile.find = () => ({ lean: async () => [] });

  const livePayload = () => ({
    name: salon.name,
    address: salon.address,
    description: salon.description,
    fullDescription: salon.fullDescription,
    image: salon.image,
    images: [...salon.images],
    promoImages: [...salon.promoImages],
    openingHours: salon.openingHours,
    acceptsSameDayBooking: salon.acceptsSameDayBooking,
    weeklyClosedDays: [...salon.weeklyClosedDays],
    afterSalesPolicyIds: [...salon.afterSalesPolicyIds],
    closedDates: [...salon.closedDates],
    phone: salon.phone,
    services: salon.services.map(service => service.toObject()),
    staff: [],
  });
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    validateSalonStaffIds: async () => '',
    applyDirectSalonContent,
    buildContentDraft,
    buildSalonDetail: async () => livePayload(),
    hasReviewableContentChanges,
    buildMerchantSalonPayload: async () => ({
      ...livePayload(),
      contentReviewStatus: salon.contentReviewStatus,
    }),
    INPUT_LIMITS,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let response;
  try {
    let invalidStatus;
    await routes.get('/api/merchant/salon')(
      {
        merchantUser: { salonId: salon.id },
        body: { ...livePayload(), afterSalesPolicyIds: ['unsupported-policy'] },
      },
      {
        status(value) { invalidStatus = value; return this; },
        json() {},
      },
    );
    assert.equal(invalidStatus, 400);

    await routes.get('/api/merchant/salon')(
      {
        merchantUser: { salonId: salon.id },
        body: {
          ...livePayload(),
          weeklyClosedDays: [1, 3],
          afterSalesPolicyIds: ['haircut_7_day_adjustment', 'color_perm_15_day_redo', 'no_active_sales', 'unsatisfied_no_charge', 'no_hidden_charges'],
          closedDates: ['2026-09-15'],
          images: ['second.jpg', 'approved.jpg'],
          promoImages: ['second.jpg', 'approved.jpg'],
        },
      },
      { status() { return this; }, json(value) { response = value; } },
    );
  } finally {
    StaffProfile.find = originalStaffFind;
  }

  assert.equal(salon.pendingContent, undefined);
  assert.equal(salon.contentReviewStatus, 'approved');
  assert.deepEqual(salon.weeklyClosedDays, [1, 3]);
  assert.deepEqual(salon.afterSalesPolicyIds, ['haircut_7_day_adjustment', 'color_perm_15_day_redo', 'no_active_sales', 'unsatisfied_no_charge', 'no_hidden_charges']);
  assert.deepEqual(salon.closedDates, ['2026-09-15']);
  assert.deepEqual(response.promoImages, ['second.jpg', 'approved.jpg']);
});

test('merchant qualification submission stores all required direct-upload documents', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const salon = {
    id: 'salon-1',
    async save() {},
  };
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    async verifyMerchantQualificationObjects() {},
    privateImageUrl: value => `private:${value}`,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let response;
  await routes.get('/api/merchant/qualification')(
    {
      merchantUser: { id: 'merchant-1', salonId: 'salon-1' },
      body: {
        licenseUrl: 'licenses/merchant/license.png',
        legalPersonIdFrontUrl: 'licenses/merchant/legal-person-id-front.png',
        legalPersonIdBackUrl: 'licenses/merchant/legal-person-id-back.png',
        addressProofUrl: 'licenses/merchant/address-proof.png',
      },
    },
    { status() { return this; }, json(value) { response = value; } },
  );

  assert.equal(salon.licenseUrl, 'licenses/merchant/license.png');
  assert.equal(salon.legalPersonIdFrontUrl, 'licenses/merchant/legal-person-id-front.png');
  assert.equal(salon.legalPersonIdBackUrl, 'licenses/merchant/legal-person-id-back.png');
  assert.equal(salon.addressProofUrl, 'licenses/merchant/address-proof.png');
  assert.equal(salon.licenseStatus, 'pending');
  assert.equal(response.legalPersonIdFrontUrl, 'private:licenses/merchant/legal-person-id-front.png');
  assert.equal(response.legalPersonIdBackUrl, 'private:licenses/merchant/legal-person-id-back.png');
  assert.equal(response.addressProofUrl, 'private:licenses/merchant/address-proof.png');
});

test('merchant qualification submission requires only a business license', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const salon = { id: 'license-only', async save() {} };
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    async verifyMerchantQualificationObjects() {},
    privateImageUrl: value => value,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });
  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };

  await routes.get('/api/merchant/qualification')({
    merchantUser: { id: 'merchant-1', salonId: salon.id },
    body: { licenseUrl: 'licenses/merchant/license.png' },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(salon.licenseUrl, 'licenses/merchant/license.png');
  assert.equal(salon.licenseStatus, 'pending');
});

test('admin can approve a merchant with only a business license', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method,
    (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  const user = { id: 'merchant-1', salonId: 'license-only' };
  const salon = { id: user.salonId, licenseUrl: 'licenses/merchant/license.png', async save() {} };
  registerAdminRoutes(app, {
    MerchantUser: { findOne: () => ({ lean: async () => user }) },
    Salon: { async findOne() { return salon; } },
    async buildAdminMerchantPayload() { return { licenseStatus: salon.licenseStatus }; },
    rateLimits: { upload: [] },
  });
  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };

  await routes.get('patch:/api/admin/merchants/:id/license')({
    params: { id: user.id },
    body: { action: 'approve' },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(salon.licenseStatus, 'approved');
});

test('merchant upload signing is scoped to the authenticated merchant', async () => {
  const routes = new Map();
  const app = {
    get() {},
    patch() {},
    delete() {},
    use() {},
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  let signedRequest;
  registerMerchantRoutes(app, {
    createMerchantUploadPolicies(request) {
      signedRequest = request;
      return [{ objectName: 'uploads/merchant/image.jpg' }];
    },
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let response;
  await routes.get('/api/merchant/uploads/sign')(
    {
      merchantUser: { id: 'merchant-1' },
      body: { type: 'public', files: [{ fileName: 'image.jpg', contentType: 'image/jpeg', size: 10 }] },
    },
    { status() { return this; }, json(value) { response = value; } },
  );

  assert.equal(signedRequest.userId, 'merchant-1');
  assert.equal(signedRequest.type, 'public');
  assert.deepEqual(response, { uploads: [{ objectName: 'uploads/merchant/image.jpg' }] });
});

test('merchant qualification accepts only verified direct-upload objects', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const salon = {
    id: 'salon-1',
    licenseUrl: 'licenses/old-license.png',
    legalPersonIdFrontUrl: 'licenses/id-front.png',
    legalPersonIdBackUrl: 'licenses/id-back.png',
    addressProofUrl: 'licenses/address.png',
    async save() {},
  };
  let verified;
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    async verifyMerchantQualificationObjects(request) { verified = request; },
    privateImageUrl: value => value,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  await routes.get('/api/merchant/qualification')(
    {
      merchantUser: { id: 'merchant-1', salonId: 'salon-1' },
      body: { licenseUrl: 'licenses/merchant-owner/new-license.png' },
    },
    { status() { return this; }, json() {} },
  );

  assert.deepEqual(verified, {
    userId: 'merchant-1',
    objectNames: ['licenses/merchant-owner/new-license.png'],
  });
  assert.equal(salon.licenseUrl, 'licenses/merchant-owner/new-license.png');
});

test('admin merchant creation helper is wired into route context', () => {
  assert.equal(typeof ensureSalonForMerchant, 'function');
});

test('admin merchant creation rejects a salon already owned by another account', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method,
    (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  let created = false;
  let ensured = false;
  registerAdminRoutes(app, {
    MerchantUser: {
      async findOne(query) {
        if (query.username) return null;
        if (query.salonId === '701109') return { username: 'existing-merchant' };
        return null;
      },
      async create() { created = true; },
    },
    async ensureSalonForMerchant() { ensured = true; },
    normalizeDeposit: value => Number(value),
    normalizeSalonTags,
    rateLimits: { upload: [] },
  });
  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };

  await routes.get('post:/api/admin/merchants')({
    body: {
      username: 'merchant041945',
      displayName: 'merchant041945',
      password: 'fixture-pass7',
      salonId: '701109',
      deposit: '0',
      tags: [],
    },
  }, response);

  assert.equal(response.statusCode, 409);
  assert.equal(response.body.message, '该店铺 ID 已关联其他商家账号');
  assert.equal(ensured, false);
  assert.equal(created, false);
});

test('admin merchant deletion removes only the account and revokes its session', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method,
    (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  const user = {
    id: 'merchant-delete',
    salonId: 'salon-preserved',
    sessionTokenHash: 'session-hash',
  };
  let revokedSessionHash = '';
  registerAdminRoutes(app, {
    MerchantUser: {
      async findOneAndDelete(query) {
        assert.deepEqual(query, { id: user.id });
        return user;
      },
    },
    async revokeSessionHash(value) { revokedSessionHash = value; },
    rateLimits: { upload: [] },
  });
  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return body; },
  };

  await routes.get('delete:/api/admin/merchants/:id')({
    params: { id: user.id },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { ok: true });
  assert.equal(revokedSessionHash, user.sessionTokenHash);
});

test('approving a review publishes moderated images before making it public', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    review: { reviewStatus: 'pending', imageUrls: ['moderation/review-1.png'] },
    markModified() {},
    async save() {},
  };
  const published = [];
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    async publishModeratedImage(name) {
      published.push(name);
      return 'https://public.example/uploads/review-1.png';
    },
    async deleteModeratedImages() {},
    rateLimits: { login: [], upload: [] },
  });

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'review', action: 'approve' } },
    { json() {} },
  );

  assert.deepEqual(published, ['moderation/review-1.png']);
  assert.equal(booking.review.reviewStatus, 'approved');
  assert.deepEqual(booking.review.imageUrls, ['https://public.example/uploads/review-1.png']);
  // Moderating the review itself changes which reviews count towards the stylist's stored rating.
  assert.deepEqual(refreshedRatings, [['staff-1']]);
});

test('approving a review edit replaces the public review only after approval', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const original = {
    id: 'review-1',
    bookingId: 'BK-1',
    comment: '原评论',
    rating: 4,
    tags: ['善于沟通'],
    reviewStatus: 'approved',
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    reviewed: true,
    review: {
      ...original,
      pendingEdit: {
        ...original,
        comment: '修改后评论',
        rating: 5,
        imageUrls: ['moderation/new.png'],
        reviewStatus: 'pending',
      },
    },
    markModified() {},
    async save() {},
  };
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    async publishModeratedImage() { return 'https://public.example/new.png'; },
    async deleteModeratedImages() {},
    rateLimits: { login: [], upload: [] },
  });

  assert.equal(booking.review.comment, '原评论');
  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'reviewEdit', action: 'approve' } },
    { status() { return this; }, json() {} },
  );

  assert.equal(booking.review.comment, '修改后评论');
  assert.equal(booking.review.pendingEdit, undefined);
  // Moderating the review itself changes which reviews count towards the stylist's stored rating.
  assert.deepEqual(refreshedRatings, [['staff-1']]);
});

test('rejecting a review keeps moderated images for preview and later approval', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    review: { reviewStatus: 'pending', imageUrls: ['moderation/review-1.png'] },
    markModified() {},
    async save() {},
  };
  let deleted = false;
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    async deleteModeratedImages() { deleted = true; },
    async getStaffById() { return null; },
    rateLimits: { login: [], upload: [] },
  });

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'review', action: 'reject' } },
    { json() {} },
  );

  assert.equal(deleted, false);
  assert.equal(booking.review.reviewStatus, 'rejected');
  assert.deepEqual(booking.review.imageUrls, ['moderation/review-1.png']);
  // Moderating the review itself changes which reviews count towards the stylist's stored rating.
  assert.deepEqual(refreshedRatings, [['staff-1']]);
});

test('deleting an approved review removes the single booking review', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    reviewed: true,
    review: { id: 'review-1', bookingId: 'BK-1', reviewStatus: 'approved', imageUrls: [] },
    markModified() {},
    async save() {},
  };
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    async publishModeratedImage(name) { return name; },
    async deleteModeratedImages() {},
    rateLimits: { login: [], upload: [] },
  });

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'review', action: 'delete' } },
    { json() {} },
  );

  assert.equal(booking.review, undefined);
  assert.equal(booking.reviewed, false);
  // Moderating the review itself changes which reviews count towards the stylist's stored rating.
  assert.deepEqual(refreshedRatings, [['staff-1']]);
});

test('merchant review replies are scoped to the authenticated merchant salon', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, handler) { routes.set(path, handler); },
  };
  let query;
  registerMerchantRoutes(app, {
    Booking: {
      findOne(value) {
        query = value;
        return null;
      },
    },
    INPUT_LIMITS: { reviewReply: 1000 },
    rateLimits: {
      login: [],
      booking: [],
      merchantBooking: [],
      publicRead: [],
      upload: [],
    },
  });

  let status;
  await routes.get('/api/merchant/bookings/:id/review-reply')(
    {
      body: { reply: '谢谢您的评价' },
      params: { id: 'BK-1' },
      merchantUser: { salonId: 'salon-7' },
    },
    {
      status(value) { status = value; return this; },
      json() {},
    },
  );

  assert.deepEqual(query, { id: 'BK-1', salonId: 'salon-7' });
  assert.equal(status, 404);
});

test('merchant review replies stay pending without replacing the public reply', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, handler) { routes.set(path, handler); },
  };
  const booking = new Booking({
    id: 'BK-1',
    salonId: 'salon-7',
    staffId: 'staff-1',
    serviceId: 'service-1',
    startTime: new Date('2030-01-01T10:00:00Z'),
    reviewed: true,
    review: {
      id: 'review-1',
      comment: '原评价',
      rating: 5,
      reviewStatus: 'approved',
      merchantReply: { content: '旧回复', reviewStatus: 'approved' },
    },
  });
  booking.save = async () => booking;
  registerMerchantRoutes(app, {
    Booking: { async findOne() { return booking; } },
    INPUT_LIMITS: { reviewReply: 1000 },
    normalizeMerchantBooking: value => value,
    broadcastBookingEvent() {},
    rateLimits: {
      login: [], booking: [], merchantBooking: [], publicRead: [], upload: [],
    },
  });

  await routes.get('/api/merchant/bookings/:id/review-reply')(
    {
      body: { reply: '新回复' },
      params: { id: 'BK-1' },
      merchantUser: { salonId: 'salon-7' },
    },
    { json() {} },
  );

  assert.equal(booking.review.comment, '原评价');
  assert.equal(booking.review.merchantReply.content, '旧回复');
  assert.equal(booking.review.pendingMerchantReply.content, '新回复');
  assert.equal(booking.review.pendingMerchantReply.reviewStatus, 'pending');
});

test('approving a merchant reply publishes it without changing the user review status', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    review: {
      id: 'review-1',
      bookingId: 'BK-1',
      reviewStatus: 'approved',
      merchantReply: { content: '旧回复', reviewStatus: 'approved' },
      pendingMerchantReply: { content: '新回复', reviewStatus: 'pending' },
    },
    markModified() {},
    async save() {},
  };
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    rateLimits: { login: [], upload: [] },
  });

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'reviewReply', action: 'approve' } },
    { status() { return this; }, json() {} },
  );

  assert.equal(booking.review.reviewStatus, 'approved');
  assert.equal(booking.review.pendingMerchantReply, undefined);
  assert.equal(booking.review.merchantReply.content, '新回复');
  assert.equal(booking.review.merchantReply.reviewStatus, 'approved');
  // Merchant replies never change ratings.
  assert.deepEqual(refreshedRatings, []);
});

test('rejecting an approved merchant reply hides it without rejecting the user review', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = {
    id: 'BK-1',
    staffId: 'staff-1',
    review: {
      id: 'review-1',
      bookingId: 'BK-1',
      reviewStatus: 'approved',
      merchantReply: { content: '需要下架', reviewStatus: 'approved' },
    },
    markModified() {},
    async save() {},
  };
  const refreshedRatings = [];
  registerAdminRoutes(app, {
    async refreshStaffRatingSummaries(ids) { refreshedRatings.push(ids); },
    Booking: { async findOne() { return booking; } },
    rateLimits: { login: [], upload: [] },
  });

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'reviewReply', action: 'reject' } },
    { status() { return this; }, json() {} },
  );

  assert.equal(booking.review.reviewStatus, 'approved');
  assert.equal(booking.review.merchantReply.reviewStatus, 'rejected');
  assert.equal(normalizeBooking(booking).review.merchantReply, undefined);

  await routes.get('/api/admin/user-images')(
    { body: { bookingId: 'BK-1', type: 'reviewReply', action: 'approve' } },
    { status() { return this; }, json() {} },
  );

  assert.equal(booking.review.reviewStatus, 'approved');
  assert.equal(booking.review.merchantReply.reviewStatus, 'approved');
  // Merchant replies never change ratings.
  assert.deepEqual(refreshedRatings, []);
});

test('client booking payloads hide pending merchant replies', () => {
  const booking = {
    status: 'completed',
    review: {
      merchantReply: { content: '已通过', reviewStatus: 'approved' },
      pendingMerchantReply: { content: '待审核', reviewStatus: 'pending' },
      pendingEdit: { comment: '待审核修改', reviewStatus: 'pending' },
    },
  };

  assert.equal(normalizeBooking(booking).review.pendingMerchantReply, undefined);
  assert.equal(normalizeBooking(booking).review.pendingEdit, undefined);
  assert.equal(normalizeBooking(booking).review.merchantReply.content, '已通过');
  assert.equal(normalizeMerchantBooking(booking).review.pendingMerchantReply.content, '待审核');
});

test('client reviews are scoped to the authenticated user and include booking context', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    patch(path, ...handlers) { routes.set(`PATCH ${path}`, handlers.at(-1)); },
    put() {},
    delete() {},
  };
  let reviewQuery;
  const cursor = {
    select() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    async lean() {
      return [{
        id: 'BK-1',
        userId: 'user-1',
        salonName: 'Hot Hair',
        staffName: 'Alice',
        serviceName: 'Cut',
        review: { rating: 5, comment: 'Great', imageUrls: ['moderation/review/a.jpg'] },
      }];
    },
  };
  registerClientRoutes(app, {
    Booking: {
      find(query) { reviewQuery = query; return cursor; },
      async countDocuments() { return 1; },
    },
    normalizeBooking: booking => booking,
    normalizePagination: () => ({ page: 1, limit: 50, skip: 0 }),
    setPaginationHeaders() {},
    userIdAliases: id => [id],
    privateImageUrl: value => `signed:${value}`,
    requireClientAuth() {},
    rateLimits: { upload: [], login: [] },
  });
  let payload;
  await routes.get('GET /api/auth/reviews')(
    { clientUser: { id: 'user-1' }, query: {} },
    { json(value) { payload = value; } },
  );

  assert.deepEqual(reviewQuery.userId, { $in: ['user-1'] });
  assert.equal(payload[0].bookingId, 'BK-1');
  assert.equal(payload[0].salonName, 'Hot Hair');
  assert.deepEqual(payload[0].imageUrls, ['signed:moderation/review/a.jpg']);
});

test('client avatar upload signs one private moderated object for the authenticated user', async () => {
  const routes = new Map();
  const app = {
    get() {},
    patch() {},
    put() {},
    delete() {},
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  let signRequest;
  registerClientRoutes(app, {
    createModeratedUploadPolicies(request) {
      signRequest = request;
      return [{ objectName: 'moderation/avatar/user-1/avatar.jpg', uploadUrl: 'https://private.example' }];
    },
    requireClientAuth() {},
    rateLimits: { upload: [], login: [] },
  });
  let payload;
  await routes.get('/api/uploads/avatar/sign')(
    {
      clientUser: { id: 'user-1' },
      body: { files: [{ fileName: 'avatar.jpg', contentType: 'image/jpeg', size: 10 }] },
    },
    { json(value) { payload = value; } },
  );

  assert.equal(signRequest.type, 'avatar');
  assert.equal(signRequest.userId, 'user-1');
  assert.equal(signRequest.files.length, 1);
  assert.equal(payload.upload.url, 'moderation/avatar/user-1/avatar.jpg');
  assert.equal(payload.upload.uploadUrl, 'https://private.example');
});

test('client profile keeps the approved avatar while a real Mongoose document stores the pending avatar', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    put() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const user = new ClientUser({
    id: 'user-1',
    account: '13800138000',
    displayName: '旧昵称',
    avatarUrl: 'https://cdn.example/approved.jpg',
    authProvider: 'wechat',
  });
  user.save = async () => user;
  let verified;
  registerClientRoutes(app, {
    ClientUser: { async findOne() { return user; } },
    async verifyModeratedImageObjects(request) { verified = request; return request.objectNames; },
    async deleteModeratedImages() {},
    buildClientUserPayload: value => ({
      avatarUrl: value.avatarUrl,
      avatarReviewStatus: value.avatarReviewStatus,
    }),
    privateImageUrl: value => value ? `signed:${value}` : '',
    sessionTokenFromRequest: () => 'token',
    rateLimits: { upload: [] },
  });

  let payload;
  await routes.get('/api/auth/profile')(
    {
      clientUser: { id: 'user-1' },
      body: { displayName: '新昵称', avatarUrl: 'moderation/avatar/user-1/new.jpg' },
    },
    { status() { return this; }, json(value) { payload = value; } },
  );

  assert.equal(verified.type, 'avatar');
  assert.deepEqual(verified.objectNames, ['moderation/avatar/user-1/new.jpg']);
  assert.equal(user.avatarUrl, 'https://cdn.example/approved.jpg');
  assert.equal(user.pendingAvatarUrl, 'moderation/avatar/user-1/new.jpg');
  assert.equal(user.avatarReviewStatus, 'pending');
  assert.equal(payload.user.avatarUrl, 'https://cdn.example/approved.jpg');
  assert.equal(payload.user.pendingAvatarUrl, 'signed:moderation/avatar/user-1/new.jpg');
});

test('admin approval publishes a pending avatar before replacing the approved avatar', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    put() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const user = new ClientUser({
    id: 'user-1',
    account: '13800138000',
    displayName: '用户',
    avatarUrl: 'https://cdn.example/old.jpg',
    pendingAvatarUrl: 'moderation/avatar/user-1/new.jpg',
    avatarReviewStatus: 'pending',
    authProvider: 'wechat',
  });
  let updateQuery;
  registerAdminRoutes(app, {
    ClientUser: {
      async findOne() { return user; },
      async findOneAndUpdate(query, update) {
        updateQuery = query;
        user.set(update.$set);
        return user;
      },
    },
    async publishModeratedImage(objectName) {
      assert.equal(objectName, 'moderation/avatar/user-1/new.jpg');
      return 'https://cdn.example/new.jpg';
    },
    async deleteModeratedImages() {},
    buildClientUserPayload: value => ({
      avatarUrl: value.avatarUrl,
      avatarReviewStatus: value.avatarReviewStatus,
    }),
    rateLimits: { upload: [] },
  });

  let payload;
  await routes.get('/api/admin/users/:id/avatar')(
    { params: { id: 'user-1' }, body: { action: 'approve' } },
    { status() { return this; }, json(value) { payload = value; } },
  );

  assert.equal(updateQuery.pendingAvatarUrl, 'moderation/avatar/user-1/new.jpg');
  assert.equal(updateQuery.avatarReviewStatus, 'pending');
  assert.equal(user.avatarUrl, 'https://cdn.example/new.jpg');
  assert.equal(user.pendingAvatarUrl, '');
  assert.equal(user.avatarReviewStatus, 'approved');
  assert.equal(payload.user.avatarUrl, 'https://cdn.example/new.jpg');
});

test('editing a review stores a pending draft without changing the approved review', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    use() {},
    delete() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const originalReview = {
    id: 'review-1',
    bookingId: 'BK-1',
    comment: '原评论',
    rating: 4,
    tags: ['善于沟通'],
    imageUrls: ['https://public.example/old.jpg'],
    reviewStatus: 'approved',
  };
  const booking = new Booking({
    id: 'BK-1',
    userId: 'user-1',
    review: { ...originalReview },
  });
  let updateQuery;
  let update;
  registerClientBookingRoutes(app, {
    Booking: {
      async findOne() { return booking; },
      async findOneAndUpdate(query, value) {
        updateQuery = query;
        update = value;
        return { ...booking.toObject(), review: { ...originalReview, pendingEdit: value.$set['review.pendingEdit'] } };
      },
    },
    userIdAliases: id => [id],
    normalizeUserId: value => value,
    async verifyModeratedImageObjects() { return ['moderation/new.jpg']; },
    async deleteModeratedImages() {},
    normalizeBooking: value => value,
    broadcastBookingEvent() {},
    INPUT_LIMITS: { review: 1000 },
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  await routes.get('/api/bookings/:id/review')(
    {
      clientUser: { id: 'user-1' },
      params: { id: 'BK-1' },
      body: {
        rating: 5,
        comment: '修改后评论',
        retainedImageUrls: ['https://public.example/old.jpg'],
        imageObjects: ['moderation/new.jpg'],
      },
    },
    { status() { return this; }, json() {} },
  );

  assert.equal(booking.review.comment, '原评论');
  assert.equal(updateQuery['review.id'], 'review-1');
  assert.equal(update.$set['review.pendingEdit'].comment, '修改后评论');
  assert.deepEqual(update.$set['review.pendingEdit'].tags, ['善于沟通']);
  assert.equal(update.$set['review.pendingEdit'].reviewStatus, 'pending');

  await routes.get('/api/bookings/:id/review')(
    {
      clientUser: { id: 'user-1' },
      params: { id: 'BK-1' },
      body: {
        rating: 5,
        comment: '再次修改',
        tags: ['技术一流', '服务周到', '接待热情', '守时商家'],
        retainedImageUrls: ['https://public.example/old.jpg'],
        imageObjects: [],
      },
    },
    { status() { return this; }, json() {} },
  );
  assert.deepEqual(update.$set['review.pendingEdit'].tags, ['技术一流', '服务周到', '接待热情', '守时商家']);
});

test('deleting a review returns success even when post-delete cleanup fails', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    patch() {},
    use() {},
    delete(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const booking = new Booking({
    id: 'BK-1',
    userId: 'user-1',
    review: { id: 'review-1', imageUrls: ['https://public.example/old.jpg'] },
  });
  let updateQuery;
  registerClientBookingRoutes(app, {
    Booking: {
      async findOne() { return booking; },
      async findOneAndUpdate(query) {
        updateQuery = query;
        return { ...booking.toObject(), review: undefined };
      },
    },
    userIdAliases: id => [id],
    normalizeUserId: value => value,
    async deleteModeratedImages() { throw new Error('image cleanup failed'); },
    broadcastBookingEvent() { throw new Error('broadcast failed'); },
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let payload;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await routes.get('/api/bookings/:id/review')(
      { clientUser: { id: 'user-1' }, params: { id: 'BK-1' } },
      { json(value) { payload = value; } },
    );
    await Promise.resolve();
  } finally {
    console.error = originalConsoleError;
  }

  assert.deepEqual(payload, { ok: true });
  assert.equal(updateQuery['review.id'], 'review-1');
});

for (const receptionTag of ['好沟通', '接待热情', '守时商家']) test(`concurrent review and complaint submissions only update once (${receptionTag})`, async () => {
  const routes = new Map();
  const app = {
    get() {},
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
    patch() {},
    delete() {},
    use() {},
  };
  const claimed = { review: false, complaint: false };
  const booking = {
    _id: 'mongo-booking-1',
    id: 'BK-1',
    userId: 'user-1',
    userName: 'User',
    status: 'completed',
    reviewed: false,
    complained: false,
    staffId: 'staff-1',
  };
  let submittedReview;
  registerClientBookingRoutes(app, {
    AnalyticsEvent: { async updateOne() {} },
    Booking: {
      async findOne() { return booking; },
      async findOneAndUpdate(query, update) {
        const type = query.reviewed ? 'review' : 'complaint';
        if (claimed[type]) return null;
        claimed[type] = true;
        if (type === 'review') submittedReview = update.$set.review;
        return { ...booking, ...update.$set };
      },
    },
    userIdAliases: userId => [userId],
    normalizeUserId: value => value,
    normalizeBooking: value => value,
    async verifyModeratedImageObjects() { return []; },
    async deleteModeratedImages() {},
    async getStaffById() { return {}; },
    broadcastBookingEvent() {},
    INPUT_LIMITS: { review: 1000, complaint: 2000 },
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });
  const invokeTwice = (path, body) => Promise.all([1, 2].map(async () => {
    const result = { status: 200 };
    await routes.get(path)(
      { clientUser: { id: 'user-1' }, params: { id: 'BK-1' }, body },
      {
        status(value) { result.status = value; return this; },
        json() {},
      },
    );
    return result.status;
  }));

  const invalidReview = { status: 200 };
  await routes.get('/api/bookings/:id/review')(
    {
      clientUser: { id: 'user-1' },
      params: { id: 'BK-1' },
      body: { rating: 5, comment: 'good', tags: ['未知标签'] },
    },
    {
      status(value) { invalidReview.status = value; return this; },
      json() {},
    },
  );
  assert.equal(invalidReview.status, 400);

  const reviewStatuses = await invokeTwice('/api/bookings/:id/review', {
    rating: 5,
    ...(receptionTag === '守时商家' ? { ratings: { environment: 5, technique: 5, service: 5, price: 5 } } : {}),
    comment: 'good',
    tags: ['无推销', '环镜整洁', '效果好评', receptionTag],
    imageObjects: [],
  });
  const complaintStatuses = await invokeTwice('/api/bookings/:id/complaint', { description: 'problem' });

  assert.deepEqual(reviewStatuses.sort(), [201, 409]);
  assert.deepEqual(submittedReview.tags, ['无推销', '环镜整洁', '效果好评', receptionTag]);
  assert.deepEqual(complaintStatuses.sort(), [201, 409]);
});

test('booking cancellation enforces the 24-hour boundary and atomically releases its slot', async (t) => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const session = { id: 'transaction-session' };
  let updateCall;
  let deleteCall;
  let messageCreate;
  let couponReleaseCall;
  let transactionOptions;
  let ended = false;
  const current = {
    id: 'BK-1',
    userId: 'user-1',
    status: 'pending',
    startTime: new Date('2030-01-01T10:00:00+08:00'),
    couponId: 'coupon-1',
    originalAmountFen: 9900,
  };
  const updated = { ...current, status: 'canceled' };

  registerClientBookingRoutes(app, {
    Booking: {
      findOne() { return { session: async () => current }; },
      async findOneAndUpdate(...args) { updateCall = args; return updated; },
    },
    BookingMessage: {
      async create(...args) { messageCreate = args; return args[0]; },
    },
    SlotOccupancy: {
      async deleteOne(...args) { deleteCall = args; },
    },
    UserCoupon: {
      async updateOne(...args) { couponReleaseCall = args; },
    },
    mongoose: {
      async startSession() {
        return Object.assign(session, {
          async withTransaction(work, options) { transactionOptions = options; await work(); },
          async endSession() { ended = true; },
        });
      },
    },
    normalizeUserId: value => value,
    userIdAliases: id => [id],
    normalizeBooking: value => value,
    broadcastBookingEvent() {},
    USER_CANCEL_WINDOW_MS: 24 * 60 * 60 * 1000,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let now;
  t.mock.method(Date, 'now', () => now);
  const cancel = async (status, leadMs) => {
    current.status = status;
    now = current.startTime.getTime() - leadMs;
    const result = { status: 200 };
    await routes.get('/api/bookings/:id/cancel')(
      { clientUser: { id: 'user-1' }, params: { id: 'BK-1' }, body: {} },
      {
        status(code) { result.status = code; return this; },
        json(value) { result.body = value; }
      },
    );
    return result;
  };
  const day = 24 * 60 * 60 * 1000;
  const blocked = await cancel('accepted', day - 1);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /不足24小时/);
  assert.equal(updateCall, undefined);
  assert.equal(deleteCall, undefined);
  assert.equal(couponReleaseCall, undefined);
  assert.equal((await cancel('accepted', day)).status, 200);
  assert.equal(updateCall[0].status, 'accepted');
  assert.equal((await cancel('accepted', day + 1)).status, 200);
  const pending = await cancel('pending', 60 * 60 * 1000);
  assert.equal(pending.status, 200);

  assert.equal(updateCall[0].status, 'pending');
  assert.equal(updateCall[1].$set.canceledBy, 'user');
  assert.equal(updateCall[2].session, session);
  assert.deepEqual(deleteCall, [{ bookingId: 'BK-1' }, { session }]);
  assert.equal(messageCreate[0][0].type, 'canceled');
  assert.equal(messageCreate[1].session, session);
  assert.equal(couponReleaseCall[0].id, 'coupon-1');
  assert.deepEqual(couponReleaseCall[0].$or, [
    { reservedBookingId: 'BK-1' },
    { redeemedBookingId: 'BK-1' },
  ]);
  assert.equal(couponReleaseCall[1].$unset.reservedBookingId, '');
  assert.equal(updateCall[1].$set.couponId, '');
  assert.deepEqual(transactionOptions, {
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
  });
  assert.equal(pending.body.booking.status, 'canceled');
  assert.equal(ended, true);
});

test('booking creation atomically reserves an eligible claimed coupon', async () => {
  const routes = new Map();
  const app = {
    get() {},
    patch() {},
    delete() {},
    use() {},
    post(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const session = {
    async withTransaction(work) { await work(); },
    async endSession() {},
  };
  let couponQuery;
  let couponUpdate;
  let savedBooking;
  let messageCreate;
  let salonStatus = 'online';
  let onlineInTransaction = true;
  let serviceTags = [];
  let legacyServiceTags = [];
  let staffFeeFen = 0;
  let minimumSpendFen = 9900;
  let activeBookings = 0;
  let activeBookingQuery;
  class Booking {
    constructor(value) { Object.assign(this, value); }
    async save(options) {
      assert.equal(options.session, session);
      savedBooking = this;
    }
    static async exists() { return false; }
    static countDocuments(query) {
      activeBookingQuery = query;
      return { async session(value) { assert.equal(value, session); return activeBookings; } };
    }
  }

  registerClientBookingRoutes(app, {
    AnalyticsEvent: { async updateOne() {} },
    Booking,
    BookingMessage: {
      async create(...args) { messageCreate = args; return args[0]; },
    },
    UserCoupon: {
      async findOneAndUpdate(query, update, options) {
        couponQuery = query;
        couponUpdate = update;
        assert.equal(options.session, session);
        return {
          id: 'coupon-1',
          code: 'ABCD-EFGH-IJKL',
          title: '满99减20',
          minimumSpendFen,
          discountFen: 2000,
        };
      },
    },
    SlotOccupancy: {
      async updateOne() {},
    },
    Salon: {
      async updateOne(query, update, options) {
        assert.deepEqual(query, { id: 'salon-1', publishStatus: 'online' });
        assert.deepEqual(update, { $inc: { bookingCreationFence: 1 } });
        assert.equal(options.session, session);
        assert.equal(options.timestamps, false);
        return { matchedCount: onlineInTransaction ? 1 : 0 };
      },
    },
    mongoose: {
      async startSession() { return session; },
    },
    crypto: {
      randomInt() { return 12345678; },
    },
    normalizeUserId: value => value,
    userIdAliases: value => [value],
    getStaffById() {
      return { async lean() { return { id: 'staff-1', name: 'Stylist', extraServiceFeeFen: staffFeeFen }; } };
    },
    getSalonByStaffId() {
      return {
        async lean() {
          return {
            id: 'salon-1',
            name: 'Salon',
            publishStatus: salonStatus,
            openingHours: '09:00-22:00',
            services: [{
              id: 'service-1',
              name: 'Cut',
              tagIds: serviceTags,
              tags: legacyServiceTags,
              priceFen: 12000,
              durationMinutes: 60,
            }],
          };
        },
      };
    },
    parseOpeningHours: () => ({ start: 0, end: 24 * 60 }),
    async findActiveBookingAtTime() { return null; },
    async isStaffUnavailable() { return false; },
    isSalonClosedOnDate: () => false,
    isSameDayBookingBlocked: () => false,
    async getUserPolicy() { return { isBlacklisted: false }; },
    couponDiscountForOrder: (amount, coupon) =>
      amount >= coupon.minimumSpendFen ? coupon.discountFen : null,
    normalizeBooking: value => value,
    broadcastBookingEvent() {},
    INPUT_LIMITS: { note: 500 },
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let status = 200;
  let response;
  await routes.get('/api/bookings')(
    {
      clientUser: { id: 'user-1', displayName: 'User' },
      body: {
        staffId: 'staff-1',
        serviceId: 'service-1',
        startTime: '2030-01-01T10:00:00.000Z',
        couponId: 'coupon-1',
      },
    },
    {
      status(value) { status = value; return this; },
      json(value) { response = value; },
    },
  );

  assert.equal(status, 201);
  assert.equal(couponQuery.id, 'coupon-1');
  assert.deepEqual(couponQuery.userId, { $in: ['user-1'] });
  assert.equal(couponQuery.claimedAt.$exists, true);
  assert.equal(couponUpdate.$set.reservedBookingId, '12345678');
  assert.equal(savedBooking.couponId, 'coupon-1');
  assert.equal(savedBooking.couponDiscountFen, 2000);
  assert.equal(savedBooking.payableAmountFen, 10000);
  assert.equal(messageCreate[0][0].type, 'created');
  assert.equal(messageCreate[1].session, session);
  assert.equal(response.booking.id, '12345678');

  // Replay the released mini-program's request: the server owns all price fields.
  const pricingRequest = {
    clientUser: { id: 'user-1', displayName: 'User' },
    body: {
      salonId: 'salon-1', staffId: 'staff-1', serviceId: 'service-1',
      startTime: '2030-01-01T10:00:00.000+08:00', couponId: 'coupon-1',
    },
  };
  const pricingResponse = {
    status(value) { status = value; return this; }, json(value) { response = value; },
  };
  staffFeeFen = 2000;
  for (const tags of [
    ['wash_cut_blow'], ['color'], ['perm'], ['scalp_care'], ['care'], ['nutrition'],
    ['wash_cut_blow', 'color'], ['color', 'scalp_care'], [],
  ]) {
    serviceTags = tags;
    const expectedFee = tags.length === 0 || tags.join() === 'wash_cut_blow' ? 2000 : 0;
    await routes.get('/api/bookings')(pricingRequest, pricingResponse);
    assert.equal(status, 201);
    assert.equal(savedBooking.staffExtraServiceFeeFen, expectedFee, tags.join());
    assert.equal(response.booking.originalAmountFen, 12000 + expectedFee);
    assert.equal(response.booking.payableAmountFen, 10000 + expectedFee);
  }
  for (const tag of ['染发', '烫发', '头皮护理', '护理', '营养']) {
    serviceTags = [];
    legacyServiceTags = [tag];
    await routes.get('/api/bookings')(pricingRequest, pricingResponse);
    assert.equal(status, 201);
    assert.equal(response.booking.staffExtraServiceFeeFen, 0, `Legacy tag: ${tag}`);
    assert.equal(response.booking.originalAmountFen, 12000);
  }
  legacyServiceTags = [];
  minimumSpendFen = 13000;
  serviceTags = ['color'];
  await routes.get('/api/bookings')(pricingRequest, pricingResponse);
  assert.equal(status, 409, 'Package-only price must not qualify using the staff surcharge');
  serviceTags = ['wash_cut_blow'];
  await routes.get('/api/bookings')(pricingRequest, pricingResponse);
  assert.equal(status, 201);
  assert.equal(savedBooking.payableAmountFen, 12000);

  const request = {
    clientUser: { id: 'user-1', displayName: 'User' },
    body: { staffId: 'staff-1', serviceId: 'service-1', startTime: '2030-01-01T10:00:00.000Z' },
  };
  salonStatus = 'offline';
  status = 200;
  await routes.get('/api/bookings')(request, {
    status(value) { status = value; return this; }, json(value) { response = value; },
  });
  assert.equal(status, 409);
  assert.match(response.message, /下架/);
  salonStatus = 'online';
  onlineInTransaction = false;
  status = 200;
  await routes.get('/api/bookings')(request, {
    status(value) { status = value; return this; }, json(value) { response = value; },
  });
  assert.equal(status, 409);
  assert.match(response.message, /下架/);

  // A client already holding the maximum number of pending or accepted bookings cannot reserve more slots.
  onlineInTransaction = true;
  activeBookings = 5;
  savedBooking = undefined;
  status = 200;
  await routes.get('/api/bookings')(request, {
    status(value) { status = value; return this; }, json(value) { response = value; },
  });
  assert.equal(status, 409);
  assert.match(response.message, /最多同时保留5个/);
  assert.equal(savedBooking, undefined);
  assert.deepEqual(activeBookingQuery, {
    userId: { $in: ['user-1'] },
    status: { $in: ['pending', 'accepted'] },
  });
  activeBookings = 4;
  status = 200;
  await routes.get('/api/bookings')(request, {
    status(value) { status = value; return this; }, json(value) { response = value; },
  });
  assert.equal(status, 201);
});

test('completing a booking atomically redeems its reserved coupon', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post() {},
    delete() {},
    use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); },
  };
  const session = { id: 'transaction-session' };
  const booking = {
    id: 'BK-1',
    salonId: 'salon-1',
    userId: 'user-1',
    status: 'accepted',
    couponId: 'coupon-1',
    couponRedeemedAt: null,
    startTime: new Date('2030-01-01'),
  };
  let couponUpdate;
  let bookingUpdate;
  let messageCreate;

  registerMerchantRoutes(app, {
    AnalyticsEvent: { async updateOne() {} },
    Salon: {
      findOne() {
        return {
          select() { return this; },
          async lean() { return { staffIds: [] }; },
        };
      },
    },
    Booking: {
      async findOne() { return booking; },
      async findOneAndUpdate(...args) {
        bookingUpdate = args;
        return { ...booking, ...args[1].$set };
      },
    },
    BookingMessage: {
      async create(...args) { messageCreate = args; return args[0]; },
    },
    UserCoupon: {
      async findOneAndUpdate(...args) {
        couponUpdate = args;
        return { id: 'coupon-1', redeemedAt: args[1].$set.redeemedAt };
      },
    },
    SlotOccupancy: {
      async deleteOne() {},
    },
    mongoose: {
      async startSession() {
        return Object.assign(session, {
          async withTransaction(work) { await work(); },
          async endSession() {},
        });
      },
    },
    buildMerchantBookingScope: () => ({ salonId: 'salon-1' }),
    normalizeMerchantBooking: value => value,
    broadcastBookingEvent() {},
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  let response;
  await routes.get('/api/merchant/bookings/:id')(
    {
      params: { id: 'BK-1' },
      body: { action: 'complete' },
      merchantUser: { id: 'merchant-1', salonId: 'salon-1' },
    },
    {
      status() { return this; },
      json(value) { response = value; },
    },
  );

  assert.deepEqual(couponUpdate[0], {
    id: 'coupon-1',
    reservedBookingId: 'BK-1',
    redeemedAt: { $exists: false },
  });
  assert.equal(couponUpdate[1].$set.redeemedBookingId, 'BK-1');
  assert.equal(couponUpdate[1].$set.redeemedMerchantId, 'merchant-1');
  assert.equal(couponUpdate[1].$unset.reservedBookingId, '');
  assert.equal(bookingUpdate[1].$set.status, 'completed');
  assert.ok(bookingUpdate[1].$set.couponRedeemedAt instanceof Date);
  assert.equal(messageCreate[0][0].type, 'complete');
  assert.equal(messageCreate[0][0].status, 'completed');
  assert.equal(messageCreate[1].session, session);
  assert.equal(response.booking.status, 'completed');
});

test('merchant salon save accepts null location with a manually entered address', async () => {
  const routes = new Map();
  const app = { get() {}, post() {}, delete() {}, use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); } };
  const salon = new Salon({ id: 'manual-address', name: '手动地址店铺', location: null });
  salon.save = async () => salon;
  const live = () => ({ name: salon.name, address: salon.address, location: salon.location, services: [], staff: [] });

  registerMerchantRoutes(app, {
    Salon: {
      findOne(query) {
        return query.name ? { lean: async () => null } : Promise.resolve(salon);
      },
    },
    applyDirectSalonContent, buildContentDraft, hasReviewableContentChanges,
    buildSalonDetail: async () => live(), buildMerchantSalonPayload: async () => live(),
    INPUT_LIMITS, rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });

  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
  await routes.get('/api/merchant/salon')({
    merchantUser: { salonId: salon.id },
    body: { address: '北京市朝阳区手动输入地址', location: null },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(salon.pendingContent.address, '北京市朝阳区手动输入地址');
  assert.equal(salon.pendingContent.location, null);
  assert.ok(salon.contentSubmittedAt instanceof Date);

  response.statusCode = 200;
  await routes.get('/api/merchant/salon')({
    merchantUser: { salonId: salon.id },
    body: { address: '北京市朝阳区手动输入地址', location: {} },
  }, response);
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.message, 'location must contain valid latitude and longitude');
});

test('merchant service gallery contract preserves legacy requests and review isolation', async () => {
  const routes = new Map();
  const app = { get() {}, post() {}, delete() {}, use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); } };
  const oldService = { id: 'S1', name: '剪发', tagIds: ['wash_cut_blow'], priceFen: 8000,
    durationMinutes: 30, note: '简介', imageUrl: 'first.jpg' };
  const salon = new Salon({ id: 'gallery', services: [oldService], staffIds: [] });
  salon.save = async () => salon;
  const live = () => ({ services: salon.services.map(salonDomain.servicePayload), staff: [] });
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    applyDirectSalonContent, buildContentDraft, hasReviewableContentChanges,
    buildSalonDetail: async () => live(), buildMerchantSalonPayload: async () => live(),
    INPUT_LIMITS, rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });
  const save = async service => {
    let status = 200;
    await routes.get('/api/merchant/salon')({ merchantUser: { salonId: salon.id }, body: { services: [service] } },
      { status(code) { status = code; return this; }, json() {} });
    return status;
  };
  assert.equal(salon.contentSubmittedAt, undefined);
  assert.equal(await save(oldService), 200);
  assert.ok(salon.contentSubmittedAt instanceof Date);
  assert.equal(await save({ ...oldService, tagIds: ['wash_blow'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['wash_blow']);
  assert.deepEqual([...salon.services[0].tags], ['洗吹']);
  assert.equal(await save({ ...oldService, tagIds: ['wash_blow'], tags: ['洗吹'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['wash_blow']);
  assert.equal(await save(oldService), 200);
  assert.equal(await save({ ...oldService, tags: ['染发'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['color']);
  assert.equal(await save({ ...oldService, tagIds: ['color'], tags: ['洗剪吹'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['wash_cut_blow']);
  assert.equal(await save({ ...oldService, tagIds: [] }), 400);
  assert.equal(await save({ ...oldService, tagIds: ['unknown'] }), 400);
  assert.equal(await save({ ...oldService, tagIds: ['men', 'women', 'straight', 'curly'] }), 200);
  assert.equal(await save({ ...oldService, tagIds: ['men', 'women', 'straight', 'curly', 'nutrition'] }), 400);
  assert.equal(await save({ ...oldService, promotionEnabled: 'yes' }), 400);
  const { tagIds, ...requestWithoutTagIds } = oldService;
  assert.equal(await save({ ...requestWithoutTagIds, tags: ['洗吹'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['wash_blow']);
  assert.deepEqual(live().services[0].tags, ['洗吹']);
  assert.equal(await save({ ...requestWithoutTagIds, tags: ['洗剪吹'] }), 200);
  assert.deepEqual([...salon.services[0].tagIds], ['wash_cut_blow']);
  assert.deepEqual([...salon.services[0].tags], ['洗剪吹']);
  assert.equal(await save({ ...requestWithoutTagIds, tags: ['未知标签'] }), 400);
  assert.equal(await save({ ...oldService, tags: ['洗剪吹'] }), 200);
  assert.deepEqual(salonDomain.serviceImages(salon.services[0]), ['first.jpg']);
  assert.equal(await save({ ...oldService, imageUrls: ['first.jpg', 'second.jpg'] }), 200);
  assert.equal(salon.contentReviewStatus, 'pending');
  assert.deepEqual(salonDomain.serviceImages(salon.services[0]), ['first.jpg']);
  assert.deepEqual([...salon.pendingContent.services[0].imageUrls], ['first.jpg', 'second.jpg']);
  // Use real Mongoose subdocuments to simulate the existing approval assignment.
  salon.services = salon.pendingContent.services;
  salon.pendingContent = undefined;
  assert.equal(await save(oldService), 200);
  assert.deepEqual(salonDomain.serviceImages(salon.services[0]), ['first.jpg', 'second.jpg']);
  assert.equal(await save({ ...oldService, imageUrls: ['second.jpg', 'first.jpg'], imageUrl: 'second.jpg' }), 200);
  assert.equal(salon.contentReviewStatus, 'approved');
  assert.equal(salon.services[0].imageUrl, 'second.jpg');
  assert.deepEqual(salonDomain.serviceImages(salon.services[0]), ['second.jpg', 'first.jpg']);
  // The old Flutter client echoes unknown fields but only edits imageUrl.
  assert.equal(await save({ ...oldService, imageUrls: ['second.jpg', 'first.jpg'], imageUrl: 'new.jpg' }), 200);
  assert.deepEqual([...salon.pendingContent.services[0].imageUrls], ['new.jpg', 'first.jpg']);
  assert.ok(!salonDomain.serviceImages(salon.services[0]).includes('new.jpg'));
  for (const imageUrls of [null, 'bad', [123], [''], ['x'.repeat(2049)], Array(21).fill('a.jpg')]) {
    assert.equal(await save({ ...oldService, imageUrls }), 400);
  }
  salon.pendingContent = undefined;
  assert.equal(await save({ ...oldService, imageUrls: [], imageUrl: '' }), 200);
  assert.deepEqual(salonDomain.serviceImages(salon.services[0]), []);
  assert.equal(salon.services[0].imageUrl, '');
});

test('merchant staff contract accepts roleId and rejects the removed role field', async () => {
  const routes = new Map();
  const app = { get() {}, post() {}, delete() {}, use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); } };
  const salon = {
    id: 'staff-role-contract',
    markModified() {},
    async save() {},
  };
  let draftedStaff;
  registerMerchantRoutes(app, {
    Salon: { async findOne() { return salon; } },
    validateSalonStaffIds: async (_salon, _staff, allowPending) => {
      assert.equal(allowPending, true);
      return '';
    },
    applyDirectSalonContent: async () => {},
    buildContentDraft: async (_salon, payload) => {
      draftedStaff = payload.staff;
      return payload;
    },
    hasReviewableContentChanges: () => false,
    buildSalonDetail: async () => ({ staff: [] }),
    buildMerchantSalonPayload: async () => ({ id: salon.id }),
    INPUT_LIMITS,
    rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
  });
  const save = async (staff) => {
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; },
    };
    await routes.get('/api/merchant/salon')({
      merchantUser: { salonId: salon.id },
      body: { staff },
    }, response);
    return response;
  };
  const profile = {
    id: 'P1', name: '理发师', roleId: 'art_director', experience: '8年',
    extraServiceFeeFen: 2000, imageUrl: 'staff.jpg', bio: '简介',
    weeklyClosedDays: [1, 7], unavailableSlots: [],
  };

  assert.equal((await save([profile])).statusCode, 200);
  assert.deepEqual(draftedStaff, [profile]);
  assert.equal((await save([{ ...profile, weeklyClosedDays: null }])).statusCode, 200);
  assert.equal((await save([{ ...profile, roleId: undefined, role: '艺术总监' }])).statusCode, 400);
  assert.equal((await save([{ ...profile, roleId: 'unknown' }])).statusCode, 400);
  assert.equal((await save([{ ...profile, weeklyClosedDays: [0] }])).statusCode, 400);
});

test('legacy-only staff roles migrate into supported canonical roles', () => {
  assert.equal(salonDomain.staffRoleIdFromLegacy('资深发型师'), 'senior_barber');
  assert.equal(salonDomain.staffRoleIdFromLegacy('色彩专家'), 'designer');
  assert.equal(salonDomain.STAFF_ROLE_IDS.includes('senior_stylist'), false);
  assert.equal(salonDomain.STAFF_ROLE_IDS.includes('color_specialist'), false);
});


test('merchant content and approval preserve admin featured state for old and echoed requests', async () => {
  for (const isFeatured of [true, false]) {
    const salon = new Salon({ id: 'featured-merchant', name: '店铺', isFeatured });
    const liveContent = { name: '店铺', staff: [], services: [] };
    for (const payload of [{ name: '新店名' }, { name: '新店名', isFeatured: !isFeatured }]) {
      const draft = await buildContentDraft(salon, payload, liveContent);
      assert.equal(draft.isFeatured, undefined);
      await applyDirectSalonContent(salon, payload);
      assert.equal(salon.isFeatured, isFeatured);
      salon.pendingContent = { ...draft, isFeatured: !isFeatured };
      assert.equal(salon.pendingContent.toObject().isFeatured, undefined);
      await applyPendingContent(salon);
      assert.equal(salon.isFeatured, isFeatured);
    }
  }
});

test('salon detail returns 404 when the salon goes offline between the version read and the full load', async () => {
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(path, handlers.at(-1)) };
  registerPublicRoutes(app, {
    rateLimits: { publicRead: [] },
    Salon: { findOne: () => ({ select: () => ({ lean: async () => ({ id: 'leaving', updatedAt: new Date(0) }) }) }) },
    SalonPost: { find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [] }) },
    buildPublicSalonDetail: (current) => buildPublicSalonDetail(current, async () => null, 1),
  });
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, set() {}, json(value) { this.body = value; } };
  clearPublicSalonDetailCache();
  try {
    await routes.get('/api/salons/:id')({ params: { id: 'leaving' } }, res);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { message: 'Salon not found' });
  } finally {
    clearPublicSalonDetailCache();
  }
});

test('current mini-program detail request returns persisted featured state and cache refreshes after admin toggle', async () => {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method, (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  const salon = new Salon({ id: 'featured-detail', name: '精选测试', publishStatus: 'online' });
  salon.save = async () => { await salon.validate(); return salon; };
  const originalFind = StaffProfile.find;
  const originalSalonFindOne = Salon.findOne;
  const originalBookingFind = Booking.find;
  StaffProfile.find = () => ({ lean: async () => [] });
  Booking.find = () => emptyReviewQuery();
  // The route reads only the cache key; the full salon is loaded only when the cached detail is missing.
  let fullLoads = 0;
  const salonFindOne = (query) => {
    assert.deepEqual(query, { id: salon.id, publishStatus: 'online' });
    return { select(fields) {
      if (fields === 'id updatedAt') return { lean: async () => ({ id: salon.id, updatedAt: salon.updatedAt }) };
      fullLoads += 1;
      return Promise.resolve(salon);
    } };
  };
  Salon.findOne = salonFindOne;
  registerPublicRoutes(app, {
    rateLimits: { publicRead: [] },
    Salon: { findOne: salonFindOne },
    SalonPost: { find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [] }) },
    buildPublicSalonDetail,
    addReviewHelpfulState: async reviews => reviews,
    sessionTokenFromRequest: () => '',
  });
  registerAdminRoutes(app, {
    rateLimits: { upload: [] },
    MerchantUser: { findOne: () => ({ lean: async () => ({ id: 'merchant-1', salonId: salon.id }) }) },
    Salon: { findOne: async () => salon },
    clearPublicSalonDetailCache,
    buildAdminMerchantPayload: async () => ({ salon: salon.toObject() }),
  });
  const response = () => ({
    body: null, set() {},
    json(value) { this.body = value; },
  });
  const read = async () => {
    const res = response();
    await routes.get('get:/api/salons/:id')({ params: { id: salon.id } }, res);
    return res.body;
  };
  clearPublicSalonDetailCache();
  try {
    assert.equal((await read()).isFeatured, false);
    assert.equal((await read()).isFeatured, false);
    assert.equal(fullLoads, 1);
    for (const isFeatured of [true, false]) {
      await routes.get('patch:/api/admin/merchants/:id/featured')({
        params: { id: 'merchant-1' }, body: { isFeatured },
      }, response());
      const detail = await read();
      assert.equal(detail.isFeatured, isFeatured);
      assert.equal(detail.name, '精选测试');
      assert.equal(detail.publishStatus, 'online');
    }
    assert.equal(fullLoads, 3);
  } finally {
    StaffProfile.find = originalFind;
    Salon.findOne = originalSalonFindOne;
    Booking.find = originalBookingFind;
    clearPublicSalonDetailCache();
  }
});

test('released merchant full salon save and stale echoed fields cannot change featured', async (t) => {
  t.mock.method(StaffProfile, 'find', () => ({ lean: async () => [] }));
  const routes = new Map();
  const app = { get() {}, post() {}, delete() {}, use() {},
    patch(path, ...handlers) { routes.set(path, handlers.at(-1)); } };
  const salon = new Salon({
    id: 'featured-full-save', name: '测试店铺', description: '店铺简介',
    address: '北京市朝阳区', phone: '13800000000', openingHours: '09:00 - 21:00',
    isFeatured: true, publishStatus: 'online',
  });
  salon.save = async () => { await salon.validate(); return salon; };
  const live = () => ({ ...salon.toObject(), services: [], staff: [] });
  registerMerchantRoutes(app, {
    Salon: { findOne: async () => salon },
    applyDirectSalonContent, buildContentDraft, hasReviewableContentChanges,
    buildSalonDetail: async () => live(), buildMerchantSalonPayload: async () => live(),
    INPUT_LIMITS, rateLimits: { login: [], booking: [], merchantBooking: [], publicRead: [], upload: [] },
    validateSalonStaffIds: async () => null,
  });
  // MerchantSalonScreen copies the loaded salon, then replaces services and staff.
  const { isFeatured: _newField, ...releasedSalon } = live();
  for (const body of [releasedSalon, { ...releasedSalon, isFeatured: false }]) {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; } };
    await routes.get('/api/merchant/salon')({ merchantUser: { salonId: salon.id }, body }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(salon.isFeatured, true);
    assert.equal(response.body.isFeatured, true);
  }
});
