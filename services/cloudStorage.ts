import { supabase } from './supabase';
import { Question, BankMetadata, SpacedRepetitionItem, SyncLocalToCloudResult } from '../types';
import { normalizeToUuid, isUuid } from '../utils/uuid';
import {
  STORAGE_KEYS,
  getAllPracticeSessions,
  replaceAllPracticeSessions,
  clearChunkDraft,
  getBanksMeta,
  saveBanksMeta,
  getSpacedRepetition,
  getSpacedRepetitionItem,
  saveSpacedRepetitionMap
} from './storage';
import { ensureStableQuestionId, normalizeQuestionForPersistence } from '../utils/questionIdentity';
import { parseQuestions } from '../utils/typeGuards';
import { ChunkedPracticeSession, PracticeChunk, WriteResult } from '../types/battleTypes';

// Circuit breaker for practice_sessions table missing (60s TTL half-open recovery)
const CLOUD_PRACTICE_COOLDOWN_MS = 60_000;
let cloudPracticeDegradedAt: number | null = null;
let isSyncingPracticeSessions = false;

const isCloudPracticeAvailableNow = (): boolean => {
  if (cloudPracticeDegradedAt === null) return true;
  return Date.now() - cloudPracticeDegradedAt >= CLOUD_PRACTICE_COOLDOWN_MS;
};

const markCloudPracticeDegraded = (): void => {
  cloudPracticeDegradedAt = Date.now();
};

const markCloudPracticeRecovered = (): void => {
  cloudPracticeDegradedAt = null;
};

export const resetCloudPracticeAvailability = (): void => {
  cloudPracticeDegradedAt = null;
};

const SYNC_LOCK_NAME = 'mindspark_practice_sync';
const SYNC_LOCK_TIMEOUT_MS = 30_000;
const SYNC_LOCK_HEARTBEAT_MS = 10_000;
const FALLBACK_LOCK_KEY = 'mindspark_sync_lock_ts';

const BANKS_SYNC_LOCK_NAME = 'mindspark_banks_sync';
const BANKS_FALLBACK_LOCK_KEY = 'mindspark_banks_sync_lock_ts';

const parseFallbackLock = (raw: string): { ts: number; ownerId: string } | null => {
  const colonIndex = raw.indexOf(':');
  if (colonIndex === -1) {
    const ts = parseInt(raw, 10);
    return Number.isNaN(ts) ? null : { ts, ownerId: '' };
  }
  const ts = parseInt(raw.slice(0, colonIndex), 10);
  const ownerId = raw.slice(colonIndex + 1);
  return Number.isNaN(ts) ? null : { ts, ownerId };
};

const isAbortError = (err: unknown): boolean => {
  if (!err) return false;
  if (typeof err === 'object' && err !== null) {
    const maybeMsg = (err as { message?: unknown }).message;
    if (typeof maybeMsg === 'string' && (maybeMsg.includes('aborted') || maybeMsg.includes('AbortError'))) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('aborted') || msg.includes('AbortError');
};

export const runWithSyncLock = async <T>(
  cb: () => Promise<T>,
  lockName: string = SYNC_LOCK_NAME,
  fallbackKey: string = FALLBACK_LOCK_KEY
): Promise<T> => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks) {
    // Return the native request promise so browser cancellations are observed by callers.
    // The previous detached promise caused AbortError to surface as "Uncaught (in promise)".
    return locks.request<T>(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (lock === null) throw new Error('Sync lock held');
      return cb();
    });
  } else {
    const raw = localStorage.getItem(fallbackKey);
    const now = Date.now();
    if (raw) {
      const parsed = parseFallbackLock(raw);
      if (parsed) {
        if (now - parsed.ts < SYNC_LOCK_TIMEOUT_MS) {
          throw new Error('Sync lock held');
        }
        console.warn(`[Sync] Detected expired fallback lock (held for ${now - parsed.ts}ms). Overriding lock.`);
      }
    }

    const ownerId = `${Math.random().toString(36).slice(2)}_${now.toString(36)}`;
    const token = `${now}:${ownerId}`;
    localStorage.setItem(fallbackKey, token);

    await new Promise((r) => setTimeout(r, 30 + Math.random() * 40));
    // eslint-disable-next-line security/detect-possible-timing-attacks -- tab-local lock token is not secret material.
    if (localStorage.getItem(fallbackKey) !== token) {
      throw new Error('Sync lock held by another tab');
    }

    const heartbeatTimer = setInterval(() => {
      try {
        const currentRaw = localStorage.getItem(fallbackKey);
        if (!currentRaw) return;
        const currentParsed = parseFallbackLock(currentRaw);
        if (currentParsed && currentParsed.ownerId === ownerId) {
          localStorage.setItem(fallbackKey, `${Date.now()}:${ownerId}`);
        }
      } catch {
        // Ignore storage errors during heartbeat renewal
      }
    }, SYNC_LOCK_HEARTBEAT_MS);

    try {
      return await cb();
    } finally {
      clearInterval(heartbeatTimer);
      const currentRaw = localStorage.getItem(fallbackKey);
      if (currentRaw) {
        const currentParsed = parseFallbackLock(currentRaw);
        if (currentParsed && currentParsed.ownerId === ownerId) {
          localStorage.removeItem(fallbackKey);
        }
      }
    }
  }
};

const checkIsTableMissingError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as Record<string, unknown>;
  const msg = typeof errObj.message === 'string' ? errObj.message.toLowerCase() : '';
  const code = typeof errObj.code === 'string' ? errObj.code : '';
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    (msg.includes('practice_sessions') && (msg.includes('not found') || msg.includes('does not exist'))) ||
    msg.includes('schema cache')
  );
};

/**
 * Cloud Storage Service (Supabase)
 * All operations here require an authenticated user.
 */

export const getCloudBanks = async (): Promise<BankMetadata[]> => {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return [];

    const { data, error } = await supabase
      .from('banks')
      .select('*, questions(count)')
      .eq('user_id', user.id);

    if (error) {
      if (isAbortError(error)) {
        console.info('Fetch cloud banks aborted gracefully.');
        return [];
      }
      console.error('Error fetching cloud banks:', error);
      return [];
    }

    return (data ?? []).map(bank => ({
      id: bank.id,
      name: bank.title,
      createdAt: new Date(bank.created_at).getTime(),
      questionCount: bank.questions?.[0]?.count || 0,
      description: bank.description,
      folderId: bank.folder_id ?? undefined
    }));
  } catch (err) {
    if (isAbortError(err)) {
      console.info('Fetch cloud banks aborted gracefully (exception).');
    } else {
      console.error('Unexpected error fetching cloud banks:', err);
    }
    return [];
  }
};

