// app.js
App({
  globalData: {
    openid: '',
    // 共享的数据库单例（onLaunch 内初始化）
    db: null,
    userProfile: null, // 轻量快照（钱包页会用到）
  },

  // —— 演示期总开关：true=全面禁用定位（推荐先这样），false=恢复定位 ——
  DEMO_DISABLE_LOC: true,

  // ====== 全局轻量缓存（内存 + 本地）======
  _memCache: new Map(),
  _CACHE_PREFIX: '__APP_CACHE__',
  _DEFAULT_TTL_MS: 15 * 1000, // 15s：页面切换/返回时命中，避免重复拉取

  cacheSet(key, data, ttlMs = this._DEFAULT_TTL_MS) {
    const expireAt = Date.now() + Math.max(1000, ttlMs);
    this._memCache.set(key, { data, expireAt });
    try {
      wx.setStorageSync(this._CACHE_PREFIX + key, { data, expireAt });
    } catch {}
  },
  cacheGet(key) {
    const hit = this._memCache.get(key);
    if (hit && hit.expireAt > Date.now()) return hit.data;
    try {
      const raw = wx.getStorageSync(this._CACHE_PREFIX + key);
      if (raw && raw.expireAt > Date.now()) {
        this._memCache.set(key, raw);
        return raw.data;
      }
    } catch {}
    return undefined;
  },
  cacheDel(key) {
    this._memCache.delete(key);
    try { wx.removeStorageSync(this._CACHE_PREFIX + key); } catch {}
  },

  /** ====== 小工具：等待 app 就绪（拿到 db + openid） ====== */
  _readyResolvers: [],
  _isReady: false,
  ready() {
    if (this._isReady) return Promise.resolve(true);
    return new Promise((resolve) => this._readyResolvers.push(resolve));
  },
  _markReady() {
    if (this._isReady) return;
    this._isReady = true;
    const q = this._readyResolvers.splice(0);
    q.forEach(fn => { try { fn(true); } catch {} });
  },

  /** ====== 默认用户文档（与前端钱包字段严格对齐） ====== */
  _makeDefaultUser() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return {
      // ⚠️ 注意：这里不再写 _openid，由系统自动生成
      avatarUrl: '',
      nickName: '微信用户',
      credit: 100,
      exp: 0,
      joinDate: `${y}-${m}-${d}`,
      level: 1,
      levelName: '新手',
      levelUpExp: 100,
      score: 5,
      starNum: 1,
      account: {
        balance: 0,
        deposit: 0,
        frozen: 0,
        total: 0,
        lastChange: 0,
        monthIncome: 0,
        updatedAt: 0,
      },
      stats: {
        completed: 0,
        published: 0,
      },
    };
  },

  /** 若 users 中不存在当前 openid，则创建；若存在但缺字段，则只补齐缺失字段 */
  async _ensureUserDoc(openid) {
    const db = this.globalData.db;
    if (!db || !openid) return;

    const users = db.collection('users');
    const { data = [] } = await users.where({ _openid: openid })
      .field({
        _id: true,
        _openid: true,
        avatarUrl: true,
        nickName: true,
        credit: true,
        exp: true,
        joinDate: true,
        level: true,
        levelName: true,
        levelUpExp: true,
        score: true,
        starNum: true,
        account: true,
        stats: true,
      })
      .limit(1).get();

    if (!data.length) {
      // 新建：不能写 _openid
      const doc = this._makeDefaultUser();
      try {
        const addRes = await users.add({ data: doc });
        this.globalData.userProfile = { ...doc, _id: addRes._id || undefined };
      } catch (e) {
        console.warn('[app] create default user failed:', e);
      }
      return;
    }

    // 仅补齐缺失字段，避免覆盖已有值
    const row = data[0] || {};
    const patch = {};
    const def = this._makeDefaultUser();

    const ensure = (key, defVal) => {
      if (row[key] === undefined) patch[key] = defVal;
    };
    const ensurePath = (objKey, field, defVal) => {
      const obj = row[objKey] || {};
      if (!row[objKey]) patch[objKey] = { ...(patch[objKey] || {}) };
      if (obj[field] === undefined) {
        patch[objKey] = { ...(patch[objKey] || {}), [field]: defVal };
      }
    };

    // 顶层简单字段
    ensure('avatarUrl', def.avatarUrl);
    ensure('nickName', def.nickName);
    ensure('credit', def.credit);
    ensure('exp', def.exp);
    ensure('joinDate', def.joinDate);
    ensure('level', def.level);
    ensure('levelName', def.levelName);
    ensure('levelUpExp', def.levelUpExp);
    ensure('score', def.score);
    ensure('starNum', def.starNum);

    // account 子字段
    ['balance','deposit','frozen','total','lastChange','monthIncome','updatedAt']
      .forEach(k => ensurePath('account', k, def.account[k]));

    // stats 子字段
    ['completed','published']
      .forEach(k => ensurePath('stats', k, def.stats[k]));

    if (Object.keys(patch).length) {
      try {
        await users.doc(row._id).update({ data: patch });
      } catch (e) {
        console.warn('[app] patch user fields failed:', e);
      }
    }

    this.globalData.userProfile = { ...def, ...row, ...patch };
  },

  onLaunch() {
    // 云开发初始化（保留你的 env）
    if (!wx.cloud) {
      console.error('基础库过低，请升级到 2.2.3 及以上以使用云开发');
      return;
    }
    wx.cloud.init({
      env: 'task-env-7giwhiu528c3997e',
      traceUser: false,
    });

    // 关闭调试日志
    try { wx.setEnableDebug && wx.setEnableDebug({ enableDebug: false }); } catch {}

    // === 数据库单例：所有页面复用同一实例 ===
    try {
      const dbSingleton = wx.cloud.database();
      this.globalData.db = dbSingleton;

      const origFactory = wx.cloud.database;
      wx.cloud.database = (...args) => {
        if (args && args[0] && args[0].env && args[0].env !== 'task-env-7giwhiu528c3997e') {
          return origFactory.apply(wx.cloud, args);
        }
        return dbSingleton;
      };
    } catch (e) {
      console.warn('[app] db singleton install fail:', e);
    }

    // 静默登录
    wx.cloud.callFunction({ name: 'login' })
      .then(async ({ result }) => {
        const oid = result?.openid || result?.OPENID || '';
        this.globalData.openid = oid;
        try { wx.setStorageSync('__OPENID__', oid); } catch {}
        console.log('[app] login ok, openid =', oid);

        try { await this._ensureUserDoc(oid); } catch (e) { console.warn(e); }

        this._markReady();
      })
      .catch(err => {
        console.warn('[app] login fail', err);
        this._markReady();
      });

    // 隐私授权
    wx.onNeedPrivacyAuthorization?.((evt) => {
      wx.showModal({
        title: '隐私授权',
        content: '为向你推荐附近任务与显示距离，需要使用“模糊定位”。是否同意？',
        confirmText: '同意',
        cancelText: '拒绝',
        success: (res) => evt.resolve({ decision: !!res.confirm }),
        fail: () => evt.resolve({ decision: false }),
      });
    });

    if (this.DEMO_DISABLE_LOC) {
      this._patchLocationApis();
      console.warn('[demo] 已全局禁用定位接口');
    }

    this._warmUpSilently();
  },

  async requirePrivacy() {
    if (wx.requirePrivacyAuthorize) {
      await new Promise((resolve, reject) => {
        wx.requirePrivacyAuthorize({ success: resolve, fail: reject });
      });
    } else {
      try { await wx.getPrivacySetting?.(); } catch {}
    }
  },

  async getFuzzyLocationSafe(opts = {}) {
    if (this.DEMO_DISABLE_LOC) {
      const err = { errMsg: 'getFuzzyLocation: blocked by demo' };
      opts?.fail?.(err); opts?.complete?.(err);
      throw err;
    }

    await this.requirePrivacy();

    try {
      const st = await wx.getSetting();
      if (!st.authSetting['scope.userFuzzyLocation']) {
        await wx.authorize({ scope: 'scope.userFuzzyLocation' });
      }
    } catch (_) {}

    return await new Promise((resolve, reject) => {
      wx.getFuzzyLocation({
        type: 'wgs84',
        ...opts,
        success: resolve,
        fail: reject,
      });
    });
  },

  _patchLocationApis() {
    const patch = (name) => {
      if (typeof wx[name] !== 'function') return;
      const orig = wx[name];
      Object.defineProperty(wx, `__orig_${name}`, { value: orig, writable: false });
      wx[name] = function(options = {}) {
        const res = { errMsg: `${name}: blocked by demo` };
        try { options.fail?.(res); } catch {}
        try { options.complete?.(res); } catch {}
        return;
      };
    };
    patch('getFuzzyLocation');
    patch('getLocation');
  },

  async _warmUpSilently() {
    const db = this.globalData.db;
    if (!db) return;

    const doWarm = async () => {
      try {
        const p1 = db.collection('tasks')
          .where({ status: 'open', createdAt: db.command.exists(true) })
          .orderBy('createdAt', 'desc')
          .limit(5).get();

        const p2 = db.collection('missing_persons')
          .orderBy('createdAt', 'desc')
          .limit(3).get();

        const [tSnap, mSnap] = await Promise.allSettled([p1, p2]);

        if (tSnap.status === 'fulfilled') {
          this.cacheSet('hot_tasks_top5', tSnap.value?.data || [], 20 * 1000);
        }
        if (mSnap.status === 'fulfilled') {
          this.cacheSet('hot_missing_top3', mSnap.value?.data || [], 20 * 1000);
        }
      } catch {}
    };

    try { wx.nextTick?.(doWarm); } catch { setTimeout(doWarm, 0); }
  }
});
