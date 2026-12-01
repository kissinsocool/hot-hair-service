const { publicImageUrl } = require('../images');

const PUBLIC_STAFF_REVIEWS_LIMIT = 50;
const PUBLIC_SALON_CACHE_TTL_MS = 15_000;
const PUBLIC_SALON_CACHE_MAX = 100;
const AFTER_SALES_POLICY_IDS = Object.freeze([
  'haircut_7_day_adjustment',
  'color_perm_15_day_redo',
  'no_active_sales',
  'unsatisfied_no_charge',
  'no_hidden_charges',
]);
const AFTER_SALES_POLICY_ID_SET = new Set(AFTER_SALES_POLICY_IDS);
const SERVICE_TAG_IDS = Object.freeze([
  'wash_cut_blow',
  'wash_blow',
  'color',
  'perm',
  'care',
  'styling',
  'scalp_care',
  'men',
  'women',
  'straight',
  'curly',
  'nutrition',
]);
const SERVICE_TAG_LABELS = Object.freeze({
  wash_cut_blow: '洗剪吹',
  wash_blow: '洗吹',
  color: '染发',
  perm: '烫发',
  care: '护理',
  styling: '造型设计',
  scalp_care: '头皮护理',
  men: '男士',
  women: '女士',
  straight: '直发',
  curly: '卷发',
  nutrition: '营养',
});
const SERVICE_TAG_IDS_BY_LABEL = new Map([
  ...Object.entries(SERVICE_TAG_LABELS).map(([id, label]) => [label, id]),
  ['发型设计', 'styling'], // 兼容旧客户端和已有数据中的中文标签。
]);
const SERVICE_TAG_ID_SET = new Set(SERVICE_TAG_IDS);
const STAFF_ROLE_LABELS = Object.freeze({
  junior_barber: '初级理发师',
  intermediate_barber: '中级理发师',
  senior_barber: '高级理发师',
  chief_stylist: '首席发型师',
  creative_director: '创意总监',
  store_manager: '店长',
  principal: '主理人',
  designer: '设计师',
  senior_designer: '资深设计师',
  technical_director: '技术总监',
  art_director: '艺术总监',
  technical_store_manager: '技术店长',
});
const STAFF_ROLE_IDS = Object.freeze(Object.keys(STAFF_ROLE_LABELS));
const STAFF_ROLE_ID_SET = new Set(STAFF_ROLE_IDS);
const STAFF_ROLE_IDS_BY_LABEL = new Map(
  Object.entries(STAFF_ROLE_LABELS).map(([id, label]) => [label, id]),
);
const LEGACY_STAFF_ROLE_IDS_BY_LABEL = new Map([
  ['资深发型师', 'senior_barber'],
  ['色彩专家', 'designer'],
]);
const REVIEW_TAGS = [
  '善于沟通',
  '环境舒适',
  '技术一流',
  '服务周到',
  '无推销',
  '环镜整洁',
  '效果好评',
  '接待热情',
  '守时商家',
  // 保留旧客户端提交及历史评价标签。
  '好沟通',
];
const publicSalonDetailCache = new Map();
// Slot, staff-detail and booking reads need a salon's schedule, services and stylist ids. They leave out the
// merchant's unreviewed draft (a second copy of every service and stylist), qualification documents and gallery.
const BOOKING_SALON_PROJECTION = [
  'pendingContent', 'licenseUrl', 'legalPersonIdFrontUrl', 'legalPersonIdBackUrl', 'addressProofUrl',
  'licenseRejectReason', 'contentRejectReason', 'description', 'fullDescription', 'image', 'images', 'promoImages',
].map(field => `-${field}`).join(' ');

const normalizeDocument = document => typeof document?.toObject === 'function'
  ? document.toObject()
  : document;

const toFiniteNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const validCoordinates = (latitude, longitude) => latitude !== null && longitude !== null
  && latitude >= -90 && latitude <= 90
  && longitude >= -180 && longitude <= 180;