export const createCloudBank = async (title: string, description: string = '', folderId?: string): Promise<string | null> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data, error } = await supabase
    .from('banks')
    .insert({
      title,
      description,
      user_id: user.id,
      folder_id: folderId || null
    })
    .select()
    .single();

  if (error) {
    console.error('Error creating cloud bank:', error);
    return null;
  }
  return data.id;
};

export const deleteCloudBank = async (bankId: string) => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    console.warn('[CloudStorage] deleteCloudBank called without authenticated user.');
    return;
  }

  const { error } = await supabase
    .from('banks')
    .delete()
    .eq('id', bankId)
    .eq('user_id', user.id);

  if (error) console.error('Error deleting cloud bank:', error);
};

export const updateCloudBankFolder = async (bankId: string, folderId: string | undefined) => {
  const { error } = await supabase
    .from('banks')
    .update({ folder_id: folderId || null })
    .eq('id', bankId);

  if (error) console.error('Error updating cloud bank folder:', error);
};

export const getCloudQuestions = async (bankId: string): Promise<Question[]> => {
  const { data, error } = await supabase
    .from('questions')
    .select('*')
    .eq('bank_id', bankId);

  if (error) {
    console.error('Error fetching cloud questions:', error);
    return [];
  }

  const rawQuestions = data.map(q => ({
    id: q.id,
    original_question_id: q.original_question_id ?? undefined,
    sourceQuestionKey: q.source_question_key ?? undefined,
    sourceFingerprint: q.source_fingerprint ?? undefined,
    question: q.question,
    options: q.options,
    answer: q.answer,
    type: q.type,
    hint: q.hint,
    explanation: q.explanation
  }));

  return parseQuestions(rawQuestions, 'cloud.getQuestions');
};

const addDirtyBank = (bankId: string) => {
  try {
    const raw = localStorage.getItem('mindspark_dirty_banks');
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list) && !list.includes(bankId)) {
      list.push(bankId);
      localStorage.setItem('mindspark_dirty_banks', JSON.stringify(list));
    }
  } catch (e) {
    console.warn('Failed to add dirty bank to local storage:', e);
  }
};

const removeDirtyBank = (bankId: string) => {
  try {
    const raw = localStorage.getItem('mindspark_dirty_banks');
    if (!raw) return;
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      const filtered = list.filter(id => id !== bankId);
      if (filtered.length === 0) {
        localStorage.removeItem('mindspark_dirty_banks');
      } else {
        localStorage.setItem('mindspark_dirty_banks', JSON.stringify(filtered));
      }
    }
  } catch (e) {
    console.warn('Failed to remove dirty bank from local storage:', e);
  }
};

const mapQuestionToDbRow = (q: Question, bankId: string) => {
  return {
    id: normalizeToUuid(q.id),
    bank_id: bankId,
    original_question_id: q.original_question_id ?? null,
    source_question_key: q.sourceQuestionKey ?? null,
    source_fingerprint: q.sourceFingerprint ?? null,
    question: q.question,
    options: q.options,
    answer: q.answer,
    type: q.type,
    hint: q.hint ?? null,
    explanation: q.explanation ?? null
  };
};

