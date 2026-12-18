/**
 * MP3 Player Serverless API (GAS)
 * 用於處理 GitHub Pages 前端與 Google Drive 之間的資料同步與檔案儲存
 */

// ================= 安全與系統設定 =================
const SERVICE_VERSION = "2.0.0";
const ADMIN_EMAIL = "famidoctor@gmail.com";
const ROOT_FOLDER_NAME = "My_MP3_Player_System";
const DB_FILE_NAME = "db.json";
const MP3_FOLDER_NAME = "MP3_Files";

const MAX_POST_BYTES = 100000;
const MAX_LYRIC_LENGTH = 30000;
const MAX_VISITORS_PER_DAY = 500;
const ORDER_WINDOW_SECONDS = 600;
const ORDER_WINDOW_LIMIT = 8;
const ORDER_HOURLY_LIMIT = 15;
const MAIL_MIN_REMAINING_QUOTA = 20;

function _constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || b.length === 0) return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function _cleanText(str, maxLen, allowNewline) {
  let cleaned = String(str || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (allowNewline) {
    cleaned = cleaned.replace(/\r\n?/g, "\n");
  } else {
    cleaned = cleaned.replace(/[\r\n]+/g, " ");
  }
  return cleaned.trim().slice(0, maxLen);
}

/**
 * 從 ScriptProperties 讀取並驗證管理員帳密（Fail-closed）
 * ADMIN_USERS_JSON 格式範例：{"管理員A":"強密碼A","管理員B":"強密碼B"}
 */
function _verifyAdminCredentials(userName, adminPwd) {
  const rawJson = String(
    PropertiesService.getScriptProperties().getProperty("ADMIN_USERS_JSON") || ""
  ).trim();

  if (!rawJson) {
    return {
      ok: false,
      code: 503,
      error: "伺服器尚未設定管理員憑證（ADMIN_USERS_JSON），請至 Apps Script「專案設定 → 指令碼屬性」新增 ADMIN_USERS_JSON"
    };
  }

  let adminMap;
  try {
    adminMap = JSON.parse(rawJson);
  } catch (e) {
    return {
      ok: false,
      code: 503,
      error: "伺服器管理員憑證格式異常（ADMIN_USERS_JSON 解析失敗）"
    };
  }

  if (!adminMap || typeof adminMap !== "object" || Array.isArray(adminMap) || Object.keys(adminMap).length === 0) {
    return {
      ok: false,
      code: 503,
      error: "伺服器尚未設定有效管理員憑證（ADMIN_USERS_JSON）"
    };
  }

  const expectedPwd = Object.prototype.hasOwnProperty.call(adminMap, userName)
    ? String(adminMap[userName] || "").trim()
    : "";

  if (!expectedPwd || !_constantTimeEqual(String(adminPwd || "").trim(), expectedPwd)) {
    return {
      ok: false,
      code: 403,
      error: "密碼錯誤或無管理權限，操作被拒絕！"
    };
  }

  return { ok: true };
}

function _getAllowedAudioFileIds(db) {
  const allowed = new Set();
  const songs = (db && Array.isArray(db.songs)) ? db.songs : [];
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    if (!s || typeof s !== "object") continue;
    const vocalId = String(s.vocalDriveId || "").trim();
    const instId = String(s.instDriveId || "").trim();
    if (vocalId) allowed.add(vocalId);
    if (instId) allowed.add(instId);
  }
  return allowed;
}

function _consumeRateLimit(key, limit, ttlSeconds) {
  try {
    const cache = CacheService.getScriptCache();
    const raw = cache.get(key);
    const count = raw ? parseInt(raw, 10) : 0;
    if (!isNaN(count) && count >= limit) {
      return false;
    }
    const next = (isNaN(count) ? 0 : count) + 1;
    cache.put(key, String(next), ttlSeconds);
    return true;
  } catch (e) {
    console.warn("RateLimit CacheService 例外，暫時放行:", e);
    return true;
  }
}

