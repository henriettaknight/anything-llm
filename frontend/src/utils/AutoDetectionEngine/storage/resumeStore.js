/**
 * Resume Store Service
 * 断点续检检查点存储（IndexedDB）。
 *
 * 设计要点：
 * - localStorage（sessionStorage.js）只存会话元数据与文件清单，不存缺陷明细，
 *   大量缺陷数据会撑爆 5MB 配额，故检查点（文件级/块级检测结果）落 IndexedDB。
 * - 检查点按会话隔离（sessionId 索引），会话完成/删除时清理对应数据。
 * - 所有操作失败均静默降级（返回空/false），检查点不可用绝不阻断检测主流程。
 *
 * 记录结构（objectStore 'units', keyPath 'key'）：
 * {
 *   key: `${sessionId}|${path}|file` 或 `${sessionId}|${path}|${scope}:${chunkId}`
 *   sessionId, kind: 'file'|'chunk', path,
 *   scope: 'plain'|'hdr'|'impl'（仅 chunk）,
 *   chunkId: 'L12-250'（仅 chunk）,
 *   fingerprint: `${content.length}:${lineCount}`（内容指纹，文件变更后检查点失效）,
 *   defects: [], savedAt
 * }
 */

const DB_NAME = 'autodetection_resume';
const DB_VERSION = 1;
const STORE_NAME = 'units';

class ResumeStore {
  constructor() {
    this._db = null;
    this._opening = null;
  }

  /**
   * 打开（并缓存）IndexedDB 连接
   * @returns {Promise<IDBDatabase|null>} 失败返回 null（环境不支持/被禁用）
   */
  async _open() {
    if (this._db) return this._db;
    if (this._opening) return this._opening;

    this._opening = new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined' || !indexedDB?.open) {
          console.warn('[resumeStore] 当前环境不支持 IndexedDB，断点续检检查点不可用');
          return resolve(null);
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('by_session', 'sessionId', { unique: false });
          }
        };
        req.onsuccess = () => {
          this._db = req.result;
          // 连接意外关闭时允许下次重连
          this._db.onclose = () => { this._db = null; this._opening = null; };
          resolve(this._db);
        };
        req.onerror = () => {
          console.warn('[resumeStore] 打开 IndexedDB 失败，断点续检检查点不可用:', req.error);
          resolve(null);
        };
        req.onblocked = () => {
          console.warn('[resumeStore] IndexedDB 打开被阻塞（其他标签页持有旧版本连接）');
          resolve(null);
        };
      } catch (e) {
        console.warn('[resumeStore] 初始化异常:', e);
        resolve(null);
      }
    });
    return this._opening;
  }

  /**
   * 构造存储 key
   */
  _unitKey(sessionId, path, kind, scope, chunkId) {
    if (kind === 'file') return `${sessionId}|${path}|file`;
    return `${sessionId}|${path}|${scope || 'plain'}:${chunkId}`;
  }

  /**
   * 保存一个检查点单元（文件级或块级）
   * @param {Object} unit - { sessionId, kind, path, scope?, chunkId?, fingerprint?, defects, savedAt? }
   * @returns {Promise<boolean>}
   */
  async saveUnit(unit) {
    try {
      const db = await this._open();
      if (!db) return false;
      const { sessionId, kind, path } = unit;
      if (!sessionId || !kind || !path) {
        console.warn('[resumeStore] saveUnit 缺少必要字段，忽略:', { sessionId, kind, path });
        return false;
      }
      const record = {
        key: this._unitKey(sessionId, path, kind, unit.scope, unit.chunkId),
        sessionId,
        kind,
        path,
        scope: unit.scope || 'plain',
        chunkId: unit.chunkId || null,
        fingerprint: unit.fingerprint || null,
        defects: Array.isArray(unit.defects) ? unit.defects : [],
        savedAt: unit.savedAt || Date.now(),
      };
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => { console.warn('[resumeStore] 写入检查点失败:', tx.error); resolve(false); };
        tx.onabort = () => { console.warn('[resumeStore] 写入检查点事务中止:', tx.error); resolve(false); };
      });
    } catch (e) {
      console.warn('[resumeStore] saveUnit 异常:', e);
      return false;
    }
  }

  /**
   * 读取一个会话的全部检查点
   * @param {string} sessionId
   * @returns {Promise<Array>} 失败/无数据返回 []
   */
  async getSessionUnits(sessionId) {
    try {
      if (!sessionId) return [];
      const db = await this._open();
      if (!db) return [];
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const idx = tx.objectStore(STORE_NAME).index('by_session');
        const req = idx.getAll(sessionId);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => { console.warn('[resumeStore] 读取检查点失败:', req.error); resolve([]); };
      });
    } catch (e) {
      console.warn('[resumeStore] getSessionUnits 异常:', e);
      return [];
    }
  }

  /**
   * 删除某会话下指定路径的全部检查点（文件完成后清理其块级检查点用）
   * @returns {Promise<boolean>}
   */
  async deletePathUnits(sessionId, path) {
    try {
      if (!sessionId || !path) return false;
      const db = await this._open();
      if (!db) return false;
      const units = await this.getSessionUnits(sessionId);
      const keys = units.filter(u => u.path === path).map(u => u.key);
      if (keys.length === 0) return true;
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const key of keys) store.delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      console.warn('[resumeStore] deletePathUnits 异常:', e);
      return false;
    }
  }

  /**
   * 删除某会话的全部检查点（会话完成/删除时调用）
   * @returns {Promise<boolean>}
   */
  async deleteSessionUnits(sessionId) {
    try {
      if (!sessionId) return false;
      const db = await this._open();
      if (!db) return false;
      return await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const idx = tx.objectStore(STORE_NAME).index('by_session');
        const req = idx.openCursor(sessionId);
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      console.warn('[resumeStore] deleteSessionUnits 异常:', e);
      return false;
    }
  }

  /**
   * 清理孤儿检查点：sessionId 不在有效会话索引里的检查点整体删除
   * （防止会话被 localStorage 侧淘汰后 IndexedDB 无限增长）
   * @param {string[]} validSessionIds - 仍然有效的会话 ID 列表
   * @returns {Promise<number>} 清理的会话数
   */
  async pruneOrphanSessions(validSessionIds) {
    try {
      const db = await this._open();
      if (!db) return 0;
      const valid = new Set(validSessionIds || []);
      const orphanIds = await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const idx = tx.objectStore(STORE_NAME).index('by_session');
        const req = idx.openCursor(null, 'nextunique');
        const ids = [];
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const sid = cursor.key;
            if (!valid.has(sid)) ids.push(sid);
            cursor.continue();
          } else {
            resolve(ids);
          }
        };
        req.onerror = () => resolve([]);
      });
      let cleaned = 0;
      for (const sid of orphanIds) {
        const ok = await this.deleteSessionUnits(sid);
        if (ok) cleaned++;
      }
      if (orphanIds.length > 0) {
        console.log(`[resumeStore] 已清理 ${cleaned}/${orphanIds.length} 个孤儿会话检查点`);
      }
      return cleaned;
    } catch (e) {
      console.warn('[resumeStore] pruneOrphanSessions 异常:', e);
      return 0;
    }
  }
}

// 导出单例
const resumeStore = new ResumeStore();
export default resumeStore;