export const retryCleanupDirtyBanks = async (): Promise<void> => {
  try {
    const raw = localStorage.getItem('mindspark_dirty_banks');
    if (!raw) return;
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list) || list.length === 0) return;
    
    console.info('[CloudStorage] Retrying cleanup for dirty banks:', list);
    const remaining: string[] = [];
    const processedOrInvalidIds = new Set<string>();
    
    for (const bankId of list) {
      if (typeof bankId !== 'string') continue;
      try {
        const localQuestionsRaw = localStorage.getItem(STORAGE_KEYS.BANK_PREFIX + bankId);
        // 快取缺失防護 (D7-001)：若 localQuestionsRaw === null，代表本地快取已被清除，記警告，將該 bankId 移出 dirty list 並 continue，嚴禁執行全量 delete
        if (localQuestionsRaw === null) {
          console.warn(`[CloudStorage] Local cache missing for dirty bank ${bankId}. Removing from dirty list without deleting cloud questions.`);
          processedOrInvalidIds.add(bankId);
          continue;
        }

        let localQuestions: Question[];
        try {
          localQuestions = JSON.parse(localQuestionsRaw);
        } catch (parseErr) {
          console.warn(`[CloudStorage] Corrupt local questions JSON for bank ${bankId}:`, parseErr);
          remaining.push(bankId);
          continue;
        }

        if (!Array.isArray(localQuestions)) {
          console.warn(`[CloudStorage] Invalid local questions format for bank ${bankId}`);
          remaining.push(bankId);
          continue;
        }

        const validQuestions = parseQuestions(localQuestions, 'cloud.retryCleanupDirtyBanks');
        if (localQuestions.length > 0 && validQuestions.length === 0) {
          console.warn(`[CloudStorage] Corrupt local questions payload for dirty bank ${bankId}: all items invalid. Skipping upload.`);
          remaining.push(bankId);
          continue;
        }

        if (validQuestions.length > 0) {
          // 先補傳 upsert
          const dedupedById = new Map<string, Question>();
          validQuestions
            .map((q) => normalizeQuestionForPersistence(ensureStableQuestionId(q)))
            .forEach((q) => {
              dedupedById.set(normalizeToUuid(q.id), q);
            });
          const normalized = Array.from(dedupedById.values());
          const toUpsert = normalized.map((q) => mapQuestionToDbRow(q, bankId));

          const { error: upsertError } = await supabase
            .from('questions')
            .upsert(toUpsert, { onConflict: 'id' });

          if (upsertError) {
            console.warn(`[CloudStorage] Retry upsert failed for bank ${bankId}:`, upsertError.message);
            remaining.push(bankId);
            continue;
          }

          // 清理孤兒題目
          const keepIdsSet = new Set(toUpsert.map((r) => r.id));
          
          const { data: cloudQuestions, error: fetchError } = await supabase
            .from('questions')
            .select('id')
            .eq('bank_id', bankId);
            
          if (fetchError) {
            console.warn(`[CloudStorage] Retry fetch cloud questions failed for bank ${bankId}:`, fetchError.message);
            remaining.push(bankId);
            continue;
          }
          
          const cloudIds = (cloudQuestions ?? []).map(q => q.id);
          const toDeleteIds = cloudIds.filter(id => !keepIdsSet.has(id));
          
          if (toDeleteIds.length > 0) {
            let hasError = false;
            const batchSize = 500;
            for (let i = 0; i < toDeleteIds.length; i += batchSize) {
              const chunk = toDeleteIds.slice(i, i + batchSize);
              const { error: deleteError } = await supabase
                .from('questions')
                .delete()
                .in('id', chunk)
                .eq('bank_id', bankId);
              if (deleteError) {
                console.warn(`[CloudStorage] Retry delete orphans failed for bank ${bankId}:`, deleteError.message);
                hasError = true;
                break;
              }
            }
            if (hasError) {
              remaining.push(bankId);
              continue;
            }
          }
          const latestLocalRaw = localStorage.getItem(STORAGE_KEYS.BANK_PREFIX + bankId);
          if (latestLocalRaw === localQuestionsRaw || latestLocalRaw === null) {
            console.info(`Retry cleanup success for bank ${bankId}`);
            processedOrInvalidIds.add(bankId);
          } else {
            console.info(`Retry cleanup completed for bank ${bankId}, but local cache changed during retry; keeping dirty.`);
            remaining.push(bankId);
          }
        } else {
          // 本地題庫合法為空陣列 []，執行全量 delete
          const { error: deleteAllError } = await supabase.from('questions').delete().eq('bank_id', bankId);
          if (deleteAllError) {
            console.warn(`[CloudStorage] Retry delete all questions failed for bank ${bankId}:`, deleteAllError.message);
            remaining.push(bankId);
            continue;
          }
          const latestLocalRaw = localStorage.getItem(STORAGE_KEYS.BANK_PREFIX + bankId);
          if (latestLocalRaw === localQuestionsRaw || latestLocalRaw === null) {
            console.info(`Retry cleanup delete all success for bank ${bankId}`);
            processedOrInvalidIds.add(bankId);
          } else {
            console.info(`Retry cleanup delete all completed for bank ${bankId}, but local cache changed during retry; keeping dirty.`);
            remaining.push(bankId);
          }
        }
      } catch (bankErr) {
        console.warn(`[CloudStorage] Unexpected error processing dirty bank ${bankId}:`, bankErr);
        remaining.push(bankId);
      }
    }

    const latestRaw = localStorage.getItem('mindspark_dirty_banks');
    let latestList: string[] = [];
    if (latestRaw) {
      try {
        const parsedLatest: unknown = JSON.parse(latestRaw);
        if (Array.isArray(parsedLatest)) {
          latestList = parsedLatest.filter((id): id is string => typeof id === 'string');
        }
      } catch {
        latestList = [];
      }
    }
    const mergedRemaining = Array.from(
      new Set([
        ...latestList.filter((id) => !processedOrInvalidIds.has(id)),
        ...remaining,
      ])
    );

    if (mergedRemaining.length > 0) {
      localStorage.setItem('mindspark_dirty_banks', JSON.stringify(mergedRemaining));
    } else {
      localStorage.removeItem('mindspark_dirty_banks');
    }
  } catch (e) {
    console.warn('Failed to retry dirty banks cleanup:', e);
  }
};

export const saveCloudQuestions = async (bankId: string, questions: Question[], forceDeleteAll: boolean = false) => {
  const incomingCount = Array.isArray(questions) ? questions.length : (questions ? 1 : 0);
  if (incomingCount === 0 && !forceDeleteAll) {
    console.warn('[CloudStorage] saveCloudQuestions: Attempted to delete all questions without forceDeleteAll flag');
    throw new Error('Prevented accidental deletion of all questions. Force flag required.');
  }

  addDirtyBank(bankId);

  const validQuestions = parseQuestions(questions, 'cloud.saveQuestions');
  if (incomingCount > 0 && validQuestions.length === 0) {
    console.warn(
      `[CloudStorage] saveCloudQuestions rejected overwrite for bank "${bankId}": incoming payload has ${incomingCount} item(s) but all were invalid.`
    );
    removeDirtyBank(bankId);
    return;
  }

  const dedupedById = new Map<string, Question>();

  validQuestions
    .map((question) => normalizeQuestionForPersistence(ensureStableQuestionId(question)))
    .forEach((question) => {
      dedupedById.set(normalizeToUuid(question.id), question);
    });

  const normalized = Array.from(dedupedById.values());

  const toUpsert = normalized.map(q => mapQuestionToDbRow(q, bankId));

  const { error: upsertError } = await supabase
    .from('questions')
    .upsert(toUpsert, { onConflict: 'id' });

  if (upsertError) {
    console.error('Error saving cloud questions (upsert):', upsertError);
    throw new Error(`Failed to save cloud questions: ${upsertError.message}`);
  }

  // Cleanup rows that were removed locally: delete questions in this bank not in keep list.
  const keepIds = Array.from(new Set(toUpsert.map((q) => q.id))).filter((id) => typeof id === 'string' && id.length > 0);

  if (keepIds.length === 0) {
    if (!forceDeleteAll) {
      removeDirtyBank(bankId);
      console.warn('[CloudStorage] saveCloudQuestions: Attempted to delete all questions without forceDeleteAll flag');
      throw new Error('Prevented accidental deletion of all questions. Force flag required.');
    }
    console.info('[CloudStorage] saveCloudQuestions: keepIds is empty, will delete all questions for bank:', bankId);
    const { error: deleteAllError } = await supabase.from('questions').delete().eq('bank_id', bankId);
    if (deleteAllError) {
      console.warn('Error cleaning up cloud questions (delete all, non-fatal):', deleteAllError.message);
      addDirtyBank(bankId);
    } else {
      removeDirtyBank(bankId);
    }
    return;
  }

  // 獲取雲端該題庫現有的題目 IDs，找出需要被刪除的 orphans
  const { data: cloudQuestions, error: fetchError } = await supabase
    .from('questions')
    .select('id')
    .eq('bank_id', bankId);

  if (fetchError) {
    console.warn('Failed to fetch cloud question IDs for cleanup (non-fatal):', fetchError.message);
    addDirtyBank(bankId);
    return;
  }

  const cloudIds = (cloudQuestions ?? []).map(q => q.id);
  const keepIdsSet = new Set(keepIds);
  const toDeleteIds = cloudIds.filter(id => !keepIdsSet.has(id));

  if (toDeleteIds.length > 0) {
    console.info(`[CloudStorage] Cleaning up ${toDeleteIds.length} orphan questions from bank ${bankId}`);
    const batchSize = 500;
    let hasDeleteError = false;
    for (let i = 0; i < toDeleteIds.length; i += batchSize) {
      const chunk = toDeleteIds.slice(i, i + batchSize);
      const { error: deleteError } = await supabase
        .from('questions')
        .delete()
        .in('id', chunk)
        .eq('bank_id', bankId);

      if (deleteError) {
        console.warn('Cloud question cleanup failed (non-fatal):', deleteError.message);
        addDirtyBank(bankId);
        hasDeleteError = true;
        break; // 出錯時中斷，剩餘留待 retry
      }
    }
    if (!hasDeleteError) {
      removeDirtyBank(bankId);
    }
  } else {
    removeDirtyBank(bankId);
  }
};