function _isDuplicate(key, ttlSeconds) {
  try {
    const cache = CacheService.getScriptCache();
    if (cache.get(key)) return true;
    cache.put(key, "1", ttlSeconds);
    return false;
  } catch (e) {
    return false;
  }
}

function _canSendOrderMail() {
  try {
    const remaining = MailApp.getRemainingDailyQuota();
    if (remaining <= MAIL_MIN_REMAINING_QUOTA) {
      console.warn("剩餘每日寄信配額偏低 (" + remaining + ")，略過點歌通知信。");
      return false;
    }
    const windowBucket = Math.floor(Date.now() / (ORDER_WINDOW_SECONDS * 1000));
    if (!_consumeRateLimit("mp3_order_rl_" + windowBucket, ORDER_WINDOW_LIMIT, ORDER_WINDOW_SECONDS)) {
      console.warn("已達 10 分鐘點歌通知上限。");
      return false;
    }
    const hourKey = Utilities.formatDate(new Date(), "Asia/Taipei", "yyyyMMddHH");
    if (!_consumeRateLimit("mp3_order_hr_" + hourKey, ORDER_HOURLY_LIMIT, 3600)) {
      console.warn("已達每小時點歌通知上限。");
      return false;
    }
    return true;
  } catch (e) {
    console.warn("檢查寄信配額失敗:", e);
    return false;
  }
}

/**
 * 處理 GET 請求 (前端讀取歌單與串流歌單內音檔)
 */
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action).trim() : "";
    const db = getOrCreateDatabase();

    if (action === "stream") {
      const fileId = (e && e.parameter && e.parameter.id) ? String(e.parameter.id).trim() : "";
      const allowedIds = _getAllowedAudioFileIds(db);
      if (!fileId || !allowedIds.has(fileId)) {
        return jsonResponse({ success: false, code: 403, error: "拒絕存取：僅允許串流歌單內的音訊檔案" });
      }
      try {
        const file = DriveApp.getFileById(fileId);
        const blob = file.getBlob();
        const output = ContentService.createTextOutput(
          Utilities.base64Encode(blob.getBytes())
        ).setMimeType(ContentService.MimeType.TEXT);
        return output;
      } catch (err) {
        return jsonResponse({ success: false, code: 500, error: "音檔讀取失敗" });
      }
    }

    if (action === "getDb") {
      return jsonResponse({
        success: true,
        version: SERVICE_VERSION,
        data: {
          songs: Array.isArray(db.songs) ? db.songs : [],
          visitors: (db.visitors && typeof db.visitors === "object") ? db.visitors : {}
        }
      });
    }

    return jsonResponse({ success: false, code: 400, error: "未知的 action 動作" });
  } catch (err) {
    return jsonResponse({ success: false, code: 500, error: "系統處理發生錯誤" });
  }
}

/**
 * 處理 POST 請求 (前端寫入、點歌、上傳、修改個人歌單)
 */
