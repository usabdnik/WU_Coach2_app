#!/usr/bin/env node

/**
 * Moyklass CRM → Supabase Import Script
 *
 * Синхронизирует учеников из api.moyklass.com в Supabase
 * - Получает токен через API ключ
 * - Загружает активные абонементы за текущий сезон
 * - Определяет активность по наличию действующего абонемента
 * - Переносит однозначную основную группу из групповых программ
 */

import { createClient } from '@supabase/supabase-js';
import { readFile } from 'node:fs/promises';
import dotenv from 'dotenv';
import {
  normalizeAthleteName, readPrimaryGroups, resolveSubscriptionOwners, selectAthlete
} from './moyklass-groups.js';

dotenv.config();

// ============================================
// CONFIGURATION
// ============================================

const MOYKLASS_API_KEY = process.env.MOYKLASS_API_KEY;
const MOYKLASS_BASE_URL = 'https://api.moyklass.com/v1';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://mjkssesvhowmncyctmvs.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

// ============================================
// VALIDATION
// ============================================

if (!MOYKLASS_API_KEY) {
  console.error('❌ MOYKLASS_API_KEY not found in environment variables');
  process.exit(1);
}

if (!SUPABASE_SERVICE_KEY) {
  console.error('❌ SUPABASE_SERVICE_KEY not found in environment variables');
  process.exit(1);
}

// ============================================
// CLIENTS
// ============================================

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
console.log('✅ Supabase client initialized');

// ============================================
// MOYKLASS API FUNCTIONS
// ============================================

/**
 * Get access token from Moyklass API
 */
async function getToken() {
  const response = await fetch(`${MOYKLASS_BASE_URL}/company/auth/getToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: MOYKLASS_API_KEY })
  });

  if (!response.ok) {
    throw new Error(`Failed to get token: ${response.statusText}`);
  }

  const data = await response.json();
  if (!data.accessToken) {
    throw new Error('No accessToken in response');
  }

  return data.accessToken;
}

async function fetchPrimaryGroups(token) {
  const index = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const lists = [...index.matchAll(/const AVAILABLE_GROUPS\s*=\s*\[([^\]]+)\]/g)];
  if (lists.length !== 1) throw new Error('Coach group catalog could not be read');
  const supported = new Set(lists[0][1].split(',').map(entry => entry.trim().slice(1, -1)));
  if (!supported.size || [...supported].some(name => !/^[МА]-[0-9]{1,4}$/.test(name))) {
    throw new Error('Invalid Coach group catalog');
  }
  return readPrimaryGroups(async (endpoint, params) => {
    const response = await fetch(`${MOYKLASS_BASE_URL}/company/${endpoint}?${params}`, {
      headers: { 'x-access-token': token },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error(`Group ${endpoint}: HTTP ${response.status}`);
    const data = await response.json();
    await sleep(250);
    return data;
  }, supported);
}

/**
 * Fetch ALL subscriptions with pagination (not just active)
 * Then filter by season dates client-side
 */
async function fetchActiveSubscriptions(token) {
  const subscriptions = [];
  const limit = 100;
  let offset = 0;
  let total;
  const seen = new Set();

  // Calculate current season: Sept 1 - Aug 31
  const today = new Date();
  const currentYear = today.getFullYear();
  const currentMonth = today.getMonth(); // 0-indexed
  
  // Season starts Sept 1
  // If we're before September, season started last year
  const seasonStartYear = currentMonth < 8 ? currentYear - 1 : currentYear;
  const seasonStart = new Date(seasonStartYear, 8, 1); // Sept 1
  const seasonEnd = today; // Today
  
  console.log(`📅 Сезон: ${seasonStart.toISOString().split('T')[0]} - ${seasonEnd.toISOString().split('T')[0]}`);

  while (true) {
    // Fetch ALL subscriptions (no statusId filter)
    const params = new URLSearchParams({
      limit: limit.toString(),
      offset: offset.toString()
    });

    const response = await fetch(`${MOYKLASS_BASE_URL}/company/userSubscriptions?${params}`, {
      headers: { 'x-access-token': token }
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch subscriptions: ${response.statusText}`);
    }

    const data = await response.json();
    const batch = data.subscriptions;
    const count = data.stats?.totalItems;
    if (!Array.isArray(batch) || !Number.isSafeInteger(count) || count < 0
      || (total !== undefined && count !== total) || offset + batch.length > count) {
      throw new Error('Incomplete or changing MoyKlass subscription history');
    }
    total = count;
    for (const sub of batch) {
      if (!Number.isSafeInteger(sub.id) || !Number.isSafeInteger(sub.userId) || seen.has(sub.id)) {
        throw new Error('Invalid or overlapping MoyKlass subscription history');
      }
      seen.add(sub.id);
    }

    subscriptions.push(...batch);

    offset += batch.length;
    if (offset === total) break;
    if (!batch.length) throw new Error('Incomplete MoyKlass subscription history');
    await sleep(250); // Rate limiting
  }

  console.log(`📊 Всего абонементов в CRM: ${subscriptions.length}`);

  // Filter: keep only subscriptions that were active during current season
  // A subscription overlaps with season if:
  // - endDate >= seasonStart (subscription didn't end before season)
  // - beginDate <= seasonEnd (subscription started before or during season)
  const seasonSubscriptions = subscriptions.filter(sub => {
    if (!sub.beginDate) return false; // Invalid subscription
    
    const subStart = new Date(sub.beginDate);
    const subEnd = sub.endDate ? new Date(sub.endDate) : new Date('2099-12-31'); // If no end date, consider it ongoing
    
    // Check overlap with season
    const overlaps = subEnd >= seasonStart && subStart <= seasonEnd;
    
    return overlaps;
  });

  console.log(`✅ Абонементов в текущем сезоне: ${seasonSubscriptions.length}`);
  
  // Log status distribution
  const statusCounts = {};
  seasonSubscriptions.forEach(sub => {
    const status = sub.statusId || 'unknown';
    statusCounts[status] = (statusCounts[status] || 0) + 1;
  });
  console.log('📋 По статусам:', statusCounts);

  return { seasonSubscriptions, history: subscriptions };
}