/**
 * Migration: Local -> Cloud
 */
export const syncLocalToCloud = async (localBanks: BankMetadata[]): Promise<SyncLocalToCloudResult> => {
  return runWithSyncLock(async () => {
    // 重試髒題庫清理
    await retryCleanupDirtyBanks().catch(e => console.warn('Retry cleanup dirty banks failed:', e));

    const successIds: string[] = [];
    const failed: { id: string; name: string; error: string }[] = [];

    if (localBanks.length === 0) {
      return { successIds, failed };
    }

    // 限制同時同步的 bank 數量為 3
    const concurrencyLimit = 3;

    for (let i = 0; i < localBanks.length; i += concurrencyLimit) {
      const chunk = localBanks.slice(i, i + concurrencyLimit);

      const chunkPromises = chunk.map(async (bank) => {
        // 1. Create bank in cloud
        const cloudBankId = await createCloudBank(bank.name, bank.description || 'From local storage', bank.folderId ?? undefined);
        if (!cloudBankId) {
          throw new Error('Failed to create bank in cloud');
        }
        // 2. Get local questions
        let localQuestions: Question[] = [];
        try {
          const raw = localStorage.getItem(STORAGE_KEYS.BANK_PREFIX + bank.id);
          const parsed: unknown = raw ? JSON.parse(raw) : [];
          localQuestions = parseQuestions(parsed, 'cloud.syncLocalToCloud');
        } catch {
          localQuestions = [];
        }
        // 3. Save to cloud (skip empty banks; cache non-empty failure under cloudBankId for retry)
        if (localQuestions.length > 0) {
          try {
            await saveCloudQuestions(cloudBankId, localQuestions);
          } catch (saveErr) {
            try {
              localStorage.setItem(STORAGE_KEYS.BANK_PREFIX + cloudBankId, JSON.stringify(localQuestions));
            } catch (cacheErr) {
              console.warn(`[CloudStorage] Failed to cache questions for dirty bank ${cloudBankId}:`, cacheErr);
            }
            throw saveErr;
          }
        }
        return { id: bank.id, cloudBankId };
      });

      const results = await Promise.allSettled(chunkPromises);

      const currentBanks = getBanksMeta();
      results.forEach((r, idx) => {
        const bank = chunk[idx];
        if (r.status === 'fulfilled') {
          successIds.push(bank.id);
          const target = currentBanks.find(b => b.id === bank.id);
          if (target) {
            target.cloudSyncedAt = Date.now();
          }
        } else {
          const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
          console.error(`Error syncing bank ${bank.name} (${bank.id}):`, reason);
          failed.push({
            id: bank.id,
            name: bank.name,
            error: reason
          });
        }
      });
      saveBanksMeta(currentBanks);
    }

    return { successIds, failed };
  }, BANKS_SYNC_LOCK_NAME, BANKS_FALLBACK_LOCK_KEY);
};

type PracticeSessionStatus = 'active' | 'completed' | 'abandoned';

interface PracticeSessionRow {
  id: string;
  user_id: string;
  bank_ids: string[];
  bank_names: string[];
  bank_question_map: Record<string, string[]>;
  chunk_size: number;
  question_ids: string[];
  chunks: ChunkedPracticeSession['chunks'];
  status: PracticeSessionStatus;
  created_at: string;
  updated_at: string;
}

const toIsoTimestamp = (value: number): string => new Date(value).toISOString();

const toPracticeSessionRow = (session: ChunkedPracticeSession, userId: string): PracticeSessionRow => ({
  id: session.id,
  user_id: userId,
  bank_ids: session.bankIds,
  bank_names: session.bankNames,
  bank_question_map: session.bankQuestionMap,
  chunk_size: session.chunkSize,
  question_ids: session.questionIds,
  chunks: session.chunks,
  status: session.status,
  created_at: toIsoTimestamp(session.createdAt),
  updated_at: toIsoTimestamp(session.updatedAt),
});

const fromPracticeSessionRow = (row: PracticeSessionRow): ChunkedPracticeSession => ({
  id: row.id,
  userId: row.user_id,
  bankIds: row.bank_ids,
  bankNames: row.bank_names,
  bankQuestionMap: row.bank_question_map ?? {},
  chunkSize: row.chunk_size,
  questionIds: row.question_ids,
  chunks: row.chunks,
  status: row.status,
  createdAt: new Date(row.created_at).getTime(),
  updatedAt: new Date(row.updated_at).getTime(),
  dirty: false,
  retryCount: 0,
});

export interface PracticeSyncResult {
  uploaded: number;
  skipped: number;
  dirty: number;
}

const EMPTY_SYNC_RESULT: PracticeSyncResult = { uploaded: 0, skipped: 0, dirty: 0 };

export const getCloudPracticeSessions = async (): Promise<ChunkedPracticeSession[]> => {
  if (!isCloudPracticeAvailableNow()) return [];

  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return [];

    const { data, error } = await supabase
      .from('practice_sessions')
      .select('*')
      .eq('user_id', user.id)
      .order('updated_at', { ascending: false });

    if (error) {
      if (isAbortError(error)) {
        console.info('Fetch cloud practice sessions aborted gracefully.');
        return [];
      }
      console.error('Error fetching cloud practice sessions:', error);
      if (checkIsTableMissingError(error)) {
        markCloudPracticeDegraded();
        console.warn('Supabase practice_sessions table is missing. Gracefully degrading to local-only mode.');
      }
      return [];
    }

    markCloudPracticeRecovered();
    const rows = (data ?? []) as PracticeSessionRow[];
    return rows.map(fromPracticeSessionRow);
  } catch (err) {
    if (isAbortError(err)) {
      console.info('Fetch cloud practice sessions aborted gracefully (exception).');
    } else {
      console.error('Unexpected error fetching cloud practice sessions:', err);
    }
    return [];
  }
};

