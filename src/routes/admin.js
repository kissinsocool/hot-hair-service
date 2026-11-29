const { isValidNewPassword, newPasswordRule } = require('../passwords');
const { BUSINESS_DISTRICTS } = require('../services/business-districts');
const { normalizeDocument, servicePayload } = require('../services/salon');
const { funnelMetrics } = require('../services/analytics');
const { bookingDayRange, localDateKey, runBookingTransaction, transactionError } = require('../services/booking');
const { bookingMessagePayload } = require('../services/booking-messages');

const PROMOTION_REQUEST_STATUSES = ['pending', 'approved', 'rejected'];
const ADMIN_EVENT_DETAIL_NAMES = new Set(['booking_started', 'salon_detail_click']);

const isValidAdminImageUrl = (value) => {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  const imageUrl = value.trim();
  if (!imageUrl) return true;
  try {
    const url = new URL(imageUrl);
    // Accept canonical object URLs emitted by the uploader, without processing parameters or encoded paths.
    return url.origin === 'https://media.hothaircc.cn'
      && !url.username && !url.password && !url.search && !url.hash
      && url.href === imageUrl
      && /^\/uploads\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(url.pathname);
  } catch {
    return false;
  }
};

const parseBookingsSnapshot = (value) => {
  if (typeof value !== 'string') return null;
  const before = new Date(value);
  return Number.isFinite(before.getTime()) && before.toISOString() === value
    && before.getTime() <= Date.now() ? before : null;
};

