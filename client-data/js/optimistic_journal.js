/** @typedef {import("../../types/app-runtime").OptimisticJournalEntry} OptimisticJournalEntry */
/** @typedef {import("../../types/app-runtime").OptimisticJournalEntryInput} OptimisticJournalEntryInput */

/**
 * @param {OptimisticJournalEntryInput} entry
 * @returns {OptimisticJournalEntry}
 */
function createEntry(entry) {
  return {
    clientMutationId: entry.message.clientMutationId,
    affectedIds: new Set(entry.affectedIds),
    dependsOn: new Set(entry.dependsOn),
    dependencyItemIds: new Set(entry.dependencyItemIds ?? []),
    rollback: entry.rollback,
    message: entry.message,
    serverSeq: entry.serverSeq === undefined ? undefined : entry.serverSeq,
  };
}

export function createOptimisticJournal() {
  /** @type {Map<string, OptimisticJournalEntry>} */
  const entries = new Map();
  /** @type {Map<string, string[]>} */
  const latestMutationIdsByItemId = new Map();
  /** @type {string[]} */
  let order = [];
  // Promoted entries: accepted by the server, no longer pending rollback,
  // but kept (with the server seq) so undo can tell whether an action was
  // confirmed and at which sequence. Capped; oldest entries are dropped.
  /** @type {Map<string, OptimisticJournalEntry>} */
  const promoted = new Map();
  /** @type {string[]} */
  let promotedOrder = [];
  const MAX_PROMOTED_ENTRIES = 200;

  /**
   * @param {string} clientMutationId
   * @returns {OptimisticJournalEntry | undefined}
   */
  function takePendingEntry(clientMutationId) {
    const entry = entries.get(clientMutationId);
    if (!entry) return undefined;
    removeEntryFromIndexes(entry);
    entries.delete(clientMutationId);
    order = order.filter((id) => id !== clientMutationId);
    return entry;
  }

  /**
   * @param {OptimisticJournalEntry} entry
   * @returns {void}
   */
  function addEntryToIndexes(entry) {
    for (const itemId of entry.affectedIds) {
      const mutationIds = latestMutationIdsByItemId.get(itemId) || [];
      mutationIds.push(entry.clientMutationId);
      latestMutationIdsByItemId.set(itemId, mutationIds);
    }
  }

  /**
   * @param {OptimisticJournalEntry} entry
   * @returns {void}
   */
  function removeEntryFromIndexes(entry) {
    for (const itemId of entry.affectedIds) {
      const mutationIds = latestMutationIdsByItemId.get(itemId);
      if (!mutationIds) continue;
      const nextMutationIds = mutationIds.filter(
        (clientMutationId) => clientMutationId !== entry.clientMutationId,
      );
      if (nextMutationIds.length === 0) {
        latestMutationIdsByItemId.delete(itemId);
        continue;
      }
      latestMutationIdsByItemId.set(itemId, nextMutationIds);
    }
  }

  /**
   * @param {Set<string>} rejectedIds
   * @returns {void}
   */
  function expandRejectedIds(rejectedIds) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of order) {
        const entry = entries.get(id);
        if (!entry || rejectedIds.has(id)) continue;
        for (const dependencyId of entry.dependsOn) {
          if (rejectedIds.has(dependencyId)) {
            rejectedIds.add(id);
            changed = true;
            break;
          }
        }
      }
    }
  }

  /**
   * @param {Set<string>} entryIds
   * @returns {OptimisticJournalEntry[]}
   */
  function removeEntries(entryIds) {
    if (entryIds.size === 0) return [];
    /** @type {OptimisticJournalEntry[]} */
    const removedEntries = [];
    order = order.filter((id) => {
      if (!entryIds.has(id)) return true;
      const entry = entries.get(id);
      if (entry) {
        removedEntries.push(entry);
        removeEntryFromIndexes(entry);
      }
      entries.delete(id);
      return false;
    });
    return removedEntries;
  }

  /** @returns {OptimisticJournalEntry[]} */
  function list() {
    return order.flatMap((clientMutationId) => {
      const entry = entries.get(clientMutationId);
      return entry ? [entry] : [];
    });
  }

  return {
    /**
     * Takes ownership of entry.message and entry.rollback. Callers must not
     * mutate them after append.
     * @param {OptimisticJournalEntryInput} entry
     * @returns {OptimisticJournalEntry}
     */
    append(entry) {
      const nextEntry = createEntry(entry);
      const existing = entries.get(nextEntry.clientMutationId);
      if (existing) removeEntryFromIndexes(existing);
      entries.set(nextEntry.clientMutationId, nextEntry);
      order = order.filter((id) => id !== nextEntry.clientMutationId);
      order.push(nextEntry.clientMutationId);
      addEntryToIndexes(nextEntry);
      return nextEntry;
    },
    /**
     * Promotes a pending entry: it leaves the rollback indexes and is kept
     * with the server-assigned sequence so later undo checks can see it.
     * @param {string} clientMutationId
     * @param {number} [serverSeq]
     * @returns {OptimisticJournalEntry[]}
     */
    promote(clientMutationId, serverSeq) {
      const entry = takePendingEntry(clientMutationId);
      if (!entry) return [];
      const promotedEntry = createEntry({
        affectedIds: entry.affectedIds,
        dependsOn: entry.dependsOn,
        dependencyItemIds: entry.dependencyItemIds,
        rollback: entry.rollback,
        message: entry.message,
        serverSeq: serverSeq === undefined ? entry.serverSeq : serverSeq,
      });
      promoted.set(clientMutationId, promotedEntry);
      promotedOrder = promotedOrder.filter((id) => id !== clientMutationId);
      promotedOrder.push(clientMutationId);
      while (promotedOrder.length > MAX_PROMOTED_ENTRIES) {
        const oldest = promotedOrder.shift();
        if (oldest !== undefined) promoted.delete(oldest);
      }
      return [promotedEntry];
    },
    /**
     * @param {string} clientMutationId
     * @returns {boolean}
     */
    has(clientMutationId) {
      return entries.has(clientMutationId) || promoted.has(clientMutationId);
    },
    /**
     * @param {string} clientMutationId
     * @returns {number | undefined}
     */
    promotedSeqForClientMutationId(clientMutationId) {
      return promoted.get(clientMutationId)?.serverSeq;
    },
    /**
     * @param {string} itemId
     * @returns {number | undefined}
     */
    lastPromotedSeqForItem(itemId) {
      let lastSeq;
      for (const id of promotedOrder) {
        const entry = promoted.get(id);
        if (
          entry &&
          entry.serverSeq !== undefined &&
          entry.affectedIds.has(itemId)
        ) {
          lastSeq =
            lastSeq === undefined
              ? entry.serverSeq
              : Math.max(lastSeq, entry.serverSeq);
        }
      }
      return lastSeq;
    },
    /** @returns {OptimisticJournalEntry[]} */
    promotedList() {
      return promotedOrder.flatMap((clientMutationId) => {
        const entry = promoted.get(clientMutationId);
        return entry ? [entry] : [];
      });
    },
    /**
     * @param {string} clientMutationId
     * @returns {OptimisticJournalEntry[]}
     */
    reject(clientMutationId) {
      if (!entries.has(clientMutationId)) return [];
      const rejectedIds = new Set([clientMutationId]);
      expandRejectedIds(rejectedIds);
      return removeEntries(rejectedIds);
    },
    /**
     * @param {readonly string[]} invalidatedIds
     * @returns {OptimisticJournalEntry[]}
     */
    rejectByInvalidatedIds(invalidatedIds) {
      const invalidatedIdSet = new Set(invalidatedIds);
      if (invalidatedIdSet.size === 0) return [];
      const rejectedIds = new Set();
      for (const id of order) {
        const entry = entries.get(id);
        if (!entry) continue;
        for (const affectedId of entry.affectedIds) {
          if (invalidatedIdSet.has(affectedId)) {
            rejectedIds.add(id);
            break;
          }
        }
        if (rejectedIds.has(id)) continue;
        for (const dependencyItemId of entry.dependencyItemIds) {
          if (invalidatedIdSet.has(dependencyItemId)) {
            rejectedIds.add(id);
            break;
          }
        }
      }
      expandRejectedIds(rejectedIds);
      // Promoted entries for the same items are no longer a sound basis
      // for undo either; drop them silently (they need no rollback).
      const invalidatedPromotedIds = promotedOrder.filter((id) => {
        const entry = promoted.get(id);
        if (!entry) return false;
        for (const affectedId of entry.affectedIds) {
          if (invalidatedIdSet.has(affectedId)) return true;
        }
        for (const dependencyItemId of entry.dependencyItemIds) {
          if (invalidatedIdSet.has(dependencyItemId)) return true;
        }
        return false;
      });
      for (const id of invalidatedPromotedIds) promoted.delete(id);
      if (invalidatedPromotedIds.length > 0) {
        const invalidatedPromotedIdSet = new Set(invalidatedPromotedIds);
        promotedOrder = promotedOrder.filter(
          (id) => !invalidatedPromotedIdSet.has(id),
        );
      }
      return removeEntries(rejectedIds);
    },
    /**
     * @param {ReadonlySet<string>} itemIds
     * @returns {Set<string>}
     */
    dependencyMutationIdsForItemIds(itemIds) {
      const dependencyMutationIds = new Set();
      for (const itemId of itemIds) {
        const mutationIds = latestMutationIdsByItemId.get(itemId);
        const clientMutationId =
          mutationIds === undefined
            ? undefined
            : mutationIds[mutationIds.length - 1];
        if (clientMutationId !== undefined) {
          dependencyMutationIds.add(clientMutationId);
        }
      }
      return dependencyMutationIds;
    },
    reset() {
      const pending = list();
      entries.clear();
      latestMutationIdsByItemId.clear();
      order = [];
      promoted.clear();
      promotedOrder = [];
      return pending;
    },
    list,
    size() {
      return order.length;
    },
  };
}