export const saveCloudPracticeSession = async (
  session: ChunkedPracticeSession,
  options?: { expectedUserId?: string; isCancelled?: () => boolean }
): Promise<WriteResult> => {
  if (options?.isCancelled?.()) return 'failed';
  if (!isCloudPracticeAvailableNow()) return 'degraded';

  const hasValidBankIds = Array.isArray(session.bankIds) && session.bankIds.every((id) => isUuid(id));
  if (!hasValidBankIds) {
    console.warn('[CloudStorage] Non-UUID bankIds detected, degrading practice session save to local-only.');
    return 'degraded';
  }

  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (options?.isCancelled?.()) return 'failed';
    if (!user || (options?.expectedUserId && user.id !== options.expectedUserId)) {
      return 'failed';
    }

    const row = toPracticeSessionRow({ ...session, userId: user.id }, user.id);
    const { error } = await supabase
      .from('practice_sessions')
      .upsert(row, { onConflict: 'id' });

    if (error) {
      if (checkIsTableMissingError(error)) {
        markCloudPracticeDegraded();
        console.warn('Supabase practice_sessions table is missing during save. Gracefully degrading to local-only mode.');
        return 'degraded';
      }
      console.error('Failed to save cloud practice session:', error);
      return 'failed';
    }

    markCloudPracticeRecovered();
    return 'saved';
  } catch (err) {
    console.error('Unexpected error saving cloud practice session:', err);
    return 'failed';
  }
};

export const deleteCloudPracticeSession = async (sessionId: string): Promise<void> => {
  if (!isCloudPracticeAvailableNow()) return;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const { error } = await supabase
    .from('practice_sessions')
    .delete()
    .eq('id', sessionId)
    .eq('user_id', user.id);

  if (error) {
    if (checkIsTableMissingError(error)) {
      markCloudPracticeDegraded();
      console.warn('Supabase practice_sessions table is missing during delete. Gracefully degrading to local-only mode.');
      return;
    }
    throw new Error(`Failed to delete cloud practice session: ${error.message}`);
  }
  markCloudPracticeRecovered();
};

export const abandonCloudPracticeSession = async (sessionId: string): Promise<void> => {
  if (!isCloudPracticeAvailableNow()) return;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return;

  const { error } = await supabase
    .from('practice_sessions')
    .update({
      status: 'abandoned',
      updated_at: new Date().toISOString(),
    })
    .eq('id', sessionId)
    .eq('user_id', user.id);

  if (error) {
    if (checkIsTableMissingError(error)) {
      markCloudPracticeDegraded();
      console.warn('Supabase practice_sessions table is missing during abandon. Gracefully degrading to local-only mode.');
      return;
    }
    throw new Error(`Failed to abandon cloud practice session: ${error.message}`);
  }
  markCloudPracticeRecovered();
};

const toValidScore = (s: unknown): number => {
  if (typeof s !== 'number' || Number.isNaN(s) || s < 0) return 0;
  return s;
};

const toValidTimestamp = (ts: unknown, fallback: number): number => {
  if (typeof ts !== 'number' || Number.isNaN(ts) || ts <= 0) return fallback;
  return ts;
};

export const mergeChunkedPracticeSessions = (
  local: ChunkedPracticeSession,
  cloud: ChunkedPracticeSession
): ChunkedPracticeSession => {
  const maxChunks = Math.max(local.chunks.length, cloud.chunks.length);
  const mergedChunks: PracticeChunk[] = [];

  for (let i = 0; i < maxChunks; i++) {
    const lc = local.chunks[i];
    const cc = cloud.chunks[i];

    if (!lc && cc) {
      mergedChunks.push(cc);
      continue;
    }
    if (lc && !cc) {
      mergedChunks.push(lc);
      continue;
    }

    if (lc.status === 'completed' && cc.status !== 'completed') {
      mergedChunks.push(lc);
    } else if (cc.status === 'completed' && lc.status !== 'completed') {
      mergedChunks.push(cc);
    } else if (lc.status === 'completed' && cc.status === 'completed') {
      const lcScore = toValidScore(lc.score);
      const ccScore = toValidScore(cc.score);
      const bestScore = Math.max(lcScore, ccScore);
      const lcCompletedAt = toValidTimestamp(lc.completedAt, 0);
      const ccCompletedAt = toValidTimestamp(cc.completedAt, 0);
      const latestCompletedAt = Math.max(lcCompletedAt, ccCompletedAt) || undefined;
      const lcStartedAt = toValidTimestamp(lc.startedAt, Infinity);
      const ccStartedAt = toValidTimestamp(cc.startedAt, Infinity);
      const earliestStartedAt = Math.min(lcStartedAt, ccStartedAt);

      const baseChunk = lcScore > ccScore
        ? lc
        : ccScore > lcScore
          ? cc
          : lcCompletedAt >= ccCompletedAt
            ? lc
            : cc;

      mergedChunks.push({
        ...baseChunk,
        score: bestScore,
        completedAt: latestCompletedAt,
        startedAt: earliestStartedAt === Infinity ? undefined : earliestStartedAt,
      });
    } else {
      const lcScore = toValidScore(lc.score);
      const ccScore = toValidScore(cc.score);
      const lcHasProgress = lc.status === 'in_progress' || lcScore > 0 || (lc.wrongQuestionIds && lc.wrongQuestionIds.length > 0);
      const ccHasProgress = cc.status === 'in_progress' || ccScore > 0 || (cc.wrongQuestionIds && cc.wrongQuestionIds.length > 0);

      if (lcHasProgress && !ccHasProgress) {
        mergedChunks.push(lc);
      } else if (ccHasProgress && !lcHasProgress) {
        mergedChunks.push(cc);
      } else {
        const safeLocalUpdated = toValidTimestamp(local.updatedAt, 0);
        const safeCloudUpdated = toValidTimestamp(cloud.updatedAt, 0);
        if (safeLocalUpdated >= safeCloudUpdated) {
          mergedChunks.push(lc);
        } else {
          mergedChunks.push(cc);
        }
      }
    }
  }

  const allCompleted = mergedChunks.length > 0 && mergedChunks.every((c) => c.status === 'completed');
  const mergedStatus = allCompleted
    ? 'completed'
    : (local.status === 'abandoned' || cloud.status === 'abandoned')
      ? 'abandoned'
      : 'active';

  const now = Date.now();
  const safeLocalCreated = toValidTimestamp(local.createdAt, now);
  const safeCloudCreated = toValidTimestamp(cloud.createdAt, now);
  const safeLocalUpdated = toValidTimestamp(local.updatedAt, now);
  const safeCloudUpdated = toValidTimestamp(cloud.updatedAt, now);

  return {
    ...local,
    chunks: mergedChunks,
    status: mergedStatus,
    createdAt: Math.min(safeLocalCreated, safeCloudCreated),
    updatedAt: Math.max(safeLocalUpdated, safeCloudUpdated),
    dirty: false,
    retryCount: 0,
    lastSyncError: undefined,
  };
};