function doPost(e) {
  try {
    const raw = (e && e.postData && typeof e.postData.contents === "string") ? e.postData.contents : "";
    if (!raw) {
      return jsonResponse({ success: false, code: 400, error: "沒有收到任何請求內容" });
    }
    if (raw.length > MAX_POST_BYTES) {
      return jsonResponse({ success: false, code: 413, error: "請求內容過大" });
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (parseErr) {
      return jsonResponse({ success: false, code: 400, error: "無效的 JSON 格式" });
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse({ success: false, code: 400, error: "無效的請求格式" });
    }

    const action = String(payload.action || "").trim();
    const userName = _cleanText(payload.userName, 30, false);
    const adminPwd = String(payload.adminPwd || "");

    // ================= 後端核心防護：攔截敏感操作 (Fail-closed 密碼驗證) =================
    if (["uploadSongFromUrl", "updateSongInfo", "deleteSong"].indexOf(action) !== -1) {
      const auth = _verifyAdminCredentials(userName, adminPwd);
      if (!auth.ok) {
        return jsonResponse({ success: false, code: auth.code, error: auth.error });
      }
    }

    // orderSong 不寫入資料庫，無需取得寫入鎖
    if (action === "orderSong") {
      const db = getOrCreateDatabase();
      return orderSongHandler(db, payload);
    }

    const dbMutatingActions = [
      "addVisitor",
      "toggleOwner",
      "uploadSongFromUrl",
      "updateLyric",
      "updateSongInfo",
      "deleteSong",
      "updateOffset",
      "updateOwners"
    ];

    if (dbMutatingActions.indexOf(action) === -1) {
      return jsonResponse({ success: false, code: 400, error: "未知的 POST action" });
    }

    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(10000);
      const db = getOrCreateDatabase();
      switch (action) {
        case "addVisitor": return addVisitorHandler(db, payload);
        case "toggleOwner": return toggleOwnerHandler(db, payload);
        case "uploadSongFromUrl": return uploadSongFromUrlHandler(db, payload);
        case "updateLyric": return updateLyricHandler(db, payload);
        case "updateSongInfo": return updateSongInfoHandler(db, payload);
        case "deleteSong": return deleteSongHandler(db, payload);
        case "updateOffset": return updateOffsetHandler(db, payload);
        case "updateOwners": return updateOwnersHandler(db, payload);
        default: return jsonResponse({ success: false, code: 400, error: "未知的 POST action" });
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonResponse({ success: false, code: 500, error: err.toString() });
  }
}

/* ==========================================================================
   功能處理模組 (Handlers)
   ========================================================================== */

function addVisitorHandler(db, payload) {
  const userName = _cleanText(payload.userName, 30, false);
  const today = String(payload.today || "").trim();
  if (!userName || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    return jsonResponse({ success: false, error: "缺少或無效的訪客參數" });
  }
  if (!db.visitors || typeof db.visitors !== "object") db.visitors = {};
  if (!Array.isArray(db.visitors[today])) db.visitors[today] = [];
  if (db.visitors[today].indexOf(userName) === -1) {
    if (db.visitors[today].length >= MAX_VISITORS_PER_DAY) {
      return jsonResponse({ success: false, error: "今日訪客紀錄已達上限" });
    }
    db.visitors[today].push(userName);
    saveDatabase(db);
  }
  return jsonResponse({ success: true, visitors: db.visitors[today] });
}

function toggleOwnerHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  const userName = _cleanText(payload.userName, 30, false);
  const type = String(payload.type || "").trim();
  if (!songId || !userName || (type !== "add" && type !== "remove")) {
    return jsonResponse({ success: false, error: "缺少或無效的參數" });
  }

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該首歌曲" });

  let owners = Array.isArray(db.songs[songIndex].owners) ? db.songs[songIndex].owners : [];
  const ownerIndex = owners.indexOf(userName);

  if (type === "add" && ownerIndex === -1) owners.push(userName);
  else if (type === "remove" && ownerIndex !== -1) owners.splice(ownerIndex, 1);

  db.songs[songIndex].owners = owners;
  saveDatabase(db);
  return jsonResponse({ success: true, song: db.songs[songIndex] });
}

function orderSongHandler(db, payload) {
  const songName = _cleanText(payload.songName, 80, false);
  const singerName = _cleanText(payload.singerName, 60, false);
  const userName = _cleanText(payload.userName, 30, false);
  if (!songName || !singerName || !userName) {
    return jsonResponse({ success: false, error: "點歌資訊不完整" });
  }

  const exists = (db.songs || []).some(s => String(s.title || "").toLowerCase().trim() === songName.toLowerCase());
  if (exists) return jsonResponse({ success: false, error: "此歌曲已在總歌單中，可直接點播！" });

  const dupDigest = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, songName.toLowerCase() + "::" + singerName.toLowerCase() + "::" + userName)
  ).slice(0, 24);
  if (_isDuplicate("mp3_order_dup_" + dupDigest, 60)) {
    return jsonResponse({ success: false, error: "請勿短時間內重複送出相同點歌請求。" });
  }

  if (!_canSendOrderMail()) {
    return jsonResponse({ success: false, error: "目前點歌通知人數較多或今日信件額度達上限，請稍後再試。" });
  }

  const subject = `【MP3 Player 點歌通知】來自 ${userName} 的新願望`;
  const body = `您好，親愛的管理員：\n\n使用者「${userName}」在 MP3 Player 提出新的點歌願望！\n\n` +
               `🎵 歌名：${songName}\n🎤 歌手：${singerName}\n\n` +
               `請有空時在本地端預處理歌詞 (LRC) 與 AI 去人聲 (UVR)，並將歌曲上傳至系統。謝謝！`;
  MailApp.sendEmail(ADMIN_EMAIL, subject, body);
  return jsonResponse({ success: true, message: "點歌郵件已順利發送！" });
}

