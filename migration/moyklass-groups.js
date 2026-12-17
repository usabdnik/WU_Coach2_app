import { createHash } from 'node:crypto';

// Regular group training programs in MoyKlass: Молодёжная and Авангардная.
const GROUP_PROGRAMS = [33864, 33866];
const STUDYING = 2;
const CLASS_STATUSES = new Set(['opened', 'closed', 'archive']);
const PAGE_SIZE = 100;

const validId = id => Number.isSafeInteger(id) && id > 0;
const canonicalGroup = name => {
  const label = name.trim().replace(/^A-/, 'А-').replace(/^M-/, 'М-');
  return /^[МА]-[0-9]{1,4}$/.test(label) ? label : null;
};

function groupProgramParams() {
  const params = new URLSearchParams();
  for (const id of GROUP_PROGRAMS) params.append('courseId', String(id));
  return params;
}

/**
 * Read the complete group program roster before returning any assignments.
 * A closed enrollment still describes an operating group. An archived class does not.
 */
export async function readPrimaryGroups(read, supportedGroups) {
  const classes = await read('classes', groupProgramParams());
  if (!Array.isArray(classes)) throw new Error('Invalid group class list');
  const catalog = new Map();
  const programs = new Set();
  for (const row of classes) {
    if (!validId(row?.id) || catalog.has(row.id) || !GROUP_PROGRAMS.includes(row.courseId)
      || !CLASS_STATUSES.has(row.status) || typeof row.name !== 'string' || !row.name.trim()) {
      throw new Error('Invalid or duplicate group class');
    }
    catalog.set(row.id, row);
    programs.add(row.courseId);
  }
  if (programs.size !== GROUP_PROGRAMS.length) throw new Error('Incomplete group program catalog');

  const memberships = new Map();
  const seenJoins = new Set();
  let total;
  for (let offset = 0; ; ) {
    const params = groupProgramParams();
    params.set('statusId', STUDYING);
    params.set('limit', PAGE_SIZE);
    params.set('offset', offset);
    const page = await read('joins', params);
    const count = page?.stats?.totalItems;
    if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(page.joins)
      || page.joins.length > PAGE_SIZE || offset + page.joins.length > count
      || (total !== undefined && count !== total)) {
      throw new Error('Invalid or changing group enrollments page');
    }
    total = count;
    for (const join of page.joins) {
      const group = catalog.get(join?.classId);
      if (!validId(join?.id) || seenJoins.has(join.id) || !validId(join.userId)
        || join.statusId !== STUDYING || !group || group.courseId !== join.courseId) {
        throw new Error('Unconfirmed group enrollment');
      }
      seenJoins.add(join.id);
      if (group.status === 'archive') continue;
      if (!memberships.has(join.userId)) memberships.set(join.userId, new Set());
      memberships.get(join.userId).add(join.classId);
    }
    offset += page.joins.length;
    if (offset === total) break;
    if (page.joins.length === 0) throw new Error('Incomplete group enrollment listing');
  }

  const groups = new Map();
  for (const [userId, classIds] of memberships) {
    if (classIds.size !== 1) continue;
    const [classId] = classIds;
    const label = canonicalGroup(catalog.get(classId).name);
    if (label && supportedGroups.has(label)) groups.set(userId, label);
  }
  return groups;
}

/**
 * Use links that existed before this sync, and require a unique match in both
 * directions. A null result means the user has no existing subscription link.
 */
export function resolveSubscriptionOwners(subscriptions, links) {
  const bySubscription = new Map();
  const byUser = new Map();
  const byAthlete = new Map();
  const ambiguous = new Set();
  for (const row of subscriptions) {
    const id = String(row.id);
    const student = String(row.userId);
    if (!bySubscription.has(id)) bySubscription.set(id, new Set());
    bySubscription.get(id).add(student);
    if (!byUser.has(student)) byUser.set(student, new Set());
  }
  for (const users of bySubscription.values()) {
    if (users.size > 1) for (const user of users) ambiguous.add(user);
  }
  const seen = new Set();
  for (const row of links) {
    const id = row.moyklass_subscription_id;
    const users = bySubscription.get(id);
    const athlete = row.athlete_id;
    if (!users || typeof athlete !== 'string' || !athlete) throw new Error('Invalid subscription link');
    if (!byAthlete.has(athlete)) byAthlete.set(athlete, new Set());
    for (const user of users) {
      if (seen.has(id) || users.size !== 1) ambiguous.add(user);
      byUser.get(user).add(athlete);
      byAthlete.get(athlete).add(user);
    }
    seen.add(id);
  }

  const result = new Map();
  for (const [user, athletes] of byUser) {
    const [athlete] = athletes;
    if (ambiguous.has(user) || athletes.size > 1 || (athlete && byAthlete.get(athlete).size !== 1)) {
      continue;
    }
    result.set(user, athlete ?? null);
  }
  return result;
}

export function normalizeAthleteName(name) {
  return name.trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е');
}

// Use a stable UUID for new identities so interruption between creating the
// card and attaching its subscription can be retried without matching by name.
export function athleteIdForCrmUser(userId) {
  const namespace = Buffer.from('496f002343e44515850941d732a44533', 'hex');
  const bytes = createHash('sha1').update(namespace).update(userId).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function selectAthlete(owner, userId, names, uniqueName) {
  if (owner === undefined) return null;
  if (owner) return owner;
  const id = athleteIdForCrmUser(userId);
  if (!uniqueName || [...names].some(existingId => existingId !== id)) {
    return null;
  }
  return id;
}