export const syncLocalPracticeSessions = async (options?: {
  expectedUserId?: string;
  isCancelled?: () => boolean;
}): Promise<PracticeSyncResult> => {
  if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
  if (!isCloudPracticeAvailableNow()) return EMPTY_SYNC_RESULT;

  // 1. 同步並發鎖防護
  if (isSyncingPracticeSessions) {
    console.warn('[Sync] Already syncing practice sessions, skipping');
    return EMPTY_SYNC_RESULT;
  }

  isSyncingPracticeSessions = true;

  try {
    return await runWithSyncLock(async () => {
      if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return EMPTY_SYNC_RESULT;
      if (options?.isCancelled?.() || (options?.expectedUserId && user.id !== options.expectedUserId)) {
        return EMPTY_SYNC_RESULT;
      }

      const localSessions = getAllPracticeSessions();

      const { data: cloudRows, error } = await supabase
        .from('practice_sessions')
        .select('*')
        .eq('user_id', user.id);

      if (error) {
        // Gracefully handle abort errors
        if (isAbortError(error)) {
          console.info('Fetch cloud practice sessions aborted gracefully.');
          return EMPTY_SYNC_RESULT;
        }

        console.error('Failed to fetch cloud practice sessions before sync:', error);
        if (checkIsTableMissingError(error)) {
          markCloudPracticeDegraded();
          console.warn('Supabase practice_sessions table is missing. Gracefully degrading local sync.');
          return EMPTY_SYNC_RESULT;
        }
        if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
        const { data: { user: latestUser } } = await supabase.auth.getUser();
        if (!latestUser || latestUser.id !== user.id || (options?.expectedUserId && latestUser.id !== options.expectedUserId)) {
          return EMPTY_SYNC_RESULT;
        }
        const dirtySessions = localSessions.map((session) => ({
          ...session,
          dirty: true,
          retryCount: (session.retryCount ?? 0) + 1,
          lastSyncError: error.message,
        }));
        replaceAllPracticeSessions(dirtySessions);
        return { uploaded: 0, skipped: 0, dirty: dirtySessions.length };
      }

      markCloudPracticeRecovered();

      if (localSessions.length === 0 && (!cloudRows || cloudRows.length === 0)) {
        return EMPTY_SYNC_RESULT;
      }

      const cloudMap = new Map<string, ChunkedPracticeSession>(
        ((cloudRows ?? []) as PracticeSessionRow[]).map((row) => [row.id, fromPracticeSessionRow(row)])
      );

      const updatedLocalSessions: ChunkedPracticeSession[] = [];
      const dirtySessions: ChunkedPracticeSession[] = [];
      let uploaded = 0;
      let skipped = 0;

      const toCleanPracticeSession = (
        session: ChunkedPracticeSession,
        ownerUserId: string
      ): ChunkedPracticeSession => ({
        ...session,
        userId: ownerUserId,
        dirty: false,
        retryCount: 0,
        lastSyncError: undefined,
      });

      const toDirtyPracticeSession = (
        session: ChunkedPracticeSession,
        ownerUserId: string,
        writeResult: WriteResult
      ): ChunkedPracticeSession => ({
        ...session,
        userId: ownerUserId,
        dirty: true,
        retryCount: writeResult === 'failed' ? (session.retryCount ?? 0) + 1 : (session.retryCount ?? 0),
        lastSyncError: writeResult === 'degraded' ? 'cloud degraded' : 'cloud save failed',
      });

      // 處理本地的 sessions，並跟雲端做對比
      for (const localSession of localSessions) {
        if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
        const cloudSession = cloudMap.get(localSession.id);
        const now = Date.now();

        if (!cloudSession) {
          const cleanSession = toCleanPracticeSession(localSession, user.id);
          const writeResult = await saveCloudPracticeSession(cleanSession, {
            expectedUserId: user.id,
            isCancelled: options?.isCancelled,
          });
          if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
          if (writeResult === 'saved') {
            uploaded += 1;
            updatedLocalSessions.push(cleanSession);
          } else {
            const dirtySession = toDirtyPracticeSession(localSession, user.id, writeResult);
            dirtySessions.push(dirtySession);
            updatedLocalSessions.push(dirtySession);
          }
          continue;
        }

        // 時鐘異常防護：本地時間領先現在 5 分鐘以上
        const isLocalFuture = localSession.updatedAt > now + 5 * 60 * 1000;
        if (isLocalFuture) {
          console.warn(
            `[Sync] Detected potential clock drift for session ${localSession.id}. ` +
            `Local: ${new Date(localSession.updatedAt).toISOString()}, ` +
            `Cloud: ${new Date(cloudSession.updatedAt).toISOString()}. Overriding with cloud version.`
          );
          cloudSession.chunks
            .filter((c) => c.status === 'completed')
            .forEach((c) => clearChunkDraft(cloudSession.id, c.index));
          updatedLocalSessions.push(cloudSession);
          skipped += 1;
          continue;
        }

        // Chunk 級聯集合併 (Chunk-level Set Union Merge)
        const mergedSession = mergeChunkedPracticeSessions(localSession, cloudSession);

        const localCompletedCount = localSession.chunks.filter((c) => c.status === 'completed').length;
        const cloudCompletedCount = cloudSession.chunks.filter((c) => c.status === 'completed').length;
        const hasNewCompletedChunk = mergedSession.chunks.some(
          (mc) => mc.status === 'completed' && cloudSession.chunks[mc.index]?.status !== 'completed'
        );
        const hasBetterChunkScore = mergedSession.chunks.some((mc) => {
          const cc = cloudSession.chunks[mc.index];
          return cc && toValidScore(mc.score) > toValidScore(cc.score);
        });
        const hasLocalProgress = mergedSession.chunks.some((mc) => {
          const cc = cloudSession.chunks[mc.index];
          return mc.status === 'in_progress' && cc?.status !== 'in_progress' && cc?.status !== 'completed';
        });
        const hasStatusTransition = mergedSession.status !== cloudSession.status;

        let shouldUploadToCloud = false;
        if (hasNewCompletedChunk || hasBetterChunkScore || hasLocalProgress || hasStatusTransition) {
          shouldUploadToCloud = true;
        } else if (localCompletedCount > cloudCompletedCount) {
          shouldUploadToCloud = true;
        } else if (localCompletedCount === cloudCompletedCount) {
          shouldUploadToCloud = localSession.updatedAt > cloudSession.updatedAt;
        } else {
          shouldUploadToCloud = false;
        }

        const targetSession = mergedSession;

        // 精確草稿清理 (Chunk-specific Draft Reconcile)
        targetSession.chunks
          .filter((c) => c.status === 'completed')
          .forEach((c) => clearChunkDraft(targetSession.id, c.index));

        if (!shouldUploadToCloud) {
          skipped += 1;
          updatedLocalSessions.push(targetSession);
          continue;
        }

        const cleanMergedSession = toCleanPracticeSession(mergedSession, user.id);
        const writeResult = await saveCloudPracticeSession(cleanMergedSession, {
          expectedUserId: user.id,
          isCancelled: options?.isCancelled,
        });
        if (options?.isCancelled?.()) return EMPTY_SYNC_RESULT;
        if (writeResult === 'saved') {
          uploaded += 1;
          updatedLocalSessions.push(cleanMergedSession);
        } else {
          const dirtySession = toDirtyPracticeSession(mergedSession, user.id, writeResult);
          dirtySessions.push(dirtySession);
          updatedLocalSessions.push(dirtySession);
        }
      }

      // 處理「本地沒有但雲端有」的 sessions
      // 規格定義同步方向為 本機→雲端，因此 cloud-only sessions 不拉回本機
      // Cloud-only sessions 會保留在雲端不被刪除，但不會寫入 localStorage
      const localSessionIds = new Set(localSessions.map((s) => s.id));
      for (const [cloudId] of cloudMap.entries()) {
        if (!localSessionIds.has(cloudId)) {
          console.info(`[Sync] Cloud-only session ${cloudId} preserved on cloud (not pulled to local per spec).`);
          skipped += 1;
        }
      }

      // Re-check authenticated user before writing back to localStorage to prevent cross-account leak
      if (options?.isCancelled?.()) {
        return EMPTY_SYNC_RESULT;
      }
      const { data: { user: latestUser } } = await supabase.auth.getUser();
      if (!latestUser || latestUser.id !== user.id || (options?.expectedUserId && latestUser.id !== options.expectedUserId)) {
        return EMPTY_SYNC_RESULT;
      }

      // Re-read latest localStorage before writeback to avoid clobbering concurrent local writes
      const originalLocalUpdatedAtMap = new Map<string, number>(
        localSessions.map((s) => [s.id, s.updatedAt])
      );
      const latestLocalSessions = getAllPracticeSessions();
      const syncedMap = new Map<string, ChunkedPracticeSession>(
        updatedLocalSessions.map((s) => [s.id, s])
      );
      const finalLocalSessions: ChunkedPracticeSession[] = [];
      for (const latest of latestLocalSessions) {
        const synced = syncedMap.get(latest.id);
        const originalUpdatedAt = originalLocalUpdatedAtMap.get(latest.id);
        if (!synced) {
          finalLocalSessions.push(latest);
        } else if (originalUpdatedAt === undefined || latest.updatedAt > originalUpdatedAt) {
          finalLocalSessions.push(latest);
        } else {
          finalLocalSessions.push(synced);
        }
        syncedMap.delete(latest.id);
      }
      for (const remaining of syncedMap.values()) {
        finalLocalSessions.push(remaining);
      }

      replaceAllPracticeSessions(finalLocalSessions);
      return { uploaded, skipped, dirty: dirtySessions.length };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown';
    if (message.includes('Sync lock held')) {
      console.warn('[Sync] Sync lock held, skipping syncLocalPracticeSessions');
      return EMPTY_SYNC_RESULT;
    }
    if (isAbortError(err)) {
      console.info('Sync local practice sessions aborted gracefully.');
    } else {
      console.error('Unexpected error during syncLocalPracticeSessions:', err);
    }
    return EMPTY_SYNC_RESULT;
  } finally {
    isSyncingPracticeSessions = false;
  }
};

/**
 * Spaced Repetition Cloud Storage
 */

const getDirtySpacedRepetitionIds = (): string[] => {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DIRTY_SR);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
  } catch {
    return [];
  }
};