/**
 * Fetch user data by IDs
 */
async function fetchUsersMap(userIds, token) {
  const usersMap = {};
  const chunkSize = 100;

  for (let i = 0; i < userIds.length; i += chunkSize) {
    const chunk = userIds.slice(i, i + chunkSize);

    const params = new URLSearchParams();
    chunk.forEach(id => params.append('userIds[]', id));

    const response = await fetch(`${MOYKLASS_BASE_URL}/company/users?${params}`, {
      headers: { 'x-access-token': token }
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch users: ${response.statusText}`);
    }

    const data = await response.json();
    const users = data.users || [];

    users.forEach(user => {
      usersMap[String(user.id)] = user;
    });

    if (chunk.length === chunkSize) {
      await sleep(250); // Rate limiting
    }
  }

  return usersMap;
}

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Get current season date range (Sept - Aug)
 */
function getSeasonRange() {
  const today = new Date();
  const currentYear = today.getFullYear();
  const seasonStartYear = today.getMonth() >= 8 ? currentYear : currentYear - 1;

  return {
    start: new Date(seasonStartYear, 8, 1), // Sept 1
    end: new Date(seasonStartYear + 1, 7, 31) // Aug 31
  };
}

/**
 * Check if subscription is in current season
 */
function isSubscriptionInSeason(subscription, season) {
  const subBegin = subscription.beginDate ? new Date(subscription.beginDate) : null;
  const subEnd = subscription.endDate ? new Date(subscription.endDate) : null;

  if (!subEnd && !subBegin) return true;

  const seasonStart = season.start.getTime();
  const seasonEnd = season.end.getTime();

  return (
    (!subEnd || subEnd.getTime() >= seasonStart) &&
    (!subBegin || subBegin.getTime() <= seasonEnd)
  );
}

/**
 * Map Moyklass subscription status to database status
 * statusId: 1=paused, 2=active, 3=expired, 4=cancelled
 */
function mapSubscriptionStatus(statusId) {
  const statusMap = {
    '1': 'paused',
    '2': 'active',
    '3': 'expired',
    '4': 'cancelled'
  };
  return statusMap[String(statusId)] || 'unknown';
}

/**
 * Parse full name to lastName + firstName
 */
function parseFullName(fullName) {
  if (!fullName) return { lastName: '', firstName: '' };

  const parts = fullName.trim().split(/\s+/).filter(p => p);

  if (parts.length === 0) return { lastName: '', firstName: '' };

  const lastName = parts[0];
  const firstName = parts.slice(1).join(' ');

  return { lastName, firstName };
}

/**
 * Group subscriptions by user ID
 */
function groupSubscriptionsByUser(subscriptions) {
  const map = {};

  subscriptions.forEach(sub => {
    const userId = String(sub.userId);
    if (!map[userId]) map[userId] = [];
    map[userId].push(sub);
  });

  return map;
}

/**
 * Sleep helper for rate limiting
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================
// SUPABASE SYNC FUNCTIONS
// ============================================

async function readCoachTable(table, columns) {
  const pageSize = 500;
  const rows = new Map();
  let total;
  while (true) {
    const offset = rows.size;
    const { data, error, count } = await supabase.from(table)
      .select(columns, { count: 'exact' })
      .order('id')
      .range(offset, offset + pageSize - 1);
    if (error || !Array.isArray(data) || !Number.isSafeInteger(count) || count < 0
      || (total !== undefined && total !== count) || offset + data.length > count) {
      throw new Error(`Could not read all WU Coach ${table}`);
    }
    total = count;
    for (const row of data) {
      if (typeof row.id !== 'string' || rows.has(row.id)) throw new Error(`Invalid WU Coach ${table} row`);
      rows.set(row.id, row);
    }
    if (rows.size === total) return rows;
    if (!data.length) throw new Error(`Incomplete WU Coach ${table}`);
  }
}

/**
 * Sync subscription records to Supabase
 * Uses upsert logic to avoid duplicates
 */
async function syncSubscriptionsToSupabase(athleteId, subscriptions) {
  if (!subscriptions || subscriptions.length === 0) return;

  let syncedCount = 0;

  for (const sub of subscriptions) {
    try {
      // Check if subscription already exists
      const { data: existing, error: checkError } = await supabase
        .from('subscriptions')
        .select('id,athlete_id')
        .eq('moyklass_subscription_id', String(sub.id))
        .maybeSingle();

      if (checkError) throw checkError;

      const subscriptionData = {
        athlete_id: athleteId,
        moyklass_subscription_id: String(sub.id),
        start_date: sub.beginDate || null,
        end_date: sub.endDate || null,
        status: mapSubscriptionStatus(sub.statusId)
      };

      if (existing && existing.athlete_id !== athleteId) throw new Error('Subscription belongs to another athlete');
      const write = existing
        ? supabase
          .from('subscriptions')
          .update(subscriptionData)
          .eq('id', existing.id)
          .eq('athlete_id', athleteId)
        : supabase
          .from('subscriptions')
          .insert(subscriptionData);

      const { data: saved, error: saveError } = await write
        .select('athlete_id,moyklass_subscription_id').single();
      if (saveError) throw saveError;
      if (saved.athlete_id !== athleteId || saved.moyklass_subscription_id !== String(sub.id)) {
        throw new Error('Subscription link could not be confirmed');
      }

      syncedCount++;

    } catch {
      console.error('⚠️ An individual subscription could not be confirmed');
    }
  }

  return syncedCount;
}

// ============================================
// MAIN SYNC FUNCTION
// ============================================

async function syncAthletesFromMoyklass() {
  try {
    console.log('🚀 Starting Moyklass → Supabase sync...\n');

    // 1. Get access token
    console.log('🔑 Getting Moyklass access token...');
    const token = await getToken();
    console.log('✅ Token received\n');

    // 2. Get current season
    const season = getSeasonRange();
    console.log(`📅 Season: ${season.start.toISOString().split('T')[0]} → ${season.end.toISOString().split('T')[0]}\n`);

    // 3. Fetch active subscriptions
    console.log('📥 Fetching active subscriptions...');
    const { seasonSubscriptions: allSubscriptions, history } = await fetchActiveSubscriptions(token);
    console.log(`📊 Total subscriptions: ${allSubscriptions.length}`);

    // 4. Filter by season
    const seasonSubscriptions = allSubscriptions.filter(sub =>
      isSubscriptionInSeason(sub, season)
    );
    console.log(`✅ Season subscriptions: ${seasonSubscriptions.length}\n`);

    // 5. Group by user
    const subscriptionsByUser = groupSubscriptionsByUser(seasonSubscriptions);
    const userIds = Object.keys(subscriptionsByUser);
    console.log(`👥 Unique users with subscriptions: ${userIds.length}\n`);

    // 6. Fetch user data
    console.log('📥 Fetching user data...');
    const usersMap = await fetchUsersMap(userIds, token);
    console.log(`✅ Users data received: ${Object.keys(usersMap).length}\n`);

    const athletes = await readCoachTable('athletes', 'id,name,status,group_name,updated_at');
    const links = await readCoachTable('subscriptions', 'id,athlete_id,moyklass_subscription_id');
    const historicalIds = new Set(history.map(sub => String(sub.id)));
    const owners = resolveSubscriptionOwners(
      history, [...links.values()].filter(link => historicalIds.has(link.moyklass_subscription_id))
    );
    const athleteNames = new Map();
    for (const athlete of athletes.values()) {
      const name = normalizeAthleteName(athlete.name);
      if (!athleteNames.has(name)) athleteNames.set(name, new Set());
      athleteNames.get(name).add(athlete.id);
    }

    let groups = new Map();
    let groupReadFailed = false;
    try {
      groups = await fetchPrimaryGroups(token);
    } catch {
      groupReadFailed = true;
      console.error('⚠️ Не удалось подтвердить полный список групп');
    }

    const nameCounts = new Map();
    for (const user of Object.values(usersMap)) {
      if (!user.name) continue;
      const name = normalizeAthleteName(user.name);
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    }

    // 7. Sync to Supabase
    console.log('💾 Syncing to Supabase...\n');

    let athleteSuccessCount = 0;
    let subscriptionSuccessCount = 0;
    let groupSuccessCount = 0;
    let identitySkippedCount = 0;
    let errorCount = 0;

    for (const userId of userIds) {
      try {
        const userInfo = usersMap[userId];

        if (!userInfo || !userInfo.name) {
          identitySkippedCount++;
          continue;
        }

        const { lastName, firstName } = parseFullName(userInfo.name);
        const fullName = `${lastName} ${firstName}`.trim();

        // Determine status: active if has subscription in season
        const status = subscriptionsByUser[userId] && subscriptionsByUser[userId].length > 0
          ? 'active'
          : 'inactive';

        const owner = owners.get(userId);
        const title = normalizeAthleteName(fullName);
        const athleteId = selectAthlete(owner, userId, athleteNames.get(title) || [], nameCounts.get(title) === 1);
        if (!athleteId) {
          identitySkippedCount++;
          continue;
        }
        let athlete = athletes.get(athleteId);
        if (owner && !athlete) throw new Error('Linked athlete could not be found');
        if (!athlete) {
          const { data, error } = await supabase.from('athletes')
            .insert({ id: athleteId, name: fullName, status })
            .select('id,status,group_name,updated_at').single();
          if (error) throw error;
          if (data.id !== athleteId) throw new Error('Athlete creation could not be confirmed');
          athlete = data;
        }

        // Confirm the subscription link before assigning a group to a new athlete.
        const userSubscriptions = subscriptionsByUser[userId] || [];
        const syncedSubs = await syncSubscriptionsToSupabase(athleteId, userSubscriptions);
        subscriptionSuccessCount += syncedSubs;
        if (syncedSubs !== userSubscriptions.length) throw new Error('Some subscriptions could not be synchronized');
        const group = groups.get(Number(userId));

        const groupChanged = group && group !== athlete.group_name;
        if (groupChanged || status !== athlete.status) {
          let query = supabase.from('athletes').update({
            status,
            updated_at: new Date().toISOString(),
            ...(groupChanged ? { group_name: group } : {})
          }).eq('id', athleteId);
          query = athlete.updated_at === null ? query.is('updated_at', null) : query.eq('updated_at', athlete.updated_at);
          const { data, error } = await query.select('id,group_name').single();
          if (error) throw error;
          if (data.id !== athleteId || (groupChanged && data.group_name !== group)) {
            throw new Error('Athlete update could not be confirmed');
          }
          if (groupChanged) groupSuccessCount++;
        }
        athleteSuccessCount++;

      } catch {
        console.error('❌ An individual athlete sync could not be confirmed');
        errorCount++;
      }
    }

    // ============================================
    // SUMMARY
    // ============================================

    console.log('\n' + '='.repeat(50));
    console.log('📊 SYNC RESULTS');
    console.log('='.repeat(50));
    console.log(`✅ Athletes synced: ${athleteSuccessCount}`);
    console.log(`✅ Subscriptions synced: ${subscriptionSuccessCount}`);
    console.log(`✅ Основные группы обновлены: ${groupSuccessCount}`);
    console.log(`⚠️ Карточки без однозначной привязки пропущены: ${identitySkippedCount}`);
    console.log(`❌ Errors: ${errorCount}`);

    console.log('='.repeat(50));

    if (errorCount === 0 && !groupReadFailed) {
      console.log('🎉 Sync completed successfully!');
      process.exit(0);
    } else {
      console.log('⚠️  Sync completed with errors');
      process.exit(1);
    }

  } catch (error) {
    console.error('💥 Critical sync failure:', error.name);
    process.exit(1);
  }
}

// ============================================
// RUN
// ============================================

console.log('🚀 Moyklass CRM → Supabase Sync\n');
syncAthletesFromMoyklass();
