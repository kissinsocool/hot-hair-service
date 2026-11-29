const assert = require('node:assert/strict');
const test = require('node:test');
const registerAdminRoutes = require('./admin');

const matchesIn = (value, condition) => (condition?.$in ? condition.$in.includes(value) : value === condition);
const inRange = (date, range) => !range || (date >= range.$gte && date < range.$lt);

function chain(rows, onQuery) {
  let skip = 0;
  let limit = Infinity;
  let sorted = false;
  return {
    select() { return this; },
    sort() { sorted = true; return this; },
    skip(value) { skip = value; return this; },
    limit(value) { limit = value; return this; },
    async lean() {
      onQuery?.();
      const list = sorted ? [...rows].sort((a, b) => b.createdAt - a.createdAt) : rows;
      return list.slice(skip, skip + limit);
    },
  };
}

function setup() {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method, (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
  ]));
  // Business day 2026-11-28 in Asia/Shanghai is 2026-11-27T16:00Z to 2026-11-28T16:00Z.
  const events = [
    { name: 'booking_started', userId: 'u1', anonymousId: 'a1', salonId: 's1', serviceId: 'svc1', createdAt: new Date('2026-11-28T02:00:00Z') },
    { name: 'booking_started', userId: 'u2', anonymousId: 'a2', salonId: 's1', serviceId: 'svc1', createdAt: new Date('2026-11-28T03:00:00Z') },
    { name: 'booking_started', userId: '', anonymousId: 'a3', salonId: 's2', serviceId: '', createdAt: new Date('2026-11-28T04:00:00Z') },
    { name: 'booking_started', userId: 'u1', anonymousId: 'a1', salonId: 's1', serviceId: 'svc1', createdAt: new Date('2026-11-27T15:59:59Z') },
    { name: 'salon_detail_click', userId: 'u1', anonymousId: 'a1', salonId: 's2', serviceId: '', createdAt: new Date('2026-11-28T01:00:00Z') },
  ];
  const bookings = [
    { userId: 'u1', salonId: 's1', createdAt: new Date('2026-11-28T02:05:00Z') },
    // Booked before starting again, so it does not count for u2's start.
    { userId: 'u2', salonId: 's1', createdAt: new Date('2026-11-28T02:30:00Z') },
  ];
  const calls = { bookings: 0 };
  const eventMatches = query => events.filter(event =>
    event.name === query.name && inRange(event.createdAt, query.createdAt));
  registerAdminRoutes(app, {
    rateLimits: { upload: [] },
    AnalyticsEvent: {
      find: query => chain(eventMatches(query)),
      countDocuments: async query => eventMatches(query).length,
    },
    ClientUser: {
      find: query => chain([
        { id: 'u1', account: 'acc1', displayName: '小王', phone: '13800000001' },
        { id: 'u2', account: 'acc2', displayName: '', phone: '' },
      ].filter(user => matchesIn(user.id, query.id))),
    },
    Salon: {
      find: query => chain([
        { id: 's1', name: '一号店', services: [{ id: 'svc1', name: '剪发' }] },
        { id: 's2', name: '二号店', services: [] },
      ].filter(salon => matchesIn(salon.id, query.id))),
    },
    Booking: {
      find: query => chain(bookings.filter(booking =>
        matchesIn(booking.userId, query.userId) && inRange(booking.createdAt, query.createdAt)), () => calls.bookings++),
    },
    normalizePagination: query => {
      const limit = Number(query.limit) || 50;
      return { page: Number(query.page) || 1, limit, skip: ((Number(query.page) || 1) - 1) * limit };
    },
    setPaginationHeaders: (res, _pagination, total) => { res.headers.total = total; },
  });
  return {
    calls,
    async request(query) {
      const res = {
        statusCode: 200, body: null, headers: {},
        status(code) { this.statusCode = code; return this; },
        json(value) { this.body = value; return this; },
      };
      await routes.get('get:/api/admin/analytics/events')({ query }, res);
      return res;
    },
  };
}

test('booking start details list one business day newest first with user, salon, service and submission', async () => {
  const f = setup();
  const res = await f.request({ name: 'booking_started', date: '2026-11-28' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.total, 3);
  assert.deepEqual(res.body.map(row => row.anonymousId), ['a3', 'a2', 'a1']);
  const [anonymous, second, first] = res.body;
  assert.equal(anonymous.user, null);
  assert.equal(anonymous.salonName, '二号店');
  assert.equal(anonymous.bookingSubmitted, false);
  assert.equal(second.bookingSubmitted, false);
  assert.deepEqual(first.user, { account: 'acc1', displayName: '小王', phone: '13800000001' });
  assert.equal(first.salonName, '一号店');
  assert.equal(first.serviceName, '剪发');
  assert.equal(first.bookingSubmitted, true);
});

test('salon click details carry no submission flag and skip the booking lookup', async () => {
  const f = setup();
  const res = await f.request({ name: 'salon_detail_click', date: '2026-11-28' });
  assert.equal(res.headers.total, 1);
  assert.equal(res.body[0].salonName, '二号店');
  assert.equal('bookingSubmitted' in res.body[0], false);
  assert.equal(f.calls.bookings, 0);
});

test('analytics event details reject unlisted events and invalid dates', async () => {
  const f = setup();
  assert.equal((await f.request({ name: 'home_exposure', date: '2026-11-28' })).statusCode, 400);
  assert.equal((await f.request({ name: 'booking_started', date: '2026-13-01' })).statusCode, 400);
});