const getCoordinates = (location) => {
  if (!location) return null;
  if (typeof location === 'string') {
    const [longitude, latitude] = location.split(',').map(toFiniteNumber);
    return validCoordinates(latitude, longitude) ? { latitude, longitude } : null;
  }
  if (Array.isArray(location?.coordinates)) {
    const [longitude, latitude] = location.coordinates.map(toFiniteNumber);
    return validCoordinates(latitude, longitude) ? { latitude, longitude } : null;
  }
  const latitude = toFiniteNumber(location.latitude ?? location.lat);
  const longitude = toFiniteNumber(location.longitude ?? location.lng ?? location.lon);
  return validCoordinates(latitude, longitude) ? { latitude, longitude } : null;
};

const buildGeoLocation = (location) => {
  const coordinates = getCoordinates(location);
  return coordinates
    ? { type: 'Point', coordinates: [coordinates.longitude, coordinates.latitude] }
    : null;
};

const calculateDistanceKm = (from, to) => {
  const toRadians = degrees => degrees * Math.PI / 180;
  const deltaLatitude = toRadians(to.latitude - from.latitude);
  const deltaLongitude = toRadians(to.longitude - from.longitude);
  const startLatitude = toRadians(from.latitude);
  const endLatitude = toRadians(to.latitude);
  const a = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(startLatitude) * Math.cos(endLatitude) * Math.sin(deltaLongitude / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const normalizeServiceTagIds = tagIds => Array.isArray(tagIds)
  ? [...new Set(tagIds.map(id => String(id || '').trim()).filter(id => SERVICE_TAG_ID_SET.has(id)))].slice(0, 4)
  : [];

const normalizeAfterSalesPolicyIds = policyIds => Array.isArray(policyIds)
  ? [...new Set(policyIds
    .map(id => String(id || '').trim())
    .filter(id => AFTER_SALES_POLICY_ID_SET.has(id)))]
  : [];

const serviceTagIdsFromLegacy = tags => Array.isArray(tags)
  ? normalizeServiceTagIds(tags.map(tag => SERVICE_TAG_IDS_BY_LABEL.get(String(tag || '').trim())))
  : [];

const serviceTagLabels = tagIds => normalizeServiceTagIds(tagIds).map(id => SERVICE_TAG_LABELS[id]);

const resolveServiceTagIds = (service = {}, previous = {}) => {
  const tagIds = normalizeServiceTagIds(service.tagIds);
  if (tagIds.length) return tagIds;
  const legacyTagIds = serviceTagIdsFromLegacy(service.tags);
  if (legacyTagIds.length) return legacyTagIds;
  const previousTagIds = normalizeServiceTagIds(previous.tagIds);
  return previousTagIds.length ? previousTagIds : serviceTagIdsFromLegacy(previous.tags);
};

// 首页店铺卡片「剪发 ¥X 起」：只看带洗剪吹标签的套餐。洗吹、造型、未打标签的套餐不算剪发；
// 洗剪吹叠加烫染护理类标签的是组合套餐，也不算（与首页推荐「女士精剪」排除烫染的口径一致）。
const NON_CUT_SERVICE_TAG_IDS = new Set(['color', 'perm', 'scalp_care', 'care', 'nutrition']);

const isWashCutBlowService = (service) => {
  const tagIds = resolveServiceTagIds(service);
  return tagIds.includes('wash_cut_blow') && !tagIds.some(id => NON_CUT_SERVICE_TAG_IDS.has(id));
};

// Lowest price among a salon's 洗剪吹 services, or undefined when it offers none.
const cutPriceFromFen = (services = []) => {
  const prices = (Array.isArray(services) ? services : [])
    .filter(service => service
      && Number.isSafeInteger(service.priceFen) && service.priceFen > 0
      && isWashCutBlowService(service))
    .map(service => service.priceFen);
  return prices.length ? Math.min(...prices) : undefined;
};

// Released clients echo unknown tagIds while editing tags; new clients do the inverse.
const incomingServiceTagIds = (service = {}, previous = {}) => {
  const current = resolveServiceTagIds(previous);
  const tagIds = normalizeServiceTagIds(service.tagIds);
  const legacyTagIds = serviceTagIdsFromLegacy(service.tags);
  if (service.tags !== undefined
    && JSON.stringify(tagIds) === JSON.stringify(current)
    && JSON.stringify(legacyTagIds) !== JSON.stringify(current)) {
    return legacyTagIds;
  }
  if (service.tagIds !== undefined) return tagIds;
  if (service.tags !== undefined) return legacyTagIds;
  return current;
};

const normalizeSalonTags = (tags) => Array.isArray(tags)
  ? [...new Set(tags.map(tag => String(tag || '').trim()).filter(Boolean))].slice(0, 5)
  : [];

const normalizeReviewTags = (tags) => Array.isArray(tags)
  ? [...new Set(tags.filter(tag => REVIEW_TAGS.includes(tag)))]
  : [];

const serviceImages = (service = {}) => [...new Set(
  (Array.isArray(service.imageUrls) ? service.imageUrls : [service.imageUrl])
    .filter(image => typeof image === 'string' && image.trim())
    .map(image => image.trim()),
)];

// Old clients may echo the new array unchanged while editing the legacy cover.
const incomingServiceImages = (service, previous = {}) => {
  const current = serviceImages(previous);
  if (service.imageUrls !== undefined
    && !(JSON.stringify(serviceImages(service)) === JSON.stringify(current)
      && service.imageUrl !== undefined && service.imageUrl !== (current[0] || ''))) {
    return serviceImages(service);
  }
  if (service.imageUrl === undefined) return current;
  if (!service.imageUrl) return [];
  return serviceImages({ imageUrls: [service.imageUrl, ...current.slice(1)] });
};

const discountedServicePriceFen = (originalPriceFen, discountTenths) => (
  discountTenths != null && discountTenths < 100
    ? Math.round(originalPriceFen * discountTenths / 10000) * 100
    : originalPriceFen
);

// Released merchant editors still calculate the selling price to the nearest fen.
const matchesServiceDiscount = (priceFen, originalPriceFen, discountTenths) => (
  priceFen === discountedServicePriceFen(originalPriceFen, discountTenths)
  || priceFen === Math.round(originalPriceFen * (discountTenths ?? 100) / 100)
);

const servicePricing = (service, previous = {}) => {
  const originalPriceFen = service.originalPriceFen === undefined
    ? previous.originalPriceFen : service.originalPriceFen;
  const discountTenths = service.discountTenths === undefined
    ? previous.discountTenths : service.discountTenths;
  // Released editors can change the selling price while echoing old price metadata.
  if (originalPriceFen != null
    && !matchesServiceDiscount(service.priceFen, originalPriceFen, discountTenths)) {
    return { priceFen: service.priceFen, originalPriceFen: null, discountTenths: null };
  }
  return { priceFen: service.priceFen, originalPriceFen, discountTenths };
};

const serviceForStorage = (service = {}, fallbackId = '', previous = {}) => {
  const tagIds = incomingServiceTagIds(service, previous);
  const staffSelectionRestricted = typeof service.staffSelectionRestricted === 'boolean'
    ? service.staffSelectionRestricted
    : typeof service.staffSelectionDisabled === 'boolean'
      ? service.staffSelectionDisabled
      : previous.staffSelectionRestricted === true || previous.staffSelectionDisabled === true;
  const promotionEnabled = typeof service.promotionEnabled === 'boolean'
    ? service.promotionEnabled
    : previous.promotionEnabled === true;
  const promotionReviewStatus = ['unsubmitted', 'pending', 'approved', 'rejected']
    .includes(service.promotionReviewStatus)
    ? service.promotionReviewStatus
    : previous.promotionReviewStatus || (previous.promotionEnabled ? 'approved' : 'unsubmitted');
  return {
    id: String(service.id || fallbackId).trim(),
    name: String(service.name || '').trim(),
    staffSelectionDisabled: staffSelectionRestricted,
    staffSelectionRestricted,
    selectableStaffIds: Array.from(new Set(service.selectableStaffIds ?? previous.selectableStaffIds ?? [])),
    promotionEnabled,
    promotionReviewStatus,
    promotionRejectReason: String(service.promotionRejectReason ?? previous.promotionRejectReason ?? ''),
    promotionReviewedAt: service.promotionReviewedAt ?? previous.promotionReviewedAt,
    tags: serviceTagLabels(tagIds),
    tagIds,
    ...servicePricing(service, previous),
    durationMinutes: service.durationMinutes,
    note: String(service.note || ''),
    imageUrl: serviceImages(service)[0] || '',
    imageUrls: serviceImages(service),
  };
};

const servicePayload = (service = {}) => {
  const normalized = serviceForStorage(service, service.id);
  return {
    ...normalized,
    imageUrl: publicImageUrl(normalized.imageUrl),
    imageUrls: normalized.imageUrls.map(publicImageUrl),
  };
};

const normalizeStaffRoleId = roleId => {
  const normalized = String(roleId || '').trim();
  return STAFF_ROLE_ID_SET.has(normalized) ? normalized : '';
};

const staffRoleIdFromLegacy = (role) => {
  const label = String(role || '').trim();
  return STAFF_ROLE_IDS_BY_LABEL.get(label) || LEGACY_STAFF_ROLE_IDS_BY_LABEL.get(label) || '';
};

const staffPayload = (profile = {}) => {
  const normalized = normalizeDocument(profile) || {};
  const { role: _legacyRole, ...staff } = normalized;
  return {
    ...staff,
    roleId: normalizeStaffRoleId(normalized.roleId),
    imageUrl: publicImageUrl(normalized.imageUrl || ''),
  };
};

const ratingSummary = (reviewCount, ratingTotal) => {
  const count = Number(reviewCount) || 0;
  const total = Number(ratingTotal) || 0;
  return {
    rating: count ? Math.round(total * 100 / count) / 100 : null,
    reviewCount: count,
    ratingTotal: total,
  };
};

const ratingSummaryFromReviews = (reviews = []) => ratingSummary(
  reviews.length,
  reviews.reduce((sum, review) => sum + Number(review.rating || 0), 0),
);

const staffRatingSummaryFromReviews = (reviews = []) => {
  const approved = reviews.filter(review => review.reviewStatus === 'approved');
  const scores = approved.map(review => review.ratings?.technique)
    .filter(score => typeof score === 'number' && score >= 1 && score <= 5);
  return {
    reviewCount: approved.length,
    techniqueRating: ratingSummary(scores.length, scores.reduce((sum, score) => sum + score, 0)).rating,
  };
};

const buildStaffPayload = (person, reviews = [], summary = staffRatingSummaryFromReviews(reviews)) => {
  const { reviews: _legacyReviews, rating: _legacyRating, ...profile } = person || {};
  const publicReviews = reviews.slice(0, PUBLIC_STAFF_REVIEWS_LIMIT);
  return {
    ...staffPayload(profile),
    reviews: publicReviews,
    rating: summary.techniqueRating,
    reviewCount: summary.reviewCount,
  };
};

// Public staff listings carry only the rating summary; review text is served by the paginated review endpoints.
const buildPublicStaffSummary = (person, summary = { techniqueRating: null, reviewCount: 0 }) => {
  const { reviews: _legacyReviews, rating: _legacyRating, ...profile } = person || {};
  return {
    ...staffPayload(profile),
    rating: summary.techniqueRating,
    reviewCount: summary.reviewCount,
  };
};

const publicReviewFromBooking = (bookingDocument, avatarUrl = '') => {
  const bookingValue = normalizeDocument(bookingDocument);
  const { pendingImageUrls, pendingMerchantReply, pendingEdit, ...review } = bookingValue.review || {};
  if (review.merchantReply?.reviewStatus && review.merchantReply.reviewStatus !== 'approved') {
    delete review.merchantReply;
  }
  return {
    ...review,
    imageUrl: publicImageUrl(review.imageUrl || ''),
    imageUrls: (review.imageUrls || []).map(publicImageUrl),
    avatarUrl: publicImageUrl(avatarUrl),
    bookingId: review.bookingId || bookingValue.id,
    staffId: bookingValue.staffId,
    staffName: bookingValue.staffName,
  };
};

const groupReviewsByStaff = (reviews = []) => reviews.reduce((grouped, review) => {
  (grouped[review.staffId] ||= []).push(review);
  return grouped;
}, {});

const buildSalonImageList = (salon) => {
  const images = [
    ...(Array.isArray(salon?.promoImages) ? salon.promoImages : []),
    ...(Array.isArray(salon?.images) ? salon.images : []),
  ];
  return [...new Set(images.filter(image => typeof image === 'string' && image.trim()))].slice(0, 20);
};

// 店铺封面：优先 image，其次宣传图和店铺图里的第一张。
const salonCoverImageUrl = (salon) => {
  const cover = [salon?.image, ...buildSalonImageList(salon)]
    .find(image => typeof image === 'string' && image.trim());
  return publicImageUrl(cover || '');
};

const stripSensitiveSalonFields = (salon = {}) => {
  const {
    licenseUrl,
    legalPersonIdFrontUrl,
    legalPersonIdBackUrl,
    addressProofUrl,
    licenseStatus,
    licenseRejectReason,
    licenseSubmittedAt,
    licenseReviewedAt,
    pendingContent,
    contentReviewStatus,
    contentRejectReason,
    contentReviewedAt,
    bookingCreationFence,
    ratingStats,
    ...publicSalon
  } = salon || {};
  return { ...publicSalon, isFeatured: publicSalon.isFeatured === true };
};

// Each process holds its own short-lived entries. Index.js propagates explicit invalidations.
const buildPublicSalonDetail = async (salonDocument, builder, now = Date.now()) => {
  const salon = normalizeDocument(salonDocument);
  const id = String(salon?.id || salon?._id || '');
  if (!id) return builder(salonDocument);
  const version = new Date(salon.updatedAt || 0).getTime() || 0;
  const key = `${id}:${version}`;
  const cached = publicSalonDetailCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const value = Promise.resolve().then(() => builder(salonDocument));
  publicSalonDetailCache.set(key, { expiresAt: now + PUBLIC_SALON_CACHE_TTL_MS, value });
  while (publicSalonDetailCache.size > PUBLIC_SALON_CACHE_MAX) {
    publicSalonDetailCache.delete(publicSalonDetailCache.keys().next().value);
  }
  try {
    return await value;
  } catch (error) {
    if (publicSalonDetailCache.get(key)?.value === value) publicSalonDetailCache.delete(key);
    throw error;
  }
};

const clearPublicSalonDetailCache = () => publicSalonDetailCache.clear();

module.exports = {
  AFTER_SALES_POLICY_IDS,
  BOOKING_SALON_PROJECTION,
  buildGeoLocation,
  buildPublicSalonDetail,
  buildPublicStaffSummary,
  buildSalonImageList,
  salonCoverImageUrl,
  buildStaffPayload,
  calculateDistanceKm,
  clearPublicSalonDetailCache,
  getCoordinates,
  groupReviewsByStaff,
  normalizeSalonTags,
  normalizeAfterSalesPolicyIds,
  normalizeReviewTags,
  normalizeServiceTagIds,
  normalizeDocument,
  ratingSummary,
  ratingSummaryFromReviews,
  REVIEW_TAGS,
  SERVICE_TAG_IDS,
  SERVICE_TAG_LABELS,
  STAFF_ROLE_IDS,
  STAFF_ROLE_LABELS,
  normalizeStaffRoleId,
  publicReviewFromBooking,
  serviceImages,
  serviceTagIdsFromLegacy,
  serviceTagLabels,
  resolveServiceTagIds,
  cutPriceFromFen,
  incomingServiceTagIds,
  incomingServiceImages,
  discountedServicePriceFen,
  matchesServiceDiscount,
  serviceForStorage,
  servicePayload,
  staffRoleIdFromLegacy,
  staffPayload,
  stripSensitiveSalonFields,
  toFiniteNumber,
};