module.exports = (app, ctx) => {
  const {
    AdminUser,
    AdConfig,
    HomeRecommendationConfig,
    crypto,
    buildAdminUserPayload,
    buildClientUserPayload,
    buildMerchantUserPayload,
    MerchantUser,
    ClientUser,
    Salon,
    Booking,
    BookingMessage,
    reverseNoShowCount,
    mongoose,
    broadcastBookingEvent,
    buildAdminMerchantPayload,
    buildAdminMerchantSummary,
    ADMIN_MERCHANT_SUMMARY_SALON_PROJECTION,
    getStaffMapByIds,
    getApprovedRatingSummariesByStaffIds,
    normalizeDeposit,
    normalizeSalonTags,
    ensureSalonForMerchant,
    hashPassword,
    applyPendingContent,
    normalizeBooking,
    buildAdPayload,
    normalizeAdLink,
    createMerchantUploadPolicies,
    privateImageUrl,
    publishModeratedImage,
    deleteModeratedImages,
    normalizePagination,
    setPaginationHeaders,
    rateLimits,
    logoutSession,
    revokeSessionHash,
    clearPublicSalonDetailCache,
    clearAdCache,
    clearHomeRecommendationConfigCache,
    clearCouponCampaignCache,
    clearPromotedServicesCache,
    refreshStaffRatingSummaries,
    refreshSalonRatingSummaries,
    SupportMessage,
    CouponCampaign,
    UserCoupon,
    campaignPayload,
    validateCampaignInput,
    AnalyticsEvent,
    requireQualificationForPublishing = false,
    SalonPost,
    salonPostPayload,
    publicImageUrl,
  } = ctx;

  const buildCampaignResponse = async (campaign) => {
    const [grantedCouponCount, claimedCouponCount, typeStats] = await Promise.all([
      UserCoupon.countDocuments({ campaignKey: 'new-user-registration' }),
      UserCoupon.countDocuments({
        campaignKey: 'new-user-registration',
        claimedAt: { $exists: true },
      }),
      UserCoupon.aggregate([
        { $match: { campaignKey: 'new-user-registration' } },
        {
          $group: {
            _id: '$couponType',
            grantedCount: { $sum: 1 },
            claimedCount: {
              $sum: { $cond: [{ $eq: [{ $type: '$claimedAt' }, 'date'] }, 1, 0] },
            },
          },
        },
      ]),
    ]);
    const statsByType = Object.fromEntries(typeStats.map(item => [item._id, item]));
    return {
      campaign: campaignPayload(campaign),
      stats: {
        eligibleUserCount: Math.floor(grantedCouponCount / 2),
        grantedCouponCount,
        claimedCouponCount,
        coupons: ['99-20', '199-30'].map(type => ({
          type,
          grantedCount: statsByType[type]?.grantedCount || 0,
          claimedCount: statsByType[type]?.claimedCount || 0,
        })),
      },
    };
  };

  app.get('/api/admin/auth/me', async (req, res) => {
    res.json({ user: buildAdminUserPayload(req.adminUser) });
  });

  app.post('/api/admin/auth/logout', async (req, res) => {
    await logoutSession(AdminUser, req.adminUser, req);
    res.json({ ok: true });
  });

  app.get('/api/admin/overview', async (req, res) => {
    const before = new Date();
    const today = bookingDayRange(undefined, before);
    const viewedBefore = req.adminUser?.newBookingsViewedBefore;
    const unreadStart = viewedBefore && new Date(viewedBefore) > today.start
      ? new Date(viewedBefore) : today.start;
    const yesterday = {
      start: new Date(today.start.getTime() - 24 * 60 * 60 * 1000),
      end: today.start,
    };
    const [merchantCount, clientCount, yesterdayNewClientCount, todayNewClientCount, salonCount, bookingCount, pendingCount, acceptedCount, funnelRows, todayBookingCount, unviewedBookingCount] = await Promise.all([
      MerchantUser.countDocuments({}, { hint: { _id: 1 } }),
      ClientUser.countDocuments({}, { hint: { _id: 1 } }),
      ClientUser.countDocuments({ createdAt: { $gte: yesterday.start, $lt: yesterday.end } }),
      ClientUser.countDocuments({ createdAt: { $gte: today.start, $lt: before } }),
      Salon.countDocuments({}, { hint: { _id: 1 } }),
      Booking.countDocuments({}, { hint: { _id: 1 } }),
      Booking.countDocuments({ status: 'pending' }),
      Booking.countDocuments({ status: 'accepted' }),
      AnalyticsEvent.aggregate([
        { $match: { createdAt: { $gte: yesterday.start, $lt: yesterday.end } } },
        { $group: { _id: '$name', count: { $sum: 1 } } },
      ]),
      Booking.countDocuments({ createdAt: { $gte: today.start, $lt: before } }),
      Booking.countDocuments({ createdAt: { $gte: unreadStart, $lt: before } }),
    ]);
  
    res.json({
      merchantCount,
      clientCount,
      yesterdayNewClientCount,
      todayNewClientCount,
      salonCount,
      bookingCount,
      pendingCount,
      acceptedCount,
      todayBookingCount,
      unviewedBookingCount,
      bookingsSnapshotBefore: before.toISOString(),
      // The business day the funnel counts cover, so detail lists can ask for exactly the same day.
      funnelDate: localDateKey(yesterday.start),
      funnel: funnelMetrics(funnelRows),
    });
  });

  // Who produced an overview funnel event on one business day, newest first. Only stages the overview links to
  // are listed. Rows carry the user, salon and service names so the admin list needs no other lookups.
  app.get('/api/admin/analytics/events', async (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!ADMIN_EVENT_DETAIL_NAMES.has(name)) {
      return res.status(400).json({ message: 'Invalid analytics event' });
    }
    const day = bookingDayRange(req.query.date);
    if (!day) return res.status(400).json({ message: 'Invalid date' });
    const query = { name, createdAt: { $gte: day.start, $lt: day.end } };
    const pagination = normalizePagination(req.query);
    const [events, total] = await Promise.all([
      AnalyticsEvent.find(query)
        .select('userId anonymousId salonId serviceId createdAt -_id')
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      AnalyticsEvent.countDocuments(query),
    ]);
    const unique = values => [...new Set(values.filter(Boolean))];
    const userIds = unique(events.map(event => event.userId));
    const salonIds = unique(events.map(event => event.salonId));
    const [users, salons, bookings] = await Promise.all([
      userIds.length
        ? ClientUser.find({ id: { $in: userIds } }).select('id account displayName phone -_id').lean()
        : [],
      salonIds.length
        ? Salon.find({ id: { $in: salonIds } }).select('id name services.id services.name -_id').lean()
        : [],
      name === 'booking_started' && userIds.length
        ? Booking.find({ userId: { $in: userIds }, createdAt: { $gte: day.start, $lt: day.end } })
          .select('userId salonId createdAt -_id').lean()
        : [],
    ]);
    const usersById = new Map(users.map(user => [user.id, user]));
    const salonsById = new Map(salons.map(salon => [salon.id, salon]));
    setPaginationHeaders(res, pagination, total);
    res.json(events.map((event) => {
      const user = usersById.get(event.userId);
      const salon = salonsById.get(event.salonId);
      const service = salon?.services?.find(item => item.id === event.serviceId);
      const row = {
        createdAt: event.createdAt,
        userId: event.userId || '',
        anonymousId: event.anonymousId || '',
        user: user
          ? { account: user.account || '', displayName: user.displayName || '', phone: user.phone || '' }
          : null,
        salonId: event.salonId || '',
        salonName: salon?.name || '',
        serviceId: event.serviceId || '',
        serviceName: service?.name || '',
      };
      if (name === 'booking_started') {
        // A same-day booking by the same user at the same salon, created after this start, counts as submitted.
        row.bookingSubmitted = Boolean(event.userId) && bookings.some(booking =>
          booking.userId === event.userId
          && (!event.salonId || booking.salonId === event.salonId)
          && new Date(booking.createdAt) >= new Date(event.createdAt));
      }
      return row;
    }));
  });

  app.get('/api/admin/support-messages', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const [messages, total] = await Promise.all([
      SupportMessage.find({})
        .select('-_id -__v')
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      SupportMessage.countDocuments({}, { hint: { _id: 1 } }),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(messages);
  });

  app.get('/api/admin/ad', async (_req, res) => {
    res.json(buildAdPayload(await AdConfig.findOne({ key: 'main' }).lean()));
  });

  app.post('/api/admin/uploads/sign', ...rateLimits.upload, async (req, res) => {
    try {
      const uploads = createMerchantUploadPolicies({
        type: 'public',
        userId: `admin:${req.adminUser.id}`,
        files: req.body.files,
      });
      res.json({ uploads });
    } catch (error) {
      res.status(error.httpStatus || 500).json({ message: error.message });
    }
  });

  app.get('/api/admin/campaigns/new-user-registration', async (_req, res) => {
    res.json(await buildCampaignResponse(
      await CouponCampaign.findOne({ key: 'new-user-registration' }).lean(),
    ));
  });

  app.patch('/api/admin/campaigns/new-user-registration', ...rateLimits.upload, async (req, res) => {
    if (!isValidAdminImageUrl(req.body.promotionImageUrl)) {
      return res.status(400).json({ message: '推广图必须使用媒体域名下的上传图片地址' });
    }
    const parsed = validateCampaignInput(req.body);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const campaign = await CouponCampaign.findOneAndUpdate(
      { key: 'new-user-registration' },
      { ...parsed.value, updatedBy: req.adminUser.id },
      { upsert: true, new: true, runValidators: true },
    ).lean();
    clearCouponCampaignCache?.();
    res.json(await buildCampaignResponse(campaign));
  });

  app.patch('/api/admin/ad', ...rateLimits.upload, async (req, res) => {
    const link = normalizeAdLink(req.body.link);
    if (!link) return res.status(400).json({ message: '跳转链接必须是 HTTPS H5 地址或 /pages/... 小程序页面路径' });
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ message: '是否显示必须是布尔值' });

    if (!isValidAdminImageUrl(req.body.imageUrl)) {
      return res.status(400).json({ message: '广告图必须使用媒体域名下的上传图片地址' });
    }
    const imageUrl = String(req.body.imageUrl || '').trim();
    if (req.body.enabled && !imageUrl) return res.status(400).json({ message: '请上传广告图片' });

    const config = await AdConfig.findOneAndUpdate(
      { key: 'main' },
      { imageUrl, link, enabled: req.body.enabled },
      { upsert: true, new: true },
    ).lean();
    clearAdCache?.();
    res.json(buildAdPayload(config));
  });
  
  app.get('/api/admin/business-districts', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(BUSINESS_DISTRICTS);
  });

  app.get('/api/admin/merchants', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const [merchants, total] = await Promise.all([
      MerchantUser.find({})
        .select('id username displayName salonId deposit role createdAt updatedAt lastLoginAt')
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      MerchantUser.countDocuments({}, { hint: { _id: 1 } }),
    ]);
    setPaginationHeaders(res, pagination, total);
    const salonQuery = Salon.find({ id: { $in: merchants.map(user => user.salonId) } });
    // view=summary serves the list card only; clients read one merchant's full payload from /:id when needed.
    if (req.query.view === 'summary') {
      const summarySalons = await salonQuery.select(ADMIN_MERCHANT_SUMMARY_SALON_PROJECTION).lean();
      const summarySalonsById = Object.fromEntries(summarySalons.map(salon => [salon.id, salon]));
      return res.json(merchants.map(user => buildAdminMerchantSummary(user, summarySalonsById[user.salonId])));
    }
    const salons = await salonQuery.lean();
    const salonsById = Object.fromEntries(salons.map(salon => [salon.id, salon]));
    // Load the stylists and rating summaries of the whole page once instead of once per merchant.
    const staffIds = [...new Set(salons.flatMap(salon => salon.staffIds || []))];
    const [staffMap, ratingSummaries] = await Promise.all([
      getStaffMapByIds(staffIds),
      getApprovedRatingSummariesByStaffIds(staffIds),
    ]);

    res.json(await Promise.all(
      merchants.map(user => buildAdminMerchantPayload(user, salonsById[user.salonId], { staffMap, ratingSummaries }))
    ));
  });
  
  // Order tables only need each salon's name, phone and address, so they read this instead of the merchant list.
  app.get('/api/admin/salon-contacts', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const [salons, total] = await Promise.all([
      Salon.find({}).select('id name phone address -_id').sort({ _id: 1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      Salon.countDocuments({}, { hint: { _id: 1 } }),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(salons.map(salon => ({
      salonId: salon.id,
      name: salon.name || '',
      phone: salon.phone || '',
      address: salon.address || '',
    })));
  });

  // One row per published service that has a promotion request, for the promotion review table. Rows describe
  // the live service, which is what a review approves; services that exist only in an unreviewed draft are left out.
  app.get('/api/admin/service-promotions', async (_req, res) => {
    const salons = await Salon.find({ 'services.promotionReviewStatus': { $in: PROMOTION_REQUEST_STATUSES } })
      .select('id name services -_id').lean();
    const merchants = salons.length
      ? await MerchantUser.find({ salonId: { $in: salons.map(salon => salon.id) } })
        .select('id salonId -_id').sort({ createdAt: -1 }).lean()
      : [];
    const salonsById = new Map(salons.map(salon => [salon.id, salon]));
    res.json(merchants.flatMap((merchant) => {
      const salon = salonsById.get(merchant.salonId);
      return (salon?.services || [])
        .filter(service => PROMOTION_REQUEST_STATUSES.includes(service.promotionReviewStatus))
        .map(service => ({
          ...servicePayload(service),
          merchantId: merchant.id,
          salonId: salon.id,
          salonName: salon.name || '',
        }));
    }));
  });

  app.get('/api/admin/merchants/:id', async (req, res) => {
    const user = await MerchantUser.findOne({ id: req.params.id })
      .select('id username displayName salonId deposit role createdAt updatedAt lastLoginAt').lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId }).lean();
    res.json({ merchant: await buildAdminMerchantPayload(user, salon || {}) });
  });

  app.post('/api/admin/merchants', async (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const displayName = String(req.body.displayName || '').trim();
    const salonId = String(req.body.salonId || '').trim();
    const deposit = normalizeDeposit(req.body.deposit);
    const tagsError = validateSalonTags(req.body.tags);
  
    if (!username || !password || !displayName) {
      return res.status(400).json({ message: 'username, password and displayName are required' });
    }
    if (!salonId) return res.status(400).json({ message: '请填写店铺 ID' });
    if (username.length > 100 || password.length > 128 || displayName.length > 100 || salonId.length > 100) {
      return res.status(400).json({ message: 'Merchant field is too long' });
    }
    if (deposit === null) return res.status(400).json({ message: '保证金必须是非负数字' });
    if (tagsError) return res.status(400).json({ message: tagsError });
    if (req.body.businessDistrict !== undefined
      && req.body.businessDistrict !== ''
      && !BUSINESS_DISTRICTS.includes(req.body.businessDistrict)) {
      return res.status(400).json({ message: '请选择有效的商圈' });
    }
    if (password !== '123456' && !isValidNewPassword(password)) {
      return res.status(400).json({ message: newPasswordRule });
    }
    if (await MerchantUser.findOne({ username })) {
      return res.status(409).json({ message: '该商家账号已存在' });
    }
    if (await MerchantUser.findOne({ salonId })) {
      return res.status(409).json({ message: '该店铺 ID 已关联其他商家账号' });
    }
  
    const salon = await ensureSalonForMerchant({ salonId, displayName });
    if (req.body.tags !== undefined || req.body.businessDistrict !== undefined) {
      if (req.body.tags !== undefined) salon.tags = normalizeSalonTags(req.body.tags);
      if (req.body.businessDistrict !== undefined) salon.businessDistrict = req.body.businessDistrict;
      await salon.save();
      clearPromotedServicesCache?.();
      clearPublicSalonDetailCache();
    }
    const { salt, hash } = await hashPassword(password);
    const user = await MerchantUser.create({
      id: `merchant-${Date.now()}`,
      username,
      displayName,
      salonId: salon.id,
      deposit,
      role: 'merchant',
      passwordSalt: salt,
      passwordHash: hash,
    });
  
    res.status(201).json({ user: buildMerchantUserPayload(user) });
  });
  
  app.patch('/api/admin/merchants/:id', async (req, res) => {
    const user = await MerchantUser.findOne({ id: req.params.id });
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
  
    const username = String(req.body.username || '').trim();
    const displayName = String(req.body.displayName || '').trim();
    const salonId = String(req.body.salonId || '').trim();
    const password = String(req.body.password || '');
    const deposit = req.body.deposit === undefined ? undefined : normalizeDeposit(req.body.deposit);
    const tagsError = validateSalonTags(req.body.tags);

    if (!salonId && (req.body.salonId !== undefined || !String(user.salonId || '').trim())) {
      return res.status(400).json({ message: '请填写店铺 ID' });
    }
    if (username.length > 100 || displayName.length > 100 || salonId.length > 100 || password.length > 128) {
      return res.status(400).json({ message: 'Merchant field is too long' });
    }
  
    if (deposit === null) return res.status(400).json({ message: '保证金必须是非负数字' });
    if (tagsError) return res.status(400).json({ message: tagsError });
    if (req.body.businessDistrict !== undefined
      && req.body.businessDistrict !== ''
      && !BUSINESS_DISTRICTS.includes(req.body.businessDistrict)) {
      return res.status(400).json({ message: '请选择有效的商圈' });
    }
    if (password && !isValidNewPassword(password)) return res.status(400).json({ message: newPasswordRule });
  
    if (username && username !== user.username) {
      if (await MerchantUser.findOne({ username })) {
        return res.status(409).json({ message: '该商家账号已存在' });
      }
      user.username = username;
    }
    if (displayName) user.displayName = displayName;
    let salon;
    if (salonId) {
      salon = await ensureSalonForMerchant({
        salonId,
        displayName: displayName || user.displayName,
      });
      user.salonId = salon.id;
    }
    if (req.body.tags !== undefined || req.body.businessDistrict !== undefined) {
      salon ||= await Salon.findOne({ id: user.salonId });
      if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });
      if (req.body.tags !== undefined) salon.tags = normalizeSalonTags(req.body.tags);
      if (req.body.businessDistrict !== undefined) salon.businessDistrict = req.body.businessDistrict;
      await salon.save();
      clearPromotedServicesCache?.();
      clearPublicSalonDetailCache();
    }
    let revokedSessionHash = '';
    if (password) {
      const { salt, hash } = await hashPassword(password);
      user.passwordSalt = salt;
      user.passwordHash = hash;
      revokedSessionHash = user.sessionTokenHash;
      user.sessionTokenHash = '';
      user.sessionExpiresAt = null;
    }
    if (deposit !== undefined) user.deposit = deposit;

    await user.save();
    if (revokedSessionHash) await revokeSessionHash(revokedSessionHash);
    res.json({ user: buildMerchantUserPayload(user) });
  });

  app.delete('/api/admin/merchants/:id', async (req, res) => {
    const user = await MerchantUser.findOneAndDelete({ id: req.params.id });
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    await revokeSessionHash(user.sessionTokenHash);
    res.json({ ok: true });
  });
  
  app.patch('/api/admin/merchants/:id/license', async (req, res) => {
    const action = String(req.body.action || '').trim();
    const reason = String(req.body.reason || '').trim();
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'action must be approve or reject' });
    }
    const user = await MerchantUser.findOne({ id: req.params.id }).lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId });
    if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });
    if (!salon.licenseUrl) {
      return res.status(409).json({ message: '商家尚未提交营业执照' });
    }
  
    salon.licenseStatus = action === 'approve' ? 'approved' : 'rejected';
    salon.licenseRejectReason = action === 'reject' ? reason : '';
    salon.licenseReviewedAt = new Date();
    await salon.save();
    clearPromotedServicesCache?.();
  
    res.json({ merchant: await buildAdminMerchantPayload(user, salon) });
  });
  
  app.patch('/api/admin/merchants/:id/content', async (req, res) => {
    const action = String(req.body.action || '').trim();
    const reason = String(req.body.reason || '').trim();
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'action must be approve or reject' });
    }
  
    const user = await MerchantUser.findOne({ id: req.params.id }).lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId });
    if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });
  
    if (action === 'approve') {
      try {
        await applyPendingContent(salon);
      } catch (error) {
        if (error.httpStatus) return res.status(error.httpStatus).json({ message: error.message });
        throw error;
      }
    }
    salon.contentReviewStatus = action === 'approve' ? 'approved' : 'rejected';
    salon.contentRejectReason = action === 'reject' ? reason : '';
    salon.contentReviewedAt = new Date();
    await salon.save();
    clearPromotedServicesCache?.();
    res.json({ merchant: await buildAdminMerchantPayload(user, salon) });
  });

  app.patch('/api/admin/merchants/:id/services/:serviceId/promotion', async (req, res) => {
    const action = String(req.body.action || '').trim();
    const reason = String(req.body.reason || '').trim();
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'action must be approve or reject' });
    }

    const user = await MerchantUser.findOne({ id: req.params.id }).lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId });
    if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });
    const service = salon.services.find(item => item.id === req.params.serviceId);
    if (!service) return res.status(404).json({ message: 'Service not found' });

    service.promotionEnabled = action === 'approve';
    service.promotionReviewStatus = action === 'approve' ? 'approved' : 'rejected';
    service.promotionRejectReason = action === 'reject' ? reason : '';
    service.promotionReviewedAt = new Date();
    salon.markModified('services');
    await salon.save();
    clearPromotedServicesCache?.();
    res.json({ merchant: await buildAdminMerchantPayload(user, salon) });
  });

  app.patch('/api/admin/merchants/:id/featured', async (req, res) => {
    if (typeof req.body.isFeatured !== 'boolean') {
      return res.status(400).json({ message: 'isFeatured must be a boolean' });
    }
    const user = await MerchantUser.findOne({ id: req.params.id }).lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId });
    if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });

    salon.isFeatured = req.body.isFeatured;
    await salon.save();
    clearPromotedServicesCache?.();
    clearPublicSalonDetailCache();
    res.json({ merchant: await buildAdminMerchantPayload(user, salon) });
  });

  app.patch('/api/admin/merchants/:id/publish', async (req, res) => {
    const action = String(req.body.action || '').trim();
    if (!['online', 'offline'].includes(action)) {
      return res.status(400).json({ message: 'action must be online or offline' });
    }
  
    const user = await MerchantUser.findOne({ id: req.params.id }).lean();
    if (!user) return res.status(404).json({ message: 'Merchant user not found' });
    const salon = await Salon.findOne({ id: user.salonId });
    if (!salon) return res.status(404).json({ message: 'Merchant salon not found' });
    if (
      requireQualificationForPublishing
      && action === 'online'
      && salon.licenseStatus !== 'approved'
    ) {
      return res.status(409).json({ message: '营业执照审核通过后才能上架' });
    }
    if (action === 'online' && salon.contentReviewStatus !== 'approved') {
      return res.status(409).json({ message: '店铺内容审核通过后才能上架' });
    }
  
    salon.publishStatus = action;
    await salon.save();
    clearPromotedServicesCache?.();
  
    res.json({ merchant: await buildAdminMerchantPayload(user, salon) });
  });
  
  app.get('/api/admin/users', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const avatarReviewStatus = String(req.query.avatarReviewStatus || '').trim();
    if (avatarReviewStatus && !['none', 'pending', 'approved', 'rejected'].includes(avatarReviewStatus)) {
      return res.status(400).json({ message: 'Invalid avatar review status' });
    }
    const query = avatarReviewStatus
      ? { avatarReviewStatus: avatarReviewStatus === 'none' ? { $in: ['none', null] } : avatarReviewStatus }
      : {};
    const [users, total] = await Promise.all([
      ClientUser.find(query)
        .select('id account displayName gender avatarUrl pendingAvatarUrl avatarReviewStatus avatarRejectReason avatarSubmittedAt avatarReviewedAt phone createdAt updatedAt lastLoginAt')
        .sort({ createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
      ClientUser.countDocuments(query),
    ]);
    setPaginationHeaders(res, pagination, total);
  
    res.json(users.map(user => ({
      ...buildClientUserPayload(user),
      pendingAvatarUrl: privateImageUrl(user.pendingAvatarUrl || ''),
      avatarSubmittedAt: user.avatarSubmittedAt,
      avatarReviewedAt: user.avatarReviewedAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastLoginAt: user.lastLoginAt,
    })));
  });

  app.patch('/api/admin/users/:id/avatar', async (req, res) => {
    const action = String(req.body.action || '').trim();
    const reason = String(req.body.reason || '').trim();
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: 'action must be approve or reject' });
    }
    if (reason.length > 500) {
      return res.status(400).json({ message: '驳回原因不能超过 500 个字符' });
    }

    const user = await ClientUser.findOne({ id: req.params.id });
    if (!user) return res.status(404).json({ message: '用户不存在' });
    const pendingAvatarUrl = String(user.pendingAvatarUrl || '');
    if (!pendingAvatarUrl || user.avatarReviewStatus !== 'pending') {
      return res.status(409).json({ message: '用户没有待审核头像' });
    }

    let approvedAvatarUrl = '';
    if (action === 'approve') {
      approvedAvatarUrl = await publishModeratedImage(pendingAvatarUrl);
      if (!approvedAvatarUrl) {
        return res.status(500).json({ message: '头像发布失败' });
      }
    } else {
      await deleteModeratedImages([pendingAvatarUrl]);
    }

    const reviewedAt = new Date();
    const update = action === 'approve'
      ? {
          $set: {
            avatarUrl: approvedAvatarUrl,
            pendingAvatarUrl: '',
            avatarReviewStatus: 'approved',
            avatarRejectReason: '',
            avatarReviewedAt: reviewedAt,
          },
        }
      : {
          $set: {
            pendingAvatarUrl: '',
            avatarReviewStatus: 'rejected',
            avatarRejectReason: reason,
            avatarReviewedAt: reviewedAt,
          },
        };
    const updatedUser = await ClientUser.findOneAndUpdate(
      { _id: user._id, pendingAvatarUrl, avatarReviewStatus: 'pending' },
      update,
      { new: true },
    );
    if (!updatedUser) {
      return res.status(409).json({ message: '头像审核状态已变更' });
    }
    res.json({ user: buildClientUserPayload(updatedUser) });
  });
  
  app.get('/api/admin/bookings', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const [bookings, total] = await Promise.all([
      Booking.find({}).select('-_id -__v').sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
      Booking.countDocuments({}, { hint: { _id: 1 } }),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(bookings.map(normalizeBooking));
  });

  app.get('/api/admin/new-bookings', async (req, res) => {
    const before = parseBookingsSnapshot(req.query.before);
    if (!before) return res.status(400).json({ message: 'Invalid bookings snapshot' });
    const day = bookingDayRange(localDateKey(before));
    const query = { createdAt: { $gte: day.start, $lt: before } };
    const pagination = normalizePagination(req.query);
    const [bookings, total] = await Promise.all([
      Booking.find(query).select('-_id -__v').sort({ createdAt: -1, _id: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      Booking.countDocuments(query),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(bookings.map(normalizeBooking));
  });

  app.post('/api/admin/new-bookings/viewed', async (req, res) => {
    const before = parseBookingsSnapshot(req.body?.before);
    if (!before) return res.status(400).json({ message: 'Invalid bookings snapshot' });
    await AdminUser.updateOne(
      { id: req.adminUser.id },
      { $max: { newBookingsViewedBefore: before } },
    );
    res.json({ ok: true });
  });

  // 小程序首页推荐模块（「你可能喜欢」）的总开关，在后台「动态审核」页设置。没有记录时按显示处理。
  app.get('/api/admin/home-recommendations', async (_req, res) => {
    const config = await HomeRecommendationConfig.findOne({ key: 'main' }).select('enabled').lean();
    res.set('Cache-Control', 'no-store');
    res.json({ enabled: config?.enabled !== false });
  });

  app.patch('/api/admin/home-recommendations', async (req, res) => {
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ message: '是否显示必须是布尔值' });
    const config = await HomeRecommendationConfig.findOneAndUpdate(
      { key: 'main' },
      { enabled: req.body.enabled, updatedBy: req.adminUser.id },
      { upsert: true, new: true },
    ).lean();
    // 小程序读到的开关有缓存，改动后立即清掉，下一次请求就按新设置返回。
    clearHomeRecommendationConfigCache?.();
    res.json({ enabled: config.enabled !== false });
  });

  app.get('/api/admin/salon-posts', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const [posts, total] = await Promise.all([
      SalonPost.find({}).sort({ createdAt: -1, _id: -1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      SalonPost.countDocuments({}, { hint: { _id: 1 } }),
    ]);
    const salonIds = [...new Set(posts.map(post => post.salonId).filter(Boolean))];
    const salons = salonIds.length
      ? await Salon.find({ id: { $in: salonIds } }).select('id name').lean()
      : [];
    const salonNames = new Map(salons.map(salon => [salon.id, salon.name]));
    setPaginationHeaders(res, pagination, total);
    res.json(posts.map(post => ({
      ...salonPostPayload(post, publicImageUrl),
      salonName: salonNames.get(post.salonId) || '',
    })));
  });

  app.patch('/api/admin/salon-posts/:id', async (req, res) => {
    const action = String(req.body.action || '').trim();
    if (!['approve', 'reject', 'delete'].includes(action)) {
      return res.status(400).json({ message: 'action must be approve, reject or delete' });
    }
    if (action === 'delete') {
      const deleted = await SalonPost.findOneAndDelete({ id: req.params.id }).lean();
      if (!deleted) return res.status(404).json({ message: '动态不存在' });
      clearPublicSalonDetailCache?.();
      return res.json({ ok: true });
    }
    const post = await SalonPost.findOneAndUpdate(
      { id: req.params.id },
      { $set: {
        reviewStatus: action === 'approve' ? 'approved' : 'rejected',
        reviewedAt: new Date(),
      } },
      { new: true },
    ).lean();
    if (!post) return res.status(404).json({ message: '动态不存在' });
    clearPublicSalonDetailCache?.();
    res.json({ post: salonPostPayload(post, publicImageUrl) });
  });

  app.get('/api/admin/booking-appeals', async (req, res) => {
    const query = { 'merchantAppeal.submittedAt': { $exists: true } };
    const pagination = normalizePagination(req.query);
    const [bookings, total] = await Promise.all([
      Booking.find(query).select('id salonName userName merchantAppeal -_id')
        .sort({ 'merchantAppeal.submittedAt': -1, id: 1 })
        .skip(pagination.skip).limit(pagination.limit).lean(),
      Booking.countDocuments(query),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(bookings.map(booking => ({
      bookingId: booking.id, salonName: booking.salonName, userName: booking.userName,
      ...booking.merchantAppeal,
    })));
  });

  app.patch('/api/admin/booking-appeals/:id', async (req, res) => {
    const response = req.body.response;
    const decision = req.body.decision;
    if (decision !== undefined && !['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ message: '请选择审核通过或未通过' });
    }
    if (typeof response !== 'string' || !response.trim() || response.trim().length > 2000) {
      return res.status(400).json({ message: '请填写1至2000字的处理意见' });
    }
    const booking = await Booking.findOneAndUpdate(
      { id: req.params.id, 'merchantAppeal.status': 'pending' },
      { $set: {
        'merchantAppeal.status': 'handled',
        'merchantAppeal.response': response.trim(),
        ...(decision !== undefined ? { 'merchantAppeal.decision': decision } : {}),
        'merchantAppeal.handledBy': req.adminUser.id,
        'merchantAppeal.handledAt': new Date(),
      } },
      { new: true, runValidators: true },
    ).lean();
    if (!booking) return res.status(409).json({ message: '申诉不存在或已处理，请刷新后重试' });
    res.json({ ok: true });
  });

  app.get('/api/admin/complaints', async (req, res) => {
    const pagination = normalizePagination(req.query);
    const query = { complaint: { $exists: true, $ne: null } };
    const [bookings, total] = await Promise.all([
      Booking.find(query).select('id userId userName salonName staffName serviceName complaint completionSource completedAt createdAt updatedAt')
        .sort({ 'complaint.createdAt': -1, _id: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
      Booking.countDocuments(query),
    ]);
    setPaginationHeaders(res, pagination, total);
    res.json(bookings.map(booking => ({
      ...userImageReviewItems(booking, privateImageUrl, true)[0],
      completionSource: booking.completionSource,
      completedAt: booking.completedAt,
      reason: booking.complaint.reason || 'other',
      ...(booking.complaint.decision ? { decision: booking.complaint.decision } : {}),
      handlingStatus: booking.complaint.status || 'submitted',
      response: booking.complaint.response || '',
      handledAt: booking.complaint.handledAt,
    })));
  });

  app.patch('/api/admin/complaints/:id', async (req, res) => {
    const response = typeof req.body.response === 'string' ? req.body.response.trim() : '';
    const { decision } = req.body;
    if (decision !== undefined && !['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ message: '请选择撤销或维持爽约判定' });
    }
    if (!response || response.length > 2000) {
      return res.status(400).json({ message: '请填写1至2000字的处理意见' });
    }
    const now = new Date();
    let updated;
    try {
      updated = await runBookingTransaction(mongoose, async session => {
        const booking = await Booking.findOneAndUpdate(
          {
            id: req.params.id,
            complaint: { $exists: true, $ne: null },
            'complaint.status': { $ne: 'handled' },
            ...(decision
              ? { status: 'no_show', 'complaint.reason': 'no_show_dispute' }
              : { 'complaint.reason': { $ne: 'no_show_dispute' } }),
          },
          { $set: {
            'complaint.status': 'handled',
            'complaint.response': response,
            'complaint.handledAt': now,
            ...(decision ? { 'complaint.decision': decision } : {}),
          } },
          { new: true, session },
        );
        if (!booking) throw transactionError(409, '反馈不存在、已处理或缺少对应的审核结果，请刷新后重试');
        if (decision === 'approved' && !await reverseNoShowCount(booking.userId, session)) {
          throw transactionError(409, '未找到可撤销的爽约计次，请核对用户记录');
        }
        await BookingMessage.create([{
          ...bookingMessagePayload(booking, 'complaint_handled'),
          userMessage: decision === 'approved'
            ? '本次爽约判定已撤销，已扣回一次爽约计次。请进入订单详情查看。'
            : '您的订单问题已有处理结果，请进入订单详情查看。',
          createdAt: now,
        }], { session });
        return booking;
      });
    } catch (error) {
      if (error.httpStatus) return res.status(error.httpStatus).json({ message: error.message });
      throw error;
    }
    broadcastBookingEvent('booking.updated', updated);
    res.json({ ok: true });
  });

  app.get('/api/admin/user-images', async (_req, res) => {
    const query = {
      $or: [
        { review: { $exists: true, $ne: null } },
        { 'complaint.reviewStatus': 'pending' },
      ],
    };
    const pagination = normalizePagination(_req.query);
    const [bookings, total] = await Promise.all([
      Booking.find(query).select('id userId userName salonName staffName serviceName review complaint updatedAt createdAt')
        .sort({ updatedAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
      Booking.countDocuments(query),
    ]);
    setPaginationHeaders(res, pagination, total);

    res.json(bookings.flatMap(booking => userImageReviewItems(booking, privateImageUrl)));
  });

  // Approval, rejection, deletion and edit moderation change which reviews count towards the stylist's and the
  // salon's rating.
  const refreshRatingsAfterModeration = async (booking) => {
    for (const refresh of [
      () => refreshStaffRatingSummaries([booking.staffId]),
      () => refreshSalonRatingSummaries([booking.salonId]),
    ]) {
      try {
        await refresh();
      } catch (error) {
        console.error(`Rating refresh failed after review moderation for ${booking.id}:`, error.message);
      }
    }
  };

  app.patch('/api/admin/user-images', async (req, res) => {
    const bookingId = String(req.body.bookingId || '').trim();
    const type = String(req.body.type || '').trim();
    const action = String(req.body.action || '').trim();
    if (!bookingId || !['review', 'reviewEdit', 'reviewReply', 'complaint'].includes(type) || !['approve', 'reject', 'delete'].includes(action)) {
      return res.status(400).json({ message: 'bookingId, type and action are required' });
    }

    const booking = await Booking.findOne({ id: bookingId });
    if (!booking) return res.status(404).json({ message: 'Image review item not found' });
    if (type === 'reviewReply') {
      const moderated = await moderateReviewReply(booking, action);
      if (!moderated) return res.status(404).json({ message: 'Review reply item not found' });
      clearPublicSalonDetailCache?.();
      return res.json({ ok: true });
    }
    if (type === 'reviewEdit') {
      const moderated = await moderateReviewEdit(
        booking,
        action,
        publishModeratedImage,
        deleteModeratedImages,
      );
      if (!moderated) return res.status(404).json({ message: 'Review edit item not found' });
      await refreshRatingsAfterModeration(booking);
      clearPublicSalonDetailCache?.();
      return res.json({ ok: true });
    }
    if (!booking[type]) return res.status(404).json({ message: 'Image review item not found' });

    const payload = booking[type] || {};
    const noShowDispute = type === 'complaint' && payload.reason === 'no_show_dispute';
    if (noShowDispute && action === 'delete') {
      return res.status(409).json({ message: '爽约异议需保留审核记录，可选择驳回图片' });
    }
    if (type === 'review' && action === 'approve') {
      payload.imageUrls = (await Promise.all(
        (payload.imageUrls || []).map(publishModeratedImage),
      )).filter(Boolean);
    }
    if (action === 'delete') {
      await deleteModeratedImages(payload.imageUrls || []);
    }

    if (action === 'delete') {
      booking[type] = undefined;
      if (type === 'review') booking.reviewed = false;
      if (type === 'complaint') booking.complained = false;
    } else {
      payload.reviewStatus = action === 'approve' ? 'approved' : 'rejected';
      if (type !== 'complaint') booking[type] = payload;
      if (type === 'review') booking.reviewed = action === 'approve';
      if (type === 'complaint' && !noShowDispute) booking.complained = action === 'approve' || payload.status === 'handled';
    }

    booking.markModified(type === 'complaint' && action !== 'delete' ? 'complaint.reviewStatus' : type);
    if (!noShowDispute) booking.updatedAt = new Date().toISOString();
    await booking.save();
    if (type === 'review') await refreshRatingsAfterModeration(booking);
    clearPublicSalonDetailCache?.();

    res.json({ ok: true });
  });
};

function validateSalonTags(tags) {
  if (tags === undefined) return '';
  if (!Array.isArray(tags)) return '店铺标签必须是数组';
  if (tags.length > 5) return '店铺标签最多 5 个';
  if (tags.some(tag => typeof tag !== 'string' || [...tag.trim()].length > 20)) {
    return '每个店铺标签不能超过 20 个字';
  }
  return '';
}

function userImageReviewItems(booking, privateImageUrl, includeHandledComplaints = false) {
  const items = ['review', 'complaint'].flatMap(type => {
    const payload = booking[type] || {};
    if (!Object.keys(payload).length) return [];
    if (type === 'complaint' && !includeHandledComplaints && payload.reviewStatus !== 'pending') return [];
    const imageUrls = (Array.isArray(payload.imageUrls) ? payload.imageUrls : [])
      .map(url => privateImageUrl(url))
      .filter(Boolean);
    return [{
      id: `${booking.id}:${type}`,
      bookingId: booking.id,
      type,
      url: imageUrls[0] || '',
      imageUrls,
      userId: payload.userId || booking.userId || '',
      userName: booking.userName || '',
      salonName: booking.salonName || '',
      staffName: booking.staffName || '',
      serviceName: booking.serviceName || '',
      content: type === 'review' ? payload.comment || '' : payload.description || '',
      rating: payload.rating || null,
      status: payload.reviewStatus || 'pending',
      createdAt: payload.createdAt || payload.date || booking.updatedAt || booking.createdAt || '',
    }];
  });

  const reply = booking.review?.pendingMerchantReply || booking.review?.merchantReply;
  if (reply) {
    items.push({
      id: `${booking.id}:reviewReply`,
      bookingId: booking.id,
      type: 'reviewReply',
      url: '',
      imageUrls: [],
      userId: booking.userId || '',
      userName: booking.userName || '',
      salonName: booking.salonName || '',
      staffName: booking.staffName || '',
      serviceName: booking.serviceName || '',
      content: reply.content || '',
      rating: null,
      status: reply.reviewStatus || 'approved',
      createdAt: reply.repliedAt || booking.updatedAt || booking.createdAt || '',
    });
  }
  const edit = booking.review?.pendingEdit;
  if (edit) {
    const imageUrls = (edit.imageUrls || []).map(url => privateImageUrl(url)).filter(Boolean);
    items.push({
      id: `${booking.id}:reviewEdit`,
      bookingId: booking.id,
      type: 'reviewEdit',
      url: imageUrls[0] || '',
      imageUrls,
      userId: booking.userId || '',
      userName: booking.userName || '',
      salonName: booking.salonName || '',
      staffName: booking.staffName || '',
      serviceName: booking.serviceName || '',
      content: edit.comment || '',
      rating: edit.rating || null,
      status: edit.reviewStatus || 'pending',
      createdAt: edit.updatedAt || booking.updatedAt || '',
    });
  }
  return items;
}

async function moderateReviewEdit(
  booking,
  action,
  publishModeratedImage,
  deleteModeratedImages,
) {
  const edit = normalizeDocument(booking.review?.pendingEdit);
  if (!edit) return false;

  if (action === 'approve') {
    const approved = {
      ...edit,
      imageUrls: (await Promise.all((edit.imageUrls || []).map(publishModeratedImage))).filter(Boolean),
      reviewStatus: 'approved',
    };
    delete approved.pendingEdit;
    booking.review = approved;
    booking.reviewed = true;
    booking.markModified('review');
    booking.updatedAt = new Date().toISOString();
    await booking.save();
    return true;
  }

  await deleteModeratedImages(edit.imageUrls || []);
  if (action === 'reject') {
    booking.review.pendingEdit = { ...edit, imageUrls: [], reviewStatus: 'rejected' };
  } else {
    booking.review.pendingEdit = undefined;
  }
  booking.markModified('review');
  booking.updatedAt = new Date().toISOString();
  await booking.save();
  return true;
}

async function moderateReviewReply(booking, action) {
  const review = normalizeDocument(booking.review) || {};
  const pendingReply = review.pendingMerchantReply;
  const publicReply = review.merchantReply;
  const approvableReply = pendingReply || (publicReply?.reviewStatus === 'rejected' ? publicReply : null);
  if (action === 'approve' && !approvableReply) return false;
  if (action === 'reject' && !pendingReply && !publicReply) return false;
  if (action === 'delete' && !pendingReply && !publicReply) return false;

  const reviewedAt = new Date().toISOString();
  let nextPublicReply = publicReply;
  if (action === 'approve') {
    nextPublicReply = { ...approvableReply, reviewStatus: 'approved', reviewedAt };
    booking.review = { ...review, merchantReply: nextPublicReply };
    booking.review.pendingMerchantReply = undefined;
  } else if (action === 'reject') {
    if (pendingReply) {
      booking.review = {
        ...review,
        pendingMerchantReply: { ...pendingReply, reviewStatus: 'rejected', reviewedAt },
      };
    } else {
      nextPublicReply = { ...publicReply, reviewStatus: 'rejected', reviewedAt };
      booking.review = { ...review, merchantReply: nextPublicReply };
    }
  } else if (pendingReply) {
    booking.review = { ...review };
    booking.review.pendingMerchantReply = undefined;
  } else {
    nextPublicReply = undefined;
    booking.review = { ...review };
    booking.review.merchantReply = undefined;
  }

  booking.markModified('review');
  booking.updatedAt = reviewedAt;
  await booking.save();
  return true;
}