function uploadSongFromUrlHandler(db, payload) {
  const title = _cleanText(payload.title, 120, false);
  const singer = _cleanText(payload.singer, 80, false);
  const owners = _cleanText(payload.owners, 500, false);
  const fileName = _cleanText(payload.fileName, 200, false);
  const lyricRaw = payload.lyric === undefined || payload.lyric === null ? "" : String(payload.lyric);
  if (lyricRaw.length > MAX_LYRIC_LENGTH) {
    return jsonResponse({ success: false, error: `歌詞長度不可超過 ${MAX_LYRIC_LENGTH} 字元` });
  }
  const lyric = lyricRaw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");

  if (!title || !singer || !fileName || !owners) {
    return jsonResponse({ success: false, error: "欄位不完整" });
  }

  const isDuplicate = db.songs.find(s => s.title.trim() === title && s.singer.trim() === singer);
  if (isDuplicate) {
    const existOwners = (isDuplicate.owners || []).join("、");
    return jsonResponse({ success: false, error: `歌曲已存在！「${existOwners}」先前已點過此歌。` });
  }

  try {
    const folders = DriveApp.getFoldersByName(MP3_FOLDER_NAME);
    if (!folders.hasNext()) return jsonResponse({ success: false, error: `找不到資料夾 ${MP3_FOLDER_NAME}` });
    const folder = folders.next();

    const files = folder.getFilesByName(fileName);
    if (!files.hasNext()) return jsonResponse({ success: false, error: `找不到檔案「${fileName}」` });

    const file = files.next();
    const driveId = file.getId();

    const isIdDuplicate = db.songs.find(s => s.vocalDriveId === driveId);
    if (isIdDuplicate) return jsonResponse({ success: false, error: `此音檔已建檔過 (歌名: ${isIdDuplicate.title})` });

    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    const ownersArray = owners.split(/[,，、]/).map(s => _cleanText(s, 30, false)).filter(Boolean).slice(0, 50);

    const newSong = {
      id: "song_" + new Date().getTime(),
      title: title,
      singer: singer,
      vocalDriveId: driveId,
      instDriveId: "",
      owners: ownersArray,
      lyric: lyric,
      offset: 0
    };

    db.songs.push(newSong);
    saveDatabase(db);
    return jsonResponse({ success: true, song: newSong });
  } catch (err) {
    return jsonResponse({ success: false, error: "建檔錯誤: " + err.toString() });
  }
}

function updateLyricHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  const lyric = payload.lyric;
  if (!songId || typeof lyric !== "string") {
    return jsonResponse({ success: false, error: "缺少或無效的歌詞參數" });
  }
  if (lyric.length > MAX_LYRIC_LENGTH) {
    return jsonResponse({ success: false, error: `歌詞長度不可超過 ${MAX_LYRIC_LENGTH} 字元` });
  }

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該歌曲" });

  db.songs[songIndex].lyric = lyric.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  saveDatabase(db);
  return jsonResponse({ success: true, song: db.songs[songIndex] });
}

function updateSongInfoHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  const title = _cleanText(payload.title, 120, false);
  const singer = _cleanText(payload.singer, 80, false);
  if (!songId || !title || !singer) return jsonResponse({ success: false, error: "缺少或無效的參數" });

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該歌曲" });

  db.songs[songIndex].title = title;
  db.songs[songIndex].singer = singer;

  saveDatabase(db);
  return jsonResponse({ success: true, song: db.songs[songIndex] });
}

function deleteSongHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  if (!songId) return jsonResponse({ success: false, error: "缺少參數" });

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該歌曲" });

  const song = db.songs[songIndex];

  try {
    if (song.vocalDriveId) DriveApp.getFileById(song.vocalDriveId).setTrashed(true);
    if (song.instDriveId) DriveApp.getFileById(song.instDriveId).setTrashed(true);
  } catch (e) {}

  db.songs.splice(songIndex, 1);
  saveDatabase(db);
  return jsonResponse({ success: true });
}

function updateOffsetHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  const numOffset = Number(payload.offset);
  if (!songId || payload.offset === undefined || payload.offset === null || payload.offset === "" || !Number.isFinite(numOffset) || numOffset < -30 || numOffset > 30) {
    return jsonResponse({ success: false, error: "微調秒數無效（須介於 -30 與 30 之間）" });
  }

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該歌曲" });

  db.songs[songIndex].offset = numOffset;
  saveDatabase(db);
  return jsonResponse({ success: true, song: db.songs[songIndex] });
}

function updateOwnersHandler(db, payload) {
  const songId = String(payload.songId || "").trim();
  const ownersStr = payload.ownersStr;
  if (!songId || typeof ownersStr !== "string" || ownersStr.length > 500) {
    return jsonResponse({ success: false, error: "點歌者名單參數無效或過長" });
  }

  const songIndex = db.songs.findIndex(s => s.id === songId);
  if (songIndex === -1) return jsonResponse({ success: false, error: "找不到該歌曲" });

  const newOwnersArray = ownersStr
    .split(/[,，、]/)
    .map(s => _cleanText(s, 30, false))
    .filter(Boolean)
    .slice(0, 50);

  db.songs[songIndex].owners = newOwnersArray;
  saveDatabase(db);
  return jsonResponse({ success: true, song: db.songs[songIndex] });
}

/* ==========================================================================
   系統核心工具函數 (System Helpers)
   ========================================================================== */

function getOrCreateFolder(folderName) {
  const folders = DriveApp.getFoldersByName(folderName);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
}

function getOrCreateSubFolder(parentFolder, subFolderName) {
  const folders = parentFolder.getFoldersByName(subFolderName);
  return folders.hasNext() ? folders.next() : parentFolder.createFolder(subFolderName);
}

function getOrCreateDatabase() {
  const rootFolder = getOrCreateFolder(ROOT_FOLDER_NAME);
  const files = rootFolder.getFilesByName(DB_FILE_NAME);

  if (files.hasNext()) {
    const file = files.next();
    const content = file.getBlob().getDataAsString("UTF-8");
    return JSON.parse(content);
  } else {
    const initialDb = {
      songs: [], visitors: {},
      settings: {
        adminEmail: Session.getActiveUser().getEmail(),
        mp3FolderId: getOrCreateSubFolder(rootFolder, MP3_FOLDER_NAME).getId(),
        dbFileId: ""
      }
    };
    const file = rootFolder.createFile(DB_FILE_NAME, JSON.stringify(initialDb, null, 2), "application/json");
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    initialDb.settings.dbFileId = file.getId();
    file.setContent(JSON.stringify(initialDb, null, 2));
    return initialDb;
  }
}

function saveDatabase(dbData) {
  const rootFolder = getOrCreateFolder(ROOT_FOLDER_NAME);
  const files = rootFolder.getFilesByName(DB_FILE_NAME);
  if (files.hasNext()) {
    const file = files.next();
    file.setContent(JSON.stringify(dbData, null, 2));
  }
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