const saveDirtySpacedRepetitionIds = (ids: string[]): void => {
  try {
    if (ids.length === 0) {
      localStorage.removeItem(STORAGE_KEYS.DIRTY_SR);
    } else {
      localStorage.setItem(STORAGE_KEYS.DIRTY_SR, JSON.stringify(Array.from(new Set(ids))));
    }
  } catch (e) {
    console.warn('[CloudStorage] Failed to persist dirty SR queue:', e);
  }
};

const addDirtySpacedRepetitionId = (questionId: string): void => {
  if (!questionId.trim()) return;
  const current = getDirtySpacedRepetitionIds();
  if (!current.includes(questionId)) {
    saveDirtySpacedRepetitionIds([...current, questionId]);
  }
};

const removeDirtySpacedRepetitionIds = (questionIds: string[]): void => {
  if (questionIds.length === 0) return;
  const removeSet = new Set(questionIds);
  const next = getDirtySpacedRepetitionIds().filter((id) => !removeSet.has(id));
  saveDirtySpacedRepetitionIds(next);
};

export const getCloudSpacedRepetition = async (): Promise<SpacedRepetitionItem[]> => {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return [];

    const { data, error } = await supabase
      .from('question_progress')
      .select('*')
      .eq('user_id', user.id);

    if (error || !Array.isArray(data)) {
      if (error) console.error('Error fetching spaced repetition data:', error);
      return [];
    }

    return data.map(item => ({
      questionId: item.question_id,
      easinessFactor: Number(item.easiness_factor),
      interval: item.interval,
      repetitions: item.repetitions,
      nextReviewDate: item.next_review_date,
      lastReviewDate: item.last_review_date || undefined
    }));
  } catch (e) {
    console.error('Exception fetching spaced repetition data:', e);
    return [];
  }
};

