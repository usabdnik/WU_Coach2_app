const assert = require('node:assert/strict');
const test = require('node:test');

const importer = import('../migration/moyklass-groups.js');
const MOLODEZHNAYA = 33864;
const AVANGARD = 33866;
const EVENT = 148478;
const supported = new Set(['М-117', 'А-217']);

const classes = [
  { id: 1, courseId: MOLODEZHNAYA, name: 'M-117', status: 'opened' },
  { id: 2, courseId: AVANGARD, name: 'A-217', status: 'closed' },
  { id: 3, courseId: AVANGARD, name: 'А-219', status: 'archive' },
  { id: 4, courseId: EVENT, name: 'A-301', status: 'opened' },
  { id: 5, courseId: AVANGARD, name: 'А-999', status: 'opened' }
];

const join = (id, userId, classId, statusId = 2) => ({
  id, userId, classId, statusId, courseId: classes.find(group => group.id === classId).courseId
});

function fixture(joins, options = {}) {
  return async (endpoint, params) => {
    const programs = params.getAll('courseId').map(Number);
    assert.deepEqual(programs, [MOLODEZHNAYA, AVANGARD]);
    if (endpoint === 'classes') {
      return classes.filter(group => programs.includes(group.courseId));
    }
    assert.equal(endpoint, 'joins');
    assert.equal(params.get('statusId'), '2');
    const eligible = joins.filter(entry => programs.includes(entry.courseId) && entry.statusId === 2);
    const offset = Number(params.get('offset'));
    const size = options.pageSize || Number(params.get('limit'));
    return {
      joins: options.emptyAfterFirst && offset > 0 ? [] : eligible.slice(offset, offset + size),
      stats: { totalItems: eligible.length + (options.countChanges && offset > 0 ? 1 : 0) }
    };
  };
}

test('one current group is retained even with event, archive and additional enrollments', async () => {
  const { readPrimaryGroups } = await importer;
  const rows = [
    join(1, 101, 2),
    join(2, 101, 4),
    join(3, 101, 3),
    join(4, 101, 1, 51102),
    join(5, 102, 1),
    join(6, 102, 1),
    join(7, 103, 4)
  ];
  assert.deepEqual([...await readPrimaryGroups(fixture(rows), supported)], [[101, 'А-217'], [102, 'М-117']]);
});

test('two actual classes are ambiguous, including one with no Coach group code', async () => {
  const { readPrimaryGroups } = await importer;
  const rows = [join(1, 100, 1), join(2, 100, 2), join(3, 101, 1), join(4, 101, 5), join(5, 102, 5)];
  assert.equal((await readPrimaryGroups(fixture(rows), supported)).size, 0);
});

test('pagination finds a second group and never emits a result from a partial CRM roster', async () => {
  const { readPrimaryGroups } = await importer;
  const rows = [join(1, 100, 1), join(2, 101, 2), join(3, 100, 2)];
  assert.deepEqual([...await readPrimaryGroups(fixture(rows, { pageSize: 1 }), supported)], [[101, 'А-217']]);
  await assert.rejects(readPrimaryGroups(fixture(rows, { pageSize: 1, emptyAfterFirst: true }), supported), /Incomplete/);
  await assert.rejects(readPrimaryGroups(fixture(rows, { pageSize: 1, countChanges: true }), supported), /changing/);
});

test('malformed memberships and unexpected catalog gaps stop group assignment', async () => {
  const { readPrimaryGroups } = await importer;
  const read = fixture([]);
  await assert.rejects(readPrimaryGroups(async (endpoint, params) =>
    endpoint === 'classes' ? classes.filter(row => row.courseId === MOLODEZHNAYA) : read(endpoint, params), supported
  ), /Incomplete/);
  await assert.rejects(readPrimaryGroups(async (endpoint, params) =>
    endpoint === 'joins' ? {
      joins: [{ ...join(1, 100, 1), classId: 99 }],
      stats: { totalItems: 1 }
    } : read(endpoint, params), supported
  ), /Unconfirmed/);
});

test('subscription links are required for an existing athlete and must be unique in both directions', async () => {
  const { resolveSubscriptionOwners, selectAthlete } = await importer;
  const subscriptions = [
    { id: 11, userId: 101 }, { id: 12, userId: 101 }, { id: 13, userId: 102 },
    { id: 14, userId: 103 }, { id: 15, userId: 104 },
    { id: 16, userId: 105 }, { id: 17, userId: 105 }, { id: 18, userId: 106 },
    { id: 19, userId: 107 }, { id: 19, userId: 108 }
  ];
  const link = (id, athlete) => ({ moyklass_subscription_id: String(id), athlete_id: athlete });
  const owners = resolveSubscriptionOwners(subscriptions, [
    link(11, 'direct'), link(12, 'direct'),
    link(13, 'shared'), link(14, 'shared'),
    link(16, 'duplicate-a'), link(17, 'duplicate-b'),
    link(18, 'duplicated-link'), link(18, 'duplicated-link')
  ]);
  assert.equal(selectAthlete(owners.get('101'), '101', ['different-name-match'], false), 'direct');
  for (const id of ['102', '103', '105', '106', '107', '108']) assert.equal(owners.has(id), false);
  assert.equal(selectAthlete(owners.get('104'), '104', ['matched-only-by-name'], true), null);
  assert.equal(selectAthlete(owners.get('104'), '104', [], false), null);
  assert.equal(selectAthlete(owners.get('102'), '102', [], true), null);
});

test('a new athlete UUID survives retrying after the card is saved but the link is missing', async () => {
  const { athleteIdForCrmUser, normalizeAthleteName, selectAthlete } = await importer;
  const id = selectAthlete(null, '104', [], true);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(id, athleteIdForCrmUser('105'));
  assert.equal(selectAthlete(null, '104', [id], true), id);
  assert.equal(selectAthlete(null, '105', [id], true), null);
  assert.equal(normalizeAthleteName('  Петров   Иван Сергеевич '), 'петров иван сергеевич');
});
