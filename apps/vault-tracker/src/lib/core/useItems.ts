// Copyright (c) 2026 Nrupal Akolkar
// SPDX-License-Identifier: Apache-2.0

import { useState, useCallback, useMemo, useEffect } from 'react';
import { db, type EncryptedItem } from './db';
import { encryptData, decryptData } from './crypto';
import { getEntitlement, FREE_LIMIT_PER_MODULE, LicenseLimitError, emitLimitReached } from './license';
import { createEncryptedBackup, restoreEncryptedBackup } from './backup';
import { v4 as uuidv4 } from 'uuid';

// This is the plaintext shape of the data used by the UI
export interface DecryptedItem<T = any> {
  id: string;
  vaultId: string;
  type: 'note' | 'task' | 'habit' | 'expense';
  createdAt: number;
  updatedAt: number;
  priority: 'low' | 'medium' | 'high' | 'critical';
  isFlagged: boolean;
  color?: 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'gray' | 'none';
  tags: string[];
  payload: T; // The actual structured content depending on `type`
}

/** React hook for one vault's items: loads and decrypts them (skipping any item that fails to decrypt), and provides create, update, delete, import and export operations, enforcing the free-plan per-module cap on create. */
export function useItems(activeVaultId: string | undefined, key: CryptoKey | null) {
  const [items, setItems] = useState<DecryptedItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  // Load and Decrypt all items for the active vault
  const loadItems = useCallback(async () => {
    if (!activeVaultId || !key) {
      setItems([]);
      return;
    }

    setIsLoading(true);
    try {
      const encryptedItems = await db.items.where('vaultId').equals(activeVaultId).toArray();
      
      // P0 resilience: decrypt per-item so a single corrupt/undecryptable record
      // cannot make the whole vault render empty (was Promise.all, which rejected atomically).
      const decryptedItems: DecryptedItem[] = [];
      const failedIds: string[] = [];
      for (const item of encryptedItems) {
        try {
          const payloadString = await decryptData(key, item.encryptedPayload, item.nonce);
          decryptedItems.push({ ...item, payload: JSON.parse(payloadString) } as DecryptedItem);
        } catch (itemErr) {
          failedIds.push(item.id);
          console.error(`Skipping item ${item.id}: failed to decrypt/parse.`, itemErr);
        }
      }
      if (failedIds.length > 0) console.warn(`${failedIds.length} item(s) skipped (could not decrypt).`);
      
      setItems(decryptedItems.sort((a,b) => b.updatedAt - a.updatedAt));
    } catch (e) {
      console.error('Failed to load items', e);
    } finally {
      setIsLoading(false);
    }
  }, [activeVaultId, key]);

  // Auto-load effect
  useEffect(() => {
    loadItems();
  }, [loadItems]);

  // Create & Encrypt a new item
  const createItem = async (
    type: 'note' | 'task' | 'habit' | 'expense',
    payload: any,
    tags: string[] = [],
    priority: DecryptedItem['priority'] = 'low'
  ) => {
    if (!activeVaultId || !key) throw new Error('Vault is locked');

    // P0 license gate: free tier is capped at FREE_LIMIT_PER_MODULE items PER MODULE.
    // Pro is unlimited (bounded only by device storage). Enforced at the single
    // createItem choke point so every module (notes/tasks/habits/ledger) inherits it.
    if (getEntitlement() === 'free') {
      const existingCount = await db.items
        .where('vaultId')
        .equals(activeVaultId)
        .and((i) => i.type === type)
        .count();
      if (existingCount >= FREE_LIMIT_PER_MODULE) {
        emitLimitReached(type, FREE_LIMIT_PER_MODULE);
        throw new LicenseLimitError(type, FREE_LIMIT_PER_MODULE);
      }
    }

    const plaintextPayload = JSON.stringify(payload);
    const { ciphertext, nonce } = await encryptData(key, plaintextPayload);

    const newItem: EncryptedItem = {
      id: uuidv4(),
      vaultId: activeVaultId,
      type,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      v: 1, // Start at v1
      history: [],
      priority,
      isFlagged: false,
      color: 'none',
      tags,
      encryptedPayload: ciphertext,
      nonce,
    };

    await db.items.add(newItem);
    await loadItems(); // Refresh the list
    return newItem.id;
  };

  // Update & Re-encrypt an existing item
  const updateItem = async (id: string, updates: Partial<DecryptedItem>) => {
     if (!key) throw new Error('Vault is locked');
     const existing = await db.items.get(id);
     if (!existing) throw new Error('Item not found');

     let newCiphertext = existing.encryptedPayload;
     let newNonce = existing.nonce;
     let newV = (existing.v || 1) + 1;
     let newHistory = existing.history || [];

     // If payload changed, re-encrypt and capture history
     if (updates.payload !== undefined) {
          const plaintextPayload = JSON.stringify(updates.payload);
          const { ciphertext, nonce } = await encryptData(key, plaintextPayload);
          
          // Add current state to history before updating (cap at 5 entries)
          newHistory = [
            { v: existing.v || 1, payload: existing.encryptedPayload, nonce: existing.nonce, updatedAt: existing.updatedAt },
            ...newHistory
          ].slice(0, 5);

          newCiphertext = ciphertext;
          newNonce = nonce;
     }

     await db.items.update(id, {
         ...updates,
         updatedAt: Date.now(),
         v: newV,
         history: newHistory,
         encryptedPayload: newCiphertext,
         nonce: newNonce,
     });
     
     await loadItems();
  };

  const deleteItem = async (id: string) => {
      await db.items.delete(id);
      await loadItems();
  };

  const exportData = useCallback((format: 'json' | 'csv' | 'txt') => {
    if (items.length === 0) return;

    let content = '';
    let fileName = `vault-export-${new Date().toISOString().split('T')[0]}`;

    if (format === 'json') {
      content = JSON.stringify(items, null, 2);
      fileName += '.json';
    } else if (format === 'csv') {
      const headers = ['Type', 'CreatedAt', 'UpdatedAt', 'Priority', 'Flagged', 'Tags', 'Payload'];
      const rows = items.map(i => [
        i.type,
        new Date(i.createdAt).toISOString(),
        new Date(i.updatedAt).toISOString(),
        i.priority,
        i.isFlagged,
        i.tags.join(';'),
        JSON.stringify(i.payload).replace(/"/g, '""')
      ].join(','));
      content = [headers.join(','), ...rows].join('\n');
      fileName += '.csv';
    } else if (format === 'txt') {
      content = items.map(i => {
        return `[${i.type.toUpperCase()}] ${new Date(i.createdAt).toLocaleString()}\nPriority: ${i.priority}\nTags: ${i.tags.join(', ')}\nContent: ${JSON.stringify(i.payload, null, 2)}\n-------------------\n`;
      }).join('\n');
      fileName += '.txt';
    }

    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [items]);

  const allTags = useMemo(() => {
    const tags = new Set<string>();
    items.forEach(item => item.tags.forEach(t => tags.add(t)));
    return Array.from(tags);
  }, [items]);

  const importData = useCallback(async (content: string, format: 'json' | 'text' | 'ics' | 'csv') => {
    if (!activeVaultId || !key) throw new Error('Vault is locked');

    let count = 0;
    
    if (format === 'json') {
      try {
        const data = JSON.parse(content);
        const list = Array.isArray(data) ? data : [data];
        for (const item of list) {
          await createItem(item.type || 'note', item.payload || item, item.tags || [], item.priority || 'medium');
          count++;
        }
      } catch (e) {
        throw new Error('Invalid JSON format');
      }
    } else if (format === 'text') {
      const lines = content.split('\n').filter(l => l.trim().length > 0);
      for (const line of lines) {
        await createItem('note', { content: line }, ['imported-txt'], 'medium');
        count++;
      }
    } else if (format === 'ics') {
      // Basic ICS Parser
      const events = content.split('BEGIN:VEVENT');
      events.shift(); // Remove header
      for (const event of events) {
        const summaryMatch = event.match(/SUMMARY:(.*)/);
        const descriptionMatch = event.match(/DESCRIPTION:(.*)/);
        const dtstartMatch = event.match(/DTSTART[:;](.*)/);
        
        const summary = summaryMatch ? summaryMatch[1].trim() : 'Unnamed Event';
        const description = descriptionMatch ? descriptionMatch[1].trim() : '';
        const dateStr = dtstartMatch ? dtstartMatch[1].trim() : '';
        
        await createItem('task', { 
          title: summary, 
          description,
          dueDate: dateStr,
          status: 'todo'
        }, ['imported-ics'], 'medium');
        count++;
      }
    } else if (format === 'csv') {
      const rows = content.split('\n').filter(r => r.trim().length > 0);
      if (rows.length < 2) throw new Error('CSV must have a header and at least one data row');
      const headers = rows[0].split(',').map(h => h.trim().toLowerCase());
      for (let i = 1; i < rows.length; i++) {
        // Simple CSV splitter that handles basic commas (no quoted commas yet for simplicity)
        const values = rows[i].split(',').map(v => v.trim());
        const rowData: any = {};
        headers.forEach((h, idx) => {
          if (values[idx]) rowData[h] = values[idx];
        });
        
        const type = (rowData.type || 'note') as 'note' | 'task' | 'habit' | 'expense';
        const priority = (rowData.priority || 'medium') as any;
        const tags = rowData.tags ? rowData.tags.split(';') : ['imported-csv'];
        
        let payload: any = {};
        if (type === 'task') {
          payload = { 
            title: rowData.title || rowData.summary || 'Imported Task', 
            description: rowData.description || rowData.content || '', 
            dueDate: rowData.date || rowData.duedate || '',
            status: rowData.status || 'todo'
          };
        } else if (type === 'habit') {
          payload = { 
            title: rowData.title || 'Imported Habit', 
            frequency: rowData.frequency || 'daily', 
            streak: parseInt(rowData.streak || '0') 
          };
        } else if (type === 'expense') {
          payload = { 
            title: rowData.title || 'Expense', 
            amount: parseFloat(rowData.amount || '0'), 
            category: rowData.category || 'Uncategorized', 
            date: rowData.date || Date.now() 
          };
        } else {
          payload = { 
            title: rowData.title || 'Imported Note', 
            content: rowData.content || rowData.description || values.join(' ') 
          };
        }
        
        await createItem(type, payload, tags, priority);
        count++;
      }
    }
    
    await loadItems();
    return count;
  }, [activeVaultId, key, createItem, loadItems]);

  const exportEncryptedBackup = useCallback(async (backupPassword: string) => {
    const text = await createEncryptedBackup(items, backupPassword, {});
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `vault-backup-${new Date().toISOString().split('T')[0]}.vtbackup`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [items]);

  const restoreFromBackup = useCallback(async (fileText: string, backupPassword: string) => {
    const restored = await restoreEncryptedBackup(fileText, backupPassword);
    let count = 0;
    for (const item of restored) {
      await createItem(item.type || 'note', item.payload || item, item.tags || [], item.priority || 'medium');
      count++;
    }
    await loadItems();
    return count;
  }, [createItem, loadItems]);

  return {
    items,
    allTags,
    isLoading,
    loadItems,
    createItem,
    updateItem,
    deleteItem,
    exportData,
    importData,
    exportEncryptedBackup,
    restoreFromBackup,
  };
}