const hasSpacedRepetitionAdvanced = (latestLocal: SpacedRepetitionItem | null, uploadedItem: SpacedRepetitionItem): boolean => {
  if (!latestLocal) return false;
  const latestLast = latestLocal.lastReviewDate ?? 0;
  const uploadedLast = uploadedItem.lastReviewDate ?? 0;
  return latestLast > uploadedLast || (latestLast === uploadedLast && latestLocal.repetitions > uploadedItem.repetitions);
};

export const saveCloudSpacedRepetition = async (
  item: SpacedRepetitionItem,
  options?: { expectedUserId?: string; isCancelled?: () => boolean }
): Promise<boolean> => {
  let hasUser = false;
  try {
    if (options?.isCancelled?.()) return false;
    const { data: { user } } = await supabase.auth.getUser();
    if (options?.isCancelled?.()) return false;
    if (!user || (options?.expectedUserId && user.id !== options.expectedUserId)) return false;
    hasUser = true;

    const { error } = await supabase
      .from('question_progress')
      .upsert({
        user_id: user.id,
        question_id: item.questionId,
        easiness_factor: item.easinessFactor,
        interval: item.interval,
        repetitions: item.repetitions,
        next_review_date: item.nextReviewDate,
        last_review_date: item.lastReviewDate || null
      }, {
        onConflict: 'user_id,question_id'
      });

    if (error) {
      console.error('Error saving spaced repetition data:', error);
      addDirtySpacedRepetitionId(item.questionId);
      return false;
    }

    const latestLocal = getSpacedRepetitionItem(item.questionId);
    if (!hasSpacedRepetitionAdvanced(latestLocal, item)) {
      removeDirtySpacedRepetitionIds([item.questionId]);
    }
    return true;
  } catch (e) {
    console.error('Exception saving spaced repetition data:', e);
    if (hasUser) {
      addDirtySpacedRepetitionId(item.questionId);
    }
    return false;
  }
};

export const hydrateCloudSpacedRepetition = async (options?: {
  expectedUserId?: string;
  isCancelled?: () => boolean;
}): Promise<number> => {
  try {
    if (options?.isCancelled?.()) return 0;

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return 0;
    if (options?.expectedUserId && user.id !== options.expectedUserId) return 0;
    if (options?.isCancelled?.()) return 0;

    const cloudItems = await getCloudSpacedRepetition();
    if (options?.isCancelled?.()) return 0;

    const { data: { user: currentUser } } = await supabase.auth.getUser();
    if (!currentUser) return 0;
    if (options?.expectedUserId && currentUser.id !== options.expectedUserId) return 0;
    if (currentUser.id !== user.id) return 0;

    if (cloudItems.length === 0) return 0;

    const localMap = getSpacedRepetition();
    const mergedMap: Record<string, SpacedRepetitionItem> = { ...localMap };
    let mergedCount = 0;

    for (const cloudItem of cloudItems) {
      const localItem = mergedMap[cloudItem.questionId];
      if (!localItem) {
        mergedMap[cloudItem.questionId] = cloudItem;
        mergedCount += 1;
        continue;
      }

      const localLast = localItem.lastReviewDate ?? 0;
      const cloudLast = cloudItem.lastReviewDate ?? 0;
      if (
        cloudLast > localLast ||
        (cloudLast === localLast && cloudItem.repetitions > localItem.repetitions)
      ) {
        mergedMap[cloudItem.questionId] = cloudItem;
        mergedCount += 1;
      }
    }

    if (mergedCount > 0) {
      saveSpacedRepetitionMap(mergedMap);
    }
    return mergedCount;
  } catch (e) {
    console.warn('[CloudStorage] Failed to hydrate cloud spaced repetition:', e);
    return 0;
  }
};

export const retryDirtySpacedRepetition = async (options?: {
  expectedUserId?: string;
  isCancelled?: () => boolean;
}): Promise<number> => {
  try {
    const dirtyIds = getDirtySpacedRepetitionIds();
    if (dirtyIds.length === 0) return 0;
    if (options?.isCancelled?.()) return 0;

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return 0;
    if (options?.expectedUserId && user.id !== options.expectedUserId) return 0;

    const expectedUserId = options?.expectedUserId ?? user.id;
    const localMap = getSpacedRepetition();
    let uploaded = 0;
    const resolvedIds: string[] = [];

    for (const questionId of dirtyIds) {
      if (options?.isCancelled?.()) break;

      const item = localMap[questionId];
      if (!item) {
        resolvedIds.push(questionId);
        continue;
      }

      const ok = await saveCloudSpacedRepetition(item, {
        expectedUserId,
        isCancelled: options?.isCancelled,
      });
      if (ok) {
        uploaded += 1;
        const latestLocal = getSpacedRepetitionItem(questionId);
        if (!hasSpacedRepetitionAdvanced(latestLocal, item)) {
          resolvedIds.push(questionId);
        }
      }
    }

    if (resolvedIds.length > 0 && !options?.isCancelled?.()) {
      const { data: { user: currentUser } } = await supabase.auth.getUser();
      if (currentUser && currentUser.id === user.id && (!options?.expectedUserId || currentUser.id === options.expectedUserId)) {
        removeDirtySpacedRepetitionIds(resolvedIds);
      }
    }
    return uploaded;
  } catch (e) {
    console.warn('[CloudStorage] Failed to retry dirty spaced repetition:', e);
    return 0;
  }
};

export const deleteCloudSpacedRepetition = async (questionId: string): Promise<boolean> => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return false;

  const { error } = await supabase
    .from('question_progress')
    .delete()
    .eq('user_id', user.id)
    .eq('question_id', questionId);

  if (error) {
    console.error('Error deleting spaced repetition data:', error);
    return false;
  }
  return true;
};
