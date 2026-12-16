(function () {
  // Der Loader fuehrt "return <diese Datei>" aus: Die Datei muss deshalb direkt
  // mit dem Ausdruck beginnen und darf nicht mit einem Semikolon enden.
  // Steht in der Diagnose, damit man sieht, ob ein Update angekommen ist.
  var VERSION = "4.0";
  var DEFAULT_ID = "1234";
  var metro = vendetta.metro;
  var patcher = vendetta.patcher;
  var React = metro.common.React;
  var RN = metro.common.ReactNative;
  // Der echte Speicher des Plugins.
  var root = vendetta.plugin.storage;
  // Einstellungen, die jeder Account fuer sich hat.
  var SLOT_KEYS = ["realId", "copyFrom", "fakeId", "fakeName", "fakeUsername", "fakeDate", "look", "colors",
    "banner", "connections", "badges", "extra", "hideReal", "copiedId", "wishId", "colorSource"];

  function slotKey(id, key) {
    return id && id !== "0" && SLOT_KEYS.indexOf(key) >= 0 ? "s" + id + "." + key : key;
  }

  /**
   * Sieht aus wie der Speicher, liest und schreibt die Account-Einstellungen aber im
   * Bereich eines Accounts. Ohne id immer der gerade offene Tab.
   */
  function slotView(id) {
    function name(key) { return slotKey(id || String(root.slot || "0"), key); }
    return new Proxy({}, {
      get: function (target, key) { return typeof key === "string" ? root[name(key)] : undefined; },
      set: function (target, key, value) { root[name(key)] = value; return true; },
      has: function (target, key) { return typeof key === "string" && name(key) in root; }
    });
  }

  var storage = slotView();

  var unpatches = [];
  var status = {};
  // Meine Accounts: echte ID -> Wunschname, Datum, Kopier-ID und Einstellungen.
  // Wird nicht erkannt, sondern in den Einstellungen eingetragen. Ohne Prototyp,
  // damit kein beliebiger Text wie "constructor" als Account gilt.
  var mine = Object.create(null);
  // Der Account, der gerade in den Einstellungen gewaehlt ist.
  var ownId = null;
  var records = [];
  var real = Object.create(null);

  var MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  var GERMAN = { "mär": 2, "mrz": 2, "mai": 4, "okt": 9, "dez": 11 };

  /** Versteht "Nov 1, 2008", "1. Nov. 2008", "1.11.2008" und "2008-11-01". */
  function parseDate(text) {
    var t = String(text || "").trim().toLowerCase();
    var day, month, year, m;
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) {
      year = +m[1]; month = m[2] - 1; day = +m[3];
    } else if ((m = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/.exec(t))) {
      day = +m[1]; month = m[2] - 1; year = +m[3];
    } else {
      var word = /[a-zäöü]{3,}/.exec(t);
      var numbers = /(\d{1,2})\D+(\d{4})$/.exec(t);
      if (!word || !numbers) return null;
      var key = word[0].slice(0, 3);
      month = key in GERMAN ? GERMAN[key] : MONTHS.indexOf(key);
      day = +numbers[1]; year = +numbers[2];
    }
    // Mittags, damit keine Zeitzone den Tag verschiebt.
    var date = new Date(year, month, day, 12);
    var valid = month >= 0 && date.getMonth() === month && date.getDate() === day;
    return valid ? date.getTime() : null;
  }

  function userStore() {
    return metro.findByStoreName("UserStore");
  }

  function remember(user, wish) {
    for (var i = 0; i < records.length; i++) if (records[i].user === user) return records[i];
    var known = real[user.id] || (real[user.id] = {});
    var entry = { user: user };
    ["globalName", "username"].forEach(function (key) {
      // Discord kopiert Nutzer manchmal samt schon geaendertem Namen.
      var copied = wish[key] && user[key] === wish[key] && key in known;
      entry[key] = copied ? known[key] : user[key];
      known[key] = entry[key];
    });
    records.push(entry);
    return entry;
  }

  function rename(user) {
    var wish = user && mine[user.id];
    if (!wish) return;
    var entry = remember(user, wish);
    var globalName = wish.globalName || entry.globalName;
    var username = wish.username || entry.username;
    if (user.globalName !== globalName) user.globalName = globalName;
    if (user.username !== username) user.username = username;
  }

  /** Echte Namen zurueck. Accounts in keep bleiben umbenannt. */
  function restore(keep) {
    records = records.filter(function (entry) {
      if (keep && keep[entry.user.id]) return true;
      entry.user.globalName = entry.globalName;
      entry.user.username = entry.username;
      return false;
    });
    Object.keys(real).forEach(function (id) { if (!keep || !keep[id]) delete real[id]; });
  }

  function validId(text) {
    var id = String(text || "").trim();
    return /^\d{17,20}$/.test(id) ? id : null;
  }

  function refresh() {
    var next = Object.create(null);
    var list = slots(), at = slotIndex(list.length);
    // Dieselbe echte ID in mehreren Tabs ist erlaubt: Es gilt der Tab, der gerade offen
    // ist. Er kommt deshalb zuerst, danach die anderen.
    [list[at]].concat(list.filter(function (config, index) { return index !== at; })).forEach(function (config) {
      var id = validId(config.realId);
      if (!id || next[id]) return;
      next[id] = {
        config: config,
        globalName: String(config.fakeName || "").trim(),
        username: String(config.fakeUsername || "").trim(),
        time: parseDate(config.fakeDate)
      };
    });
    restore(next);
    mine = next;
    ownId = validId(storage.realId);
    try {
      var store = userStore();
      Object.keys(mine).forEach(function (id) { rename(store.getUser(id)); });
      records.forEach(function (entry) { rename(entry.user); });
      store.emitChange();
    } catch (e) {}
    refreshLooks();
  }

  // ---- Mehrere Accounts ------------------------------------------------
  // Jeder Account hat seinen eigenen Bereich im Speicher: Account mit Nummer 0 die
  // alten Schluessel (realId, look ...), die anderen "s<Nummer>.realId" usw.
  // Wechseln merkt sich nur die Nummer, es wird nichts umkopiert. Am Handy speichert
  // jeder Schreibvorgang den ganzen Speicher, deshalb so wenige wie moeglich.

  /** Nummern aller Accounts in Reihenfolge, z. B. ["0", "2"]. */
  function slotIds() {
    var ids = String(root.slotIds || "0").split(",").filter(function (id) { return /^\d+$/.test(id); });
    return ids.length ? ids : ["0"];
  }

  function slotIndex() {
    var at = slotIds().indexOf(String(root.slot || "0"));
    return at < 0 ? 0 : at;
  }

  function selectedSlot() {
    return slotIds()[slotIndex()];
  }

  /** Alle Accounts als Ansicht auf ihren Bereich, in Reihenfolge. */
  function slots() {
    return slotIds().map(function (id) { return slotView(id); });
  }

  function selectSlot(index) {
    var id = slotIds()[index];
    if (!id || id === selectedSlot()) return;
    root.slot = id;
    refresh();
  }

  function clearSlot(id) {
    SLOT_KEYS.forEach(function (key) {
      var name = slotKey(id, key);
      if (root[name] === undefined || root[name] === "") return;
      if (id === "0") root[name] = "";
      else delete root[name];
    });
  }

  function addSlot() {
    var ids = slotIds();
    var id = String(Math.max.apply(null, ids.map(Number)) + 1);
    clearSlot(id);
    root.slotIds = ids.concat([id]).join(",");
    root.slot = id;
    refresh();
  }

  function removeSlot() {
    var ids = slotIds();
    if (ids.length < 2) return;
    var at = slotIndex(), gone = ids.splice(at, 1)[0];
    root.slotIds = ids.join(",");
    root.slot = ids[Math.max(0, at - 1)];
    clearSlot(gone);
    refresh();
  }

  function snapshot(config) {
    var copy = {};
    SLOT_KEYS.forEach(function (key) { copy[key] = typeof config[key] === "string" ? config[key] : ""; });
    return copy;
  }

  /** Version 3.7 bis 3.9 hat alle Accounts in storage.accounts umkopiert. Einmal umbauen. */
  function migrateSlots() {
    if (root.slotIds) return;
    var list = parse(root.accounts).list;
    if (Array.isArray(list) && list.length > 1) {
      var at = parseInt(root.slot, 10) || 0;
      if (at < 0 || at >= list.length) at = 0;
      // Der damals gewaehlte Account stand direkt im Speicher, seine Kopie in der Liste war alt.
      var data = list.map(function (saved, index) {
        return snapshot(index === at ? root : saved && typeof saved === "object" ? saved : {});
      });
      data.forEach(function (config, index) {
        if (!index) return;
        SLOT_KEYS.forEach(function (key) { if (config[key]) root[slotKey(String(index), key)] = config[key]; });
      });
      if (at) SLOT_KEYS.forEach(function (key) { root[key] = data[0][key]; });
      root.slotIds = data.map(function (config, index) { return index; }).join(",");
      root.slot = String(at);
    } else {
      root.slotIds = "0";
      root.slot = "0";
    }
    if (root.accounts) root.accounts = "";
  }

  // ---- Cosmetics -------------------------------------------------------
  // Aufbau eines Looks: deco, plate, effect (Objekte), colors [a, b], banner (URL).
  var CDN = "https://cdn.discordapp.com/";
  var looks = {};
  var changed = [];

  function parse(json) {
    try { return JSON.parse(json) || {}; } catch (e) { return {}; }
  }

  /** Ohne Angabe: der gewaehlte Account. */
  function ownLook(config) {
    return parse((config || storage).look);
  }

  /** Laesst nur bekannte Formen zu, damit kaputte Daten Discord nicht stoeren. */
  function cleanLook(raw) {
    var look = {};
    if (!raw || typeof raw !== "object") return look;
    function item(value) {
      return value && typeof value === "object" && /^\d{1,20}$/.test(String(value.skuId)) ? value : null;
    }
    var deco = item(raw.deco), plate = item(raw.plate), effect = item(raw.effect);
    if (deco && /^\w+$/.test(deco.asset)) look.deco = { asset: deco.asset, skuId: String(deco.skuId) };
    if (plate && /^[\w\/-]+$/.test(plate.asset)) {
      look.plate = {
        asset: plate.asset, skuId: String(plate.skuId),
        palette: String(plate.palette || "none"), label: String(plate.label || "")
      };
    }
    if (effect) {
      look.effect = Object.assign({}, effect);
      // Geliehene Effekte laufen bei der Person ab, die Kopie soll bleiben.
      delete look.effect.expiresAt;
      delete look.effect.expires_at;
    }
    if (item(raw.frame)) look.frame = { skuId: String(raw.frame.skuId), type: 3 };
    // Eine Farbe darf fehlen, die nimmt Discord dann aus dem Profilbild.
    if (Array.isArray(raw.colors) && raw.colors.length === 2 && raw.colors.every(function (c) {
      return c === null || (typeof c === "number" && c >= 0 && c <= 0xffffff);
    }) && raw.colors.some(function (c) { return c !== null; })) look.colors = raw.colors.slice();
    if (typeof raw.accent === "number" && raw.accent >= 0 && raw.accent <= 0xffffff) look.accent = raw.accent;
    if (typeof raw.premium === "number") look.premium = raw.premium;
    var tag = raw.tag;
    if (tag && typeof tag.tag === "string" && tag.tag && /^\d{1,20}$/.test(tag.identityGuildId)) {
      look.tag = {
        identityGuildId: tag.identityGuildId, identityEnabled: true, tag: tag.tag.slice(0, 16),
        badge: /^\w+$/.test(tag.badge || "") ? tag.badge : null
      };
    }
    ["banner", "avatar"].forEach(function (key) {
      if (/^https:\/\/\S+$/.test(raw[key] || "")) look[key] = raw[key];
    });
    ["bio", "pronouns"].forEach(function (key) {
      if (typeof raw[key] === "string" && raw[key].trim()) look[key] = raw[key];
    });
    return look;
  }

  function set(target, key, value) {
    if (target[key] === value) return;
    changed.push({ target: target, key: key, value: target[key] });
    target[key] = value;
  }

  /**
   * Bildkennung zu einem Link. Discord zeichnet Banner und Profilbild nur neu, wenn
   * sich diese Kennung aendert. Mit "a_" am Anfang gilt das Bild als animiert.
   */
  function imageHash(url) {
    var match = /\/(?:banners|avatars)\/\d+\/(\w+)/.exec(url);
    if (match) return match[1];
    var sum = 7;
    for (var i = 0; i < url.length; i++) sum = (sum * 31 + url.charCodeAt(i)) >>> 0;
    return (/\.gif(\?|$)/i.test(url) ? "a_" : "") + "c001" + sum.toString(16);
  }

  /** Macht aus Discords Angabe einen Server-Tag, oder null, wenn die Person keinen zeigt. */
  function readTag(user) {
    var raw = user.primaryGuild || user.primary_guild || user.clan;
    if (!raw || !raw.tag || !(raw.identityEnabled || raw.identity_enabled)) return null;
    return {
      identityGuildId: String(raw.identityGuildId || raw.identity_guild_id), tag: raw.tag, badge: raw.badge
    };
  }

  function tagBadge(tag) {
    return tag.badge ? CDN + "clan-badges/" + tag.identityGuildId + "/" + tag.badge + ".png?size=32" : null;
  }

  function dressUser(user) {
    var look = user && looks[user.id];
    if (!look) return;
    if (look.tag || look.hide) {
      // Aeltere Discord-Versionen nennen das Feld clan.
      var tagKey = user.primaryGuild === undefined && user.clan !== undefined ? "clan" : "primaryGuild";
      var oldTag = user[tagKey];
      if (oldTag && oldTag.tag && oldTag !== look.tag) look.oldTag = oldTag.tag;
      if (look.tag || oldTag) set(user, tagKey, look.tag || null);
    }
    if (look.avatar) set(user, "avatar", imageHash(look.avatar));
    if (look.banner) set(user, "banner", imageHash(look.banner));
    ["bio", "pronouns"].forEach(function (key) {
      // Nur der eigene Nutzer hat diese Felder zusaetzlich zum Profil.
      if (typeof user[key] === "string" && (look[key] || look.hide)) set(user, key, look[key] || "");
    });
    if (look.deco || look.hide) {
      var deco = look.deco || null;
      set(user, "avatarDecorationData", deco);
      if (Object.prototype.hasOwnProperty.call(user, "avatarDecoration")) set(user, "avatarDecoration", deco);
    }
    if (look.hide && !look.banner && user.banner) set(user, "banner", null);
    if ((look.plate || look.hide) && (!look.collectibles || user.collectibles !== look.collectibles)) {
      look.collectibles = Object.assign({}, user.collectibles, { nameplate: look.plate || null });
      set(user, "collectibles", look.collectibles);
    }
  }

  var TAG_PATH = /clan-badges\/\d+\/\w+/;
  var DECO_PATH = /avatar-decoration-presets\/[^.?\/]+/;
  // Feldnamen der Chat-Zeilen, nur zur Fehlersuche in den Einstellungen.
  var chatFields = "";

  function decoUrl(deco, old) {
    // Vorhandenen Link anpassen, damit Groesse und Animation wie bei Discord bleiben.
    if (typeof old === "string" && DECO_PATH.test(old)) {
      return old.replace(DECO_PATH, "avatar-decoration-presets/" + deco.asset);
    }
    try {
      var url = metro.findByProps("getAvatarDecorationURL")
        .getAvatarDecorationURL({ avatarDecoration: deco, canAnimate: true });
      if (typeof url === "string") return url;
    } catch (e) {}
    return CDN + "avatar-decoration-presets/" + deco.asset + ".png?size=96&passthrough=true";
  }

  /**
   * Chat-Zeilen enthalten fertige Links statt Nutzerdaten. Zitierte Nachrichten
   * stecken darin verschachtelt und haben ihren eigenen Absender.
   */
  function dressRow(message, author, depth) {
    if (!message || typeof message !== "object") return;
    depth = depth || 0;
    author = message.authorId || author;
    var look = looks[author];
    var direct = false;
    Object.keys(message).forEach(function (key) {
      var value = message[key];
      if (/decoration.*ur[il]$/i.test(key) && (value == null || typeof value === "string")) {
        direct = true;
        if (look && look.deco) message[key] = decoUrl(look.deco, value);
        else if (look && look.hide && value) message[key] = null;
      } else if (/^avatarur[il]$/i.test(key) && typeof value === "string" && look && look.avatar) {
        avatarHits.Chat++;
        message[key] = avatarFor(look, value);
      } else if (typeof value === "string" && look && look.tag && look.tag.badge && TAG_PATH.test(value) && value.length < 400) {
        message[key] = value.replace(TAG_PATH, "clan-badges/" + look.tag.identityGuildId + "/" + look.tag.badge);
      } else if (look && look.tag && look.oldTag && value === look.oldTag && /tag|clan/i.test(key)) {
        message[key] = look.tag.tag;
      } else if (typeof value === "string" && look && look.deco && value.length < 400 && DECO_PATH.test(value)) {
        direct = true;
        message[key] = decoUrl(look.deco, value);
      } else if (value && typeof value === "object" && depth < 3) {
        dressRow(value, author, depth + 1);
      }
    });
    if (depth) return;
    if (!chatFields) {
      chatFields = Object.keys(message).filter(function (key) {
        return /avatar|decoration|tag|clan|primaryguild|time|date/i.test(key);
      }).join(", ");
    }
    if (look && look.deco && !direct) message.avatarDecorationURL = decoUrl(look.deco);
  }

  // ---- Nachrichten-Datum -----------------------------------------------
  // Nur fuer die Anzeige: Waehrend Discord eine Chat-Zeile baut, steht in der Nachricht
  // ein frueheres Datum. Danach bekommt sie sofort ihr echtes zurueck.
  var DAY = 24 * 3600000;
  var timeHits = { Nachrichten: 0, Liste: 0 };
  // Was gerade geaendert ist, fuer jede Chat-Zeile ein Eintrag.
  var shifting = [];
  var shiftedId = null, shiftedBy = 0;

  /** "10" sind 10 Wochen, "3t" oder "3d" sind 3 Tage. Liefert Millisekunden. */
  function parseShift(text) {
    var match = /^(\d{1,4}(?:[.,]\d+)?)\s*([wtd]?)/i.exec(String(text || "").trim());
    if (!match) return 0;
    var amount = parseFloat(match[1].replace(",", "."));
    var ms = amount * DAY * (/[td]/i.test(match[2]) ? 1 : 7);
    return ms > 0 && ms <= 20 * 365 * DAY ? ms : 0;
  }

  function shiftLabel() {
    var text = String(storage.shiftWeeks || "").trim();
    if (!parseShift(text)) return "";
    var amount = /^[\d.,]+/.exec(text)[0];
    return amount + (/[td]/i.test(text) ? " Tage" : " Wochen") + " früher";
  }

  /** Gleiche Form wie vorher: Datum, moment-Objekt, Zahl oder Text. */
  function earlier(value, ms) {
    if (value == null) return value;
    if (value instanceof Date) return new Date(value.getTime() - ms);
    if (typeof value === "number") return value - ms;
    if (typeof value === "string") {
      var time = Date.parse(value);
      return isNaN(time) ? value : new Date(time - ms).toISOString();
    }
    if (typeof value.clone === "function" && typeof value.subtract === "function") {
      return value.clone().subtract(ms, "milliseconds");
    }
    return value;
  }

  function shiftsMessage(message) {
    if (!message || typeof message !== "object") return false;
    if (shiftsOthers()) return true;
    var author = (message.author && message.author.id) || message.authorId;
    return !!(author && mine[author]);
  }

  function unshift(entry) {
    if (!entry) return;
    if (entry.holder) entry.holder.message = entry.message;
    else Object.keys(entry.saved).forEach(function (key) { entry.message[key] = entry.saved[key]; });
    if (shiftedId === entry.message.id) shiftedId = null;
  }

  function shiftRowBefore(args) {
    // Falls eine Zeile mittendrin abgebrochen ist, nichts verschoben lassen.
    if (shifting.length > 20) shifting.splice(0).forEach(unshift);
    var holder = args[0], message = holder && holder.message, ms = parseShift(storage.shiftWeeks);
    if (!ms || !shiftsMessage(message)) return void shifting.push(null);
    var saved = {};
    ["timestamp", "editedTimestamp"].forEach(function (key) {
      if (message[key] != null) saved[key] = message[key];
    });
    var entry = { message: message, saved: saved };
    try {
      Object.keys(saved).forEach(function (key) { message[key] = earlier(saved[key], ms); });
      if (saved.timestamp !== undefined && message.timestamp === saved.timestamp) throw new Error("fest");
    } catch (e) {
      // Geschuetzte Nachricht: echte zuruecksetzen und eine Kopie unterschieben.
      Object.keys(saved).forEach(function (key) { try { message[key] = saved[key]; } catch (x) {} });
      var fields = Object.getOwnPropertyDescriptors(message);
      Object.keys(saved).forEach(function (key) {
        fields[key] = { value: earlier(saved[key], ms), writable: true, configurable: true, enumerable: true };
      });
      var copy = Object.create(Object.getPrototypeOf(message), fields);
      try { holder.message = copy; } catch (x) {}
      if (holder.message !== copy) return void shifting.push(null);
      entry = { message: message, holder: holder };
    }
    timeHits.Nachrichten++;
    if (!shiftsOthers()) ownMessages[message.id] = true;
    shiftedId = message.id;
    shiftedBy = ms;
    shifting.push(entry);
  }

  function shiftRowAfter() {
    unshift(shifting.pop());
  }

  function shiftsOthers() {
    return storage.shiftAll === "1";
  }

  // ---- Zeit in der Chat-Liste ----
  // Neben jedem Chat steht, wie lange die letzte Nachricht her ist. Discord liest das
  // aus der ID dieser Nachricht, deshalb wird hier fuer genau diese IDs verschoben.
  var ownMessages = {};
  var lastIds = null, lastIdsAt = 0;

  /** Letzte Nachricht jedes Chats: Nachrichten-ID -> Chat-ID. Nur alle 2 Sekunden neu. */
  function lastMessages() {
    if (lastIds && Date.now() - lastIdsAt < 2000) return lastIds;
    lastIds = {};
    lastIdsAt = Date.now();
    try {
      var store = metro.findByStoreName("ChannelStore");
      var channels = (store.getMutablePrivateChannels && store.getMutablePrivateChannels()) || {};
      Object.keys(channels).forEach(function (key) {
        var channel = channels[key];
        if (channel && channel.lastMessageId) lastIds[channel.lastMessageId] = channel.id;
      });
    } catch (e) {}
    return lastIds;
  }

  function writtenByMe(channelId, messageId) {
    if (ownMessages[messageId]) return true;
    var message = null;
    try { message = metro.findByStoreName("MessageStore").getMessage(channelId, messageId); } catch (e) {}
    var author = message && ((message.author && message.author.id) || message.authorId);
    return !!(author && mine[author]);
  }

  /** Um wie viel die Zeit zu dieser ID frueher sein soll, sonst 0. */
  function listShift(id) {
    var ms = parseShift(storage.shiftWeeks);
    if (!ms || typeof id !== "string" || mine[id]) return 0;
    var channel = lastMessages()[id];
    if (!channel || !(shiftsOthers() || writtenByMe(channel, id))) return 0;
    timeHits.Liste++;
    return ms;
  }

  /** Damit offene Chats sofort neu zeichnen. */
  function redrawMessages() {
    lastIds = null;
    ["MessageStore", "ChannelStore"].forEach(function (name) {
      try { metro.findByStoreName(name).emitChange(); } catch (e) {}
    });
  }

  /** Letzte Station vor Androids eigener Chat-Ansicht. */
  function dressNativeRows(args) {
    for (var i = 0; i < args.length; i++) {
      var json = args[i];
      if (typeof json !== "string" || json.charAt(0) !== "[") continue;
      var relevant = Object.keys(looks).some(function (id) { return json.indexOf(id) >= 0; });
      if (!relevant) continue;
      try {
        var rows = JSON.parse(json);
        rows.forEach(function (row) { dressRow(row && row.message); });
        args[i] = JSON.stringify(rows);
      } catch (e) {}
    }
  }

  /**
   * Listen merken sich den Nutzer und zeichnen nur neu, wenn sie ein anderes Objekt
   * bekommen. Deshalb gibt es nach jeder Aenderung genau eine frische Kopie.
   */
  var copies = new WeakMap();

  function present(user) {
    if (!user) return user;
    rename(user);
    dressUser(user);
    if (!looks[user.id]) return user;
    var copy = copies.get(user);
    if (!copy) {
      copy = Object.create(Object.getPrototypeOf(user), Object.getOwnPropertyDescriptors(user));
      copies.set(user, copy);
      copies.set(copy, copy);
    }
    return copy;
  }

  /** Gilt fuer alle Nutzerobjekte, auch fuer die Kopien in Nachrichten und Listen. */
  function patchGetter(key, pick) {
    var proto = Object.getPrototypeOf(userStore().getCurrentUser());
    var old = Object.getOwnPropertyDescriptor(proto, key);
    if (!old || !old.get || !old.configurable) throw new Error(key);
    Object.defineProperty(proto, key, {
      configurable: true,
      enumerable: old.enumerable,
      set: old.set,
      get: function () {
        var look = looks[this.id];
        return (look && pick(look)) || (look && look.hide ? null : old.get.call(this));
      }
    });
    return function () { Object.defineProperty(proto, key, old); };
  }
  function dressProfile(userId, profile) {
    var look = profile && looks[userId];
    if (!look) return;
    if (look.colors) {
      set(profile, "themeColors", look.colors);
      set(profile, "accentColor", look.accent === undefined ? look.colors[0] : look.accent);
      // Nur im Profil: Ohne diesen Wert zeichnet Discord keine Profilfarben.
      set(profile, "premiumType", 2);
    } else if (look.hide || look.accent !== undefined) {
      // Ohne Nitro gibt es keinen Farbverlauf, nur die einfache Profilfarbe.
      set(profile, "themeColors", undefined);
      set(profile, "accentColor", look.accent === undefined ? null : look.accent);
      // Mit dem eigenen Nitro wuerde Discord aus der Profilfarbe selbst einen Verlauf machen.
      if (look.hide) set(profile, "premiumType", look.premium || 0);
    }
    if (look.banner) {
      // Server-Profile leer lassen, dann nimmt Discord den Banner aus dem Hauptprofil.
      set(profile, "banner", profile.guildId ? null : imageHash(look.banner));
      set(profile, "premiumType", 2);
    }
    else if (look.hide) set(profile, "banner", null);
    ["bio", "pronouns"].forEach(function (key) {
      if (look[key] || look.hide) set(profile, key, look[key] || "");
    });
    if (look.connections) dressList(profile, "connectedAccounts", look.connections, look.hide);
    if (look.badges) dressList(profile, "badges", look.badges, look.hide);
    if (look.effect) {
      set(profile, "profileEffect", look.effect);
      set(profile, "profileEffectId", look.effect.id || look.effect.skuId);
    } else if (look.hide) {
      set(profile, "profileEffect", null);
      set(profile, "profileEffectId", undefined);
    }
    if (look.frame) set(profile, "profileFrame", look.frame);
    else if (look.hide) set(profile, "profileFrame", undefined);
  }

  function presentProfile(userId, profile) {
    dressProfile(userId, profile);
    if (!profile || !looks[userId]) return profile;
    var copy = copies.get(profile);
    // Discord kann Profile auch direkt aendern, dann ist die Kopie veraltet.
    var stale = copy && Object.keys(profile).some(function (key) { return copy[key] !== profile[key]; });
    if (!copy || stale) {
      copy = Object.create(Object.getPrototypeOf(profile), Object.getOwnPropertyDescriptors(profile));
      copies.set(profile, copy);
      copies.set(copy, copy);
    }
    return copy;
  }

  // Zaehlt, ueber welchen Weg Bilder ersetzt wurden. Nur zur Fehlersuche.
  var bannerHits = { Link: 0, Bild: 0, Profil: 0 };
  var avatarHits = { Link: 0, Bild: 0, Chat: 0 };
  // Auch Server-Banner und Server-Profilbilder: /guilds/1/users/2/avatars/...
  var IMAGE_PATH = /\/(?:(banners|avatars)\/(\d+)|users\/(\d+)\/(banners|avatars))\//;

  /** Behaelt die Form bei: Discord erwartet mal einen Link, mal { uri: Link }. */
  function likeOld(old, url) {
    if (Array.isArray(old)) return old.length ? [likeOld(old[0], url)] : url;
    return old && typeof old === "object" ? Object.assign({}, old, { uri: url }) : url;
  }

  /**
   * Ohne eigene Farben berechnet Discord den Profil-Hintergrund aus dem Profilbild
   * und fragt dafuer ein Standbild an. Mit einem GIF bleibt der Hintergrund grau.
   */
  function avatarFor(look, old) {
    var uri = String((old && old.uri) || old || "");
    if (/\.gif(\?|$)|animated=true/.test(uri)) return look.avatar;
    return look.avatar.replace(/(\/avatars\/\d+\/a_\w+)\.gif/, "$1.png");
  }

  function lookOf(args) {
    var user = args[0];
    return user && typeof user === "object" ? looks[user.id || user.userId] : looks[user];
  }

  function swapBannerUrl(args, url) {
    var look = lookOf(args);
    if (!look || (!look.banner && !look.hide)) return url;
    // Nicht undefined, sonst behaelt der Patcher den echten Link.
    if (!look.banner) return null;
    bannerHits.Link++;
    return likeOld(url, look.banner);
  }

  function swapAvatarUrl(args, url) {
    var look = lookOf(args);
    if (!look || !look.avatar) return url;
    avatarHits.Link++;
    return likeOld(url, avatarFor(look, url));
  }

  function swapAvatarSource(args, source) {
    var look = lookOf(args);
    if (!look || !look.avatar) return source;
    avatarHits.Link++;
    return { uri: avatarFor(look, source) };
  }

  /** Discord hat dieselben Funktionen in mehreren Modulen, gepatcht werden alle. */
  function patchImageHelper(method, callback) {
    var modules = [];
    [[method], [method, "default"], ["getUserAvatarURL", "getDefaultAvatarURL"],
      ["getUserAvatarURL", "getUserAvatarSource"]].forEach(function (names) {
      var found = null;
      try { found = metro.findByProps.apply(metro, names); } catch (e) {}
      [found, found && found.default].forEach(function (module) {
        if (module && typeof module[method] === "function" && modules.indexOf(module) < 0) modules.push(module);
      });
    });
    if (!modules.length) throw new Error(method);
    var undo = modules.map(function (module) { return patcher.after(method, module, callback); });
    return function () { undo.forEach(function (unpatch) { unpatch(); }); };
  }

  /** Das eigene Bild zu einem Discord-Link, oder null, wenn er nicht gemeint ist. */
  function swapLink(url) {
    if (typeof url !== "string" || url.length > 600) return null;
    var match = IMAGE_PATH.exec(url);
    var look = match && looks[match[2] || match[3]];
    if (!look) return null;
    var banner = (match[1] || match[4]) === "banners";
    var wantedUrl = banner ? look.banner : look.avatar && avatarFor(look, url);
    if (!wantedUrl || wantedUrl === url) return null;
    (banner ? bannerHits : avatarHits).Bild++;
    return wantedUrl;
  }

  function swapValue(value) {
    if (typeof value === "string") return swapLink(value);
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) {
      if (!value.length || value.length > 4) return null;
      var first = value[0] && typeof value[0] === "object" ? swapLink(value[0].uri) : null;
      return first ? [Object.assign({}, value[0], { uri: first })] : null;
    }
    var uri = swapLink(value.uri);
    return uri ? Object.assign({}, value, { uri: uri }) : null;
  }

  /** Sicherheitsnetz: Tauscht Links erst beim Erzeugen der Ansicht. */
  // Ob irgendein Account eigene Bilder oder Farben hat. jsx laeuft extrem oft,
  // deshalb wird das nur bei jeder Aenderung einmal ausgerechnet.
  var imageLooks = false, displayLooks = false;

  function swapImages(args) {
    var props = args[1];
    if (!props || typeof props !== "object" || !displayLooks) return;
    if (props.displayProfile) patchDisplayProfile(props.displayProfile);
    if (!imageLooks) return;
    var next = null;
    for (var key in props) {
      if (key === "children" || key === "style") continue;
      var swapped = swapValue(props[key]);
      if (!swapped) continue;
      if (!next) next = Object.assign({}, props);
      next[key] = swapped;
    }
    if (next) args[1] = next;
  }

  /** Ersetzt Methoden, die zu einem Objekt gehoeren und dessen ID nur ueber this kennen. */
  function patchMethod(proto, method, swap) {
    var own = Object.getOwnPropertyDescriptor(proto, method);
    var old = proto[method];
    if (typeof old !== "function") return false;
    proto[method] = function () { return swap(this, old.apply(this, arguments)); };
    unpatches.push(function () {
      if (own) Object.defineProperty(proto, method, own);
      else delete proto[method];
    });
    return true;
  }

  // Die Profilansicht fragt ihren Banner bei einer eigenen Klasse ab, die erst mit
  // dem ersten geoeffneten Profil auftaucht.
  var displayPatched = null;

  function patchDisplayProfile(profile) {
    var proto = Object.getPrototypeOf(profile);
    if (!proto || proto === Object.prototype || proto === displayPatched) return;
    displayPatched = proto;
    ["getBannerURL", "getPreviewBanner"].forEach(function (method) {
      try {
        patchMethod(proto, method, function (self, url) {
          var look = looks[self.userId];
          if (!look || !look.banner) return url;
          bannerHits.Profil++;
          return likeOld(url, look.banner);
        });
      } catch (e) {}
    });
    try { patchThemeFlag(proto, "canEditThemes"); } catch (e) {}
  }

  /**
   * Die Profilansicht zeichnet den Verlauf nur, wenn dieser Schalter an ist. Er haengt
   * am Nitro des Kontos. Nur fuer die Anzeige eigener Accounts mit kopierten Farben.
   */
  function patchThemeFlag(proto, name) {
    var holder = proto, old = null;
    while (holder && holder !== Object.prototype && !(old = Object.getOwnPropertyDescriptor(holder, name))) {
      holder = Object.getPrototypeOf(holder);
    }
    if (!old || typeof old.get !== "function") return;
    var own = Object.getOwnPropertyDescriptor(proto, name);
    Object.defineProperty(proto, name, {
      configurable: true,
      enumerable: old.enumerable,
      get: function () {
        var look = mine[this.userId] && looks[this.userId];
        return look && look.colors ? true : old.get.call(this);
      }
    });
    unpatches.push(function () {
      if (own) Object.defineProperty(proto, name, own);
      else delete proto[name];
    });
  }

  // Zaehlt, wie oft Discord die Hintergrundfarben des eigenen Profils abfragt.
  var themeHits = { Abfrage: 0, Ersetzt: 0 };

  /** Die fertigen Farben fuers eigene Profil, oder null, wenn nichts zu aendern ist. */
  function ownTheme(user, profile, pending, oldFirst, oldSecond) {
    var id = (user && user.id) || (profile && profile.userId);
    if (!id || !mine[id]) return null;
    themeHits.Abfrage++;
    var colors = looks[id] && looks[id].colors;
    // Im Profil-Editor gelten die Farben, die dort gerade ausprobiert werden.
    if (!colors || pending) return null;
    themeHits.Ersetzt++;
    var first = [colors[0], oldFirst, colors[1]].filter(function (color) { return color != null; })[0];
    var second = [colors[1], oldSecond, first].filter(function (color) { return color != null; })[0];
    return [first, second];
  }

  /** Helle Farben brauchen dunkle Schrift und umgekehrt. Discord entscheidet das selbst. */
  function themeFor(color, old) {
    try {
      var theme = metro.findByProps("getProfileTheme").getProfileTheme(color);
      if (theme) return theme;
    } catch (e) {}
    return old || "dark";
  }

  /**
   * Am Handy holt die Profilansicht ihren Hintergrund aus einer dieser Funktionen. Je nach
   * Discord-Version gibt es nur eine davon. Die Farben im Profil allein reichen nicht.
   */
  function patchProfileTheme() {
    var undo = [];
    function hook(name, callback) {
      var modules = [];
      [["default", function () { return metro.findByName(name, false); }],
        [name, function () { return metro.findByProps(name); }]].forEach(function (entry) {
        var module = null;
        try { module = entry[1](); } catch (e) {}
        if (!module || typeof module[entry[0]] !== "function" || modules.indexOf(module) >= 0) return;
        modules.push(module);
        undo.push(patcher.after(entry[0], module, callback));
      });
    }
    hook("useProfileTheme", function (args, result) {
      var options = args[0];
      if (!options || !result || typeof result !== "object") return result;
      var colors = ownTheme(options.user, options.displayProfile, options.pendingThemeColors,
        result.primaryColor, result.secondaryColor);
      return colors ? Object.assign({}, result, {
        theme: themeFor(colors[0], result.theme), primaryColor: colors[0], secondaryColor: colors[1]
      }) : result;
    });
    hook("useProfileThemeColors", function (args, result) {
      var old = Array.isArray(result) ? result : [];
      return ownTheme(args[0], args[1], args[2] && args[2].pendingThemeColors, old[0], old[1]) || result;
    });
    if (!undo.length) throw new Error("useProfileTheme");
    return function () { undo.forEach(function (unpatch) { unpatch(); }); };
  }

  /** Nachrichten und Listen fragen das Profilbild direkt beim Nutzerobjekt ab. */
  function patchAvatarMethods() {
    var proto = Object.getPrototypeOf(userStore().getCurrentUser());
    var found = [["getAvatarURL", false], ["getAvatarSource", true]].filter(function (entry) {
      return patchMethod(proto, entry[0], function (self, old) {
        var look = looks[self.id];
        if (!look || !look.avatar) return old;
        avatarHits.Link++;
        var url = avatarFor(look, old);
        return entry[1] ? { uri: url } : likeOld(old, url);
      });
    });
    if (!found.length) throw new Error("getAvatarURL");
    return function () {};
  }
  function undress() {
    for (var i = changed.length - 1; i >= 0; i--) changed[i].target[changed[i].key] = changed[i].value;
    changed = [];
  }

  function refreshLooks() {
    undress();
    looks = {};
    copies = new WeakMap();
    mergedLists = new WeakMap();
    imageLooks = displayLooks = false;
    Object.keys(mine).forEach(function (id) {
      var config = mine[id].config;
      var look = Object.assign(cleanLook(ownLook(config)), privateLook(config, id));
      if (!Object.keys(look).length) return;
      looks[id] = look;
      if (look.banner || look.avatar) imageLooks = true;
      if (look.banner || look.avatar || look.colors) displayLooks = true;
    });
    try {
      var store = userStore();
      Object.keys(looks).forEach(function (id) { dressUser(store.getUser(id)); });
      store.emitChange();
    } catch (e) {}
    ["UserProfileStore", "PresenceStore", "ContentInventoryOutboxStore"].forEach(function (name) {
      try { metro.findByStoreName(name).emitChange(); } catch (e) {}
    });
  }

  /** Discord schreibt in der API sku_id, im Programm aber skuId. */
  function toItem(raw, productName) {
    var sku = raw.sku_id || raw.skuId;
    var name = raw.title || raw.label || productName || "";
    var assets = raw.assets || {};
    if (!sku) return null;
    if (raw.type === 0 && raw.asset) {
      return {
        kind: "deco", name: productName || name,
        image: assets.static_image_url || CDN + "avatar-decoration-presets/" + raw.asset + ".png?size=96&passthrough=false",
        value: { asset: raw.asset, skuId: sku }
      };
    }
    if (raw.type === 2 && raw.asset) {
      return {
        kind: "plate", name: productName || name,
        image: assets.static_image_url || CDN + "assets/collectibles/" + raw.asset + "static.png",
        value: { asset: raw.asset, skuId: sku, palette: raw.palette, label: raw.label }
      };
    }
    if (raw.type === 1) {
      var value = Object.assign({}, raw, { skuId: sku });
      delete value.sku_id;
      return { kind: "effect", name: productName || name, image: raw.thumbnailPreviewSrc, value: value };
    }
    return null;
  }

  /** Durchsucht die ganze Shop-Antwort, auch Pakete und Varianten. */
  function collect(node, productName, found, seen) {
    if (!node || typeof node !== "object") return found;
    if (Array.isArray(node)) {
      node.forEach(function (child) { collect(child, productName, found, seen); });
      return found;
    }
    var item = toItem(node, productName);
    if (item) {
      var key = item.kind + item.value.skuId;
      if (!seen[key]) { seen[key] = true; found.push(item); }
      return found;
    }
    var name = node.products ? productName : node.name || productName;
    Object.keys(node).forEach(function (key) { collect(node[key], name, found, seen); });
    return found;
  }

  function loadCatalog() {
    var http = metro.findByProps("getAPIBaseURL", "get");
    function load(url) {
      return http.get({ url: url }).then(function (response) {
        var items = collect(response.body, "", [], {});
        if (!items.length) throw new Error("leer");
        return items;
      });
    }
    return load("/collectibles-categories/v2").catch(function () {
      return load("/collectibles-categories");
    });
  }

  function saveLook(change) {
    var look = Object.assign(ownLook(), change);
    Object.keys(look).forEach(function (key) { if (look[key] === null) delete look[key]; });
    storage.look = JSON.stringify(look);
    refreshLooks();
  }

  function bannerLink(id, hash) {
    if (typeof hash !== "string" || !/^\w{2,}$/.test(hash)) return null;
    return CDN + "banners/" + id + "/" + hash + (hash.indexOf("a_") === 0 ? ".gif" : ".png") + "?size=600";
  }

  function avatarLink(id, hash) {
    if (typeof hash === "string" && /^\w{2,}$/.test(hash)) {
      return CDN + "avatars/" + id + "/" + hash + (hash.indexOf("a_") === 0 ? ".gif" : ".png") + "?size=256";
    }
    // Ohne eigenes Bild vergibt Discord eins von sechs, je nach User-ID.
    return CDN + "embed/avatars/" + Math.floor(Number(id) / 4194304) % 6 + ".png";
  }

  /**
   * Verlauf und Banner gibt es nur mit vollem Nitro (2). Ohne Nitro liefert Discord
   * 0 oder null. Nur wenn die Angabe ganz fehlt, zaehlt, was im Profil steht.
   */
  function nitroOnly(value, premium) {
    return premium === undefined || premium === 2 ? value : null;
  }

  /** Was Discord von der Person schon geladen hat, oder null. */
  function loadedProfile(id) {
    var user = userStore().getUser(id);
    var profile = metro.findByStoreName("UserProfileStore").getUserProfile(id);
    if (!user || !profile || !Array.isArray(profile.badges)) return null;
    var banner = (looks[id] && looks[id].banner) || bannerLink(id, profile.banner || user.banner);
    return {
      avatar: (looks[id] && looks[id].avatar) || avatarLink(id, user.avatar),
      bio: profile.bio,
      pronouns: profile.pronouns,
      anyBanner: banner,
      globalName: user.globalName,
      username: user.username,
      deco: user.avatarDecorationData,
      plate: user.collectibles && user.collectibles.nameplate,
      effect: profile.profileEffect,
      frame: profile.profileFrame,
      tag: readTag(user),
      colors: nitroOnly(profile.themeColors, profile.premiumType),
      accent: profile.accentColor,
      premium: profile.premiumType,
      banner: looks[id] || user.bot ? banner : nitroOnly(banner, profile.premiumType),
      badges: profile.badges,
      connections: profile.connectedAccounts
    };
  }

  /** Dieselbe Anfrage, die Discord beim Oeffnen eines Profils stellt. */
  function fetchProfile(id) {
    function camel(item) {
      return item && Object.assign({}, item, { skuId: item.sku_id || item.skuId || item.id });
    }
    return metro.findByProps("getAPIBaseURL", "get").get({ url: "/users/" + id + "/profile" }).then(function (response) {
      var body = response.body || {}, user = body.user || {}, profile = body.user_profile || {};
      var banner = bannerLink(id, profile.banner || user.banner);
      function collectible(type) {
        return camel((Array.isArray(profile.collectibles) ? profile.collectibles : []).filter(function (item) {
          return item && item.type === type;
        })[0]);
      }
      return {
        avatar: avatarLink(id, user.avatar),
        bio: profile.bio || user.bio,
        pronouns: profile.pronouns,
        anyBanner: banner,
        globalName: user.global_name,
        username: user.username,
        deco: camel(user.avatar_decoration_data),
        plate: camel(user.collectibles && user.collectibles.nameplate),
        effect: collectible(1) || camel(profile.profile_effect),
        frame: collectible(3),
        tag: readTag(user),
        colors: nitroOnly(profile.theme_colors, body.premium_type),
        accent: profile.accent_color,
        premium: body.premium_type,
        banner: user.bot ? banner : nitroOnly(banner, body.premium_type),
        badges: body.badges,
        connections: body.connected_accounts
      };
    });
  }

  // ---- Farben aus dem Profilbild ---------------------------------------
  // Wer Nitro hat, aber keine Farben gewaehlt hat, bekommt seinen Verlauf von Discord
  // aus dem Profilbild. Bei kopierten Bildern klappt das am Handy nicht zuverlaessig,
  // deshalb werden die Farben beim Kopieren selbst berechnet und fest gespeichert.

  /** Entpackt die Bilddaten eines PNG (Deflate, RFC 1951). */
  function inflate(data) {
    var out = [], pos = 2, bitBuffer = 0, bitCount = 0;
    var LENGTH = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    var LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    var DISTANCE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
      4097, 6145, 8193, 12289, 16385, 24577];
    var ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

    function bits(need) {
      while (bitCount < need) {
        if (pos >= data.length) throw new Error("png");
        bitBuffer |= data[pos++] << bitCount;
        bitCount += 8;
      }
      var value = bitBuffer & ((1 << need) - 1);
      bitBuffer >>>= need;
      bitCount -= need;
      return value;
    }
    function table(lengths) {
      var count = [], offsets = [0, 0], symbols = [], i;
      for (i = 0; i < 16; i++) count[i] = 0;
      lengths.forEach(function (length) { count[length]++; });
      count[0] = 0;
      for (i = 1; i < 15; i++) offsets[i + 1] = offsets[i] + count[i];
      lengths.forEach(function (length, symbol) { if (length) symbols[offsets[length]++] = symbol; });
      return { count: count, symbols: symbols };
    }
    function symbol(codes) {
      var code = 0, first = 0, index = 0;
      for (var length = 1; length < 16; length++) {
        code |= bits(1);
        var count = codes.count[length];
        if (code - count < first) return codes.symbols[index + code - first];
        index += count;
        first = (first + count) << 1;
        code <<= 1;
      }
      throw new Error("png");
    }
    function fill(list, value, times) {
      while (times-- > 0) list.push(value);
      return list;
    }

    var last = 0;
    while (!last) {
      last = bits(1);
      var kind = bits(2), literals, distances;
      if (kind === 0) {
        bitBuffer = bitCount = 0;
        var size = data[pos] | (data[pos + 1] << 8);
        pos += 4;
        if (pos + size > data.length) throw new Error("png");
        while (size--) out.push(data[pos++]);
        continue;
      }
      if (kind === 3) throw new Error("png");
      if (kind === 1) {
        literals = table(fill(fill(fill(fill([], 8, 144), 9, 112), 7, 24), 8, 8));
        distances = table(fill([], 5, 30));
      } else {
        var literalCount = bits(5) + 257, distanceCount = bits(5) + 1, codeCount = bits(4) + 4;
        var lengths = fill([], 0, 19), i;
        for (i = 0; i < codeCount; i++) lengths[ORDER[i]] = bits(3);
        var codes = table(lengths);
        lengths = [];
        while (lengths.length < literalCount + distanceCount) {
          var next = symbol(codes);
          if (next < 16) lengths.push(next);
          else if (next === 16) fill(lengths, lengths[lengths.length - 1], 3 + bits(2));
          else fill(lengths, 0, next === 17 ? 3 + bits(3) : 11 + bits(7));
        }
        literals = table(lengths.slice(0, literalCount));
        distances = table(lengths.slice(literalCount));
      }
      for (var value = symbol(literals); value !== 256; value = symbol(literals)) {
        if (value < 256) { out.push(value); continue; }
        var length = LENGTH[value - 257] + bits(LENGTH_BITS[value - 257]);
        var code = symbol(distances);
        var from = out.length - DISTANCE[code] - bits(code < 4 ? 0 : (code >> 1) - 1);
        if (!(from >= 0)) throw new Error("png");
        while (length--) out.push(out[from++]);
      }
    }
    return out;
  }

  /** Ruft visit(rot, gruen, blau, deckkraft) fuer jeden Bildpunkt auf. */
  function readPng(data, visit) {
    function number(at) { return ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0; }
    if (number(0) !== 0x89504e47) throw new Error("png");
    var width = number(16), height = number(20), depth = data[24], type = data[25];
    var channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
    if (!channels || data[28] || !width || !height || width * height > 300000) throw new Error("png");
    var packed = [], palette = 0, alpha = 0, alphaSize = 0;
    for (var at = 8; at + 8 <= data.length; at += number(at) + 12) {
      var name = number(at + 4), size = number(at);
      if (name === 0x49444154) for (var i = 0; i < size; i++) packed.push(data[at + 8 + i]);
      if (name === 0x504c5445) palette = at + 8;
      if (name === 0x74524e53) { alpha = at + 8; alphaSize = size; }
    }
    var raw = inflate(packed), step = Math.max(1, (channels * depth) >> 3);
    var rowSize = Math.ceil(width * channels * depth / 8), above = [], pos = 0;
    for (var y = 0; y < height; y++) {
      var filter = raw[pos++], line = [];
      for (var x = 0; x < rowSize; x++) {
        var left = line[x - step] || 0, up = above[x] || 0, corner = above[x - step] || 0, guess = 0;
        if (filter === 1) guess = left;
        else if (filter === 2) guess = up;
        else if (filter === 3) guess = (left + up) >> 1;
        else if (filter === 4) {
          var a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
          guess = a <= b && a <= c ? left : b <= c ? up : corner;
        }
        line.push((raw[pos++] + guess) & 255);
      }
      above = line;
      for (var column = 0; column < width; column++) {
        var read = function (channel) {
          var index = column * channels + channel;
          if (depth === 16) return line[index * 2];
          if (depth === 8) return line[index];
          var bit = index * depth, value = (line[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
          return type === 3 ? value : Math.round(value * 255 / ((1 << depth) - 1));
        };
        var first = read(0);
        if (type === 3) {
          visit(data[palette + first * 3], data[palette + first * 3 + 1], data[palette + first * 3 + 2],
            first < alphaSize ? data[alpha + first] : 255);
        } else if (channels < 3) visit(first, first, first, channels === 2 ? read(1) : 255);
        else visit(first, read(1), read(2), channels === 4 ? read(3) : 255);
      }
    }
  }

  /** Die zwei haeufigsten Farben. Wie bei Discord zaehlen Weiss und Durchsichtiges nicht. */
  function mainColors(data) {
    var groups = {};
    readPng(data, function (r, g, b, alpha) {
      if (alpha < 125 || (r > 250 && g > 250 && b > 250)) return;
      var key = (r >> 4) + "," + (g >> 4) + "," + (b >> 4);
      var group = groups[key] || (groups[key] = { count: 0, r: 0, g: 0, b: 0 });
      group.count++; group.r += r; group.g += g; group.b += b;
    });
    var list = Object.keys(groups).map(function (key) {
      var group = groups[key];
      return {
        count: group.count, r: Math.round(group.r / group.count),
        g: Math.round(group.g / group.count), b: Math.round(group.b / group.count)
      };
    }).sort(function (a, b) { return b.count - a.count; });
    if (!list.length) return [0, 0];
    var first = list[0];
    // Fast gleiche Toene ergeben keinen sichtbaren Verlauf.
    var second = list.filter(function (color) {
      return Math.abs(color.r - first.r) + Math.abs(color.g - first.g) + Math.abs(color.b - first.b) > 60;
    })[0] || list[1] || first;
    return [first, second].map(function (color) { return (color.r << 16) | (color.g << 8) | color.b; });
  }

  /** Laedt das Profilbild klein und als Standbild von Discord. Liefert null, wenn es nicht geht. */
  function avatarColors(url) {
    return new Promise(function (resolve) {
      var request = new XMLHttpRequest();
      request.onload = function () {
        try { resolve(mainColors(new Uint8Array(request.response))); } catch (e) { resolve(null); }
      };
      request.onerror = request.ontimeout = function () { resolve(null); };
      request.open("GET", url.replace(/\.gif/, ".png").replace(/size=\d+/, "size=32"));
      request.responseType = "arraybuffer";
      request.timeout = 8000;
      request.send();
    }).catch(function () { return null; });
  }

  /** Ergaenzt fehlende Farben. Wer kein volles Nitro hat, bleibt unveraendert. */
  function fillColors(source) {
    var own = source.colors || [];
    function result(info, colors) {
      return Object.assign({}, source, { colorSource: info }, colors ? { colors: colors } : {});
    }
    if (own[0] != null && own[1] != null) return Promise.resolve(result("eigene Farben"));
    if (source.premium !== 2) return Promise.resolve(result("kein Nitro"));
    return avatarColors(source.avatar).then(function (found) {
      if (!found) return result("Profilbild nicht lesbar");
      return result("aus dem Profilbild berechnet", found.map(function (color, index) {
        return own[index] != null ? own[index] : color;
      }));
    });
  }

  /** Das Erstellungsdatum steckt in jeder Discord-ID. Format: 13.5.2015 */
  function joinDate(id) {
    var date = new Date(Math.floor(Number(id) / 4194304) + 1420070400000);
    return date.getDate() + "." + (date.getMonth() + 1) + "." + date.getFullYear();
  }

  /** Liefert die Anzahl der uebernommenen Angaben. */
  function copyIdentity(id, source) {
    // Die eigene Wunsch-ID merken, damit sie nach dem Entfernen wieder gilt.
    storage.wishId = storage.fakeId;
    storage.fakeId = storage.copiedId = id;
    storage.fakeDate = joinDate(id);
    if (!source.username) return 2;
    storage.fakeUsername = source.username;
    // Ohne eigenen Anzeigenamen zeigt Discord den Username.
    storage.fakeName = source.globalName || source.username;
    return 4;
  }

  function idIsCopied() {
    return !!storage.copiedId && storage.fakeId === storage.copiedId;
  }

  function dropCopiedId() {
    if (idIsCopied()) storage.fakeId = storage.wishId || DEFAULT_ID;
    storage.copiedId = storage.wishId = "";
  }

  /**
   * only: "banner", "badges", "activity" legt nur diesen Teil dazu. Leer baut das
   * Profil genau nach: Alter Look weg, eigene echte Sachen ausgeblendet.
   * Liefert die Anzahl der Teile.
   */
  /**
   * Was Discord schon geladen hat, Luecken aus derselben Abfrage wie beim Oeffnen eines
   * Profils. Nur die Abfrage sagt sicher, wer Nitro hat und welche Verbindung einen Haken.
   */
  function readProfile(id, quick) {
    var loaded = null;
    try { loaded = loadedProfile(id); } catch (e) {}
    if (!loaded) return Promise.resolve().then(function () { return fetchProfile(id); });
    if (quick) return Promise.resolve(loaded);
    // Haengt die Abfrage, reicht nach 8 Sekunden, was schon geladen ist.
    var late = new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 8000); });
    var asking = Promise.resolve().then(function () { return fetchProfile(id); }).catch(function () { return null; });
    return Promise.race([asking, late]).then(function (asked) {
      if (!asked) return loaded;
      var source = Object.assign({}, loaded);
      // Verlauf und Banner fehlen ohne Nitro absichtlich, die bleiben weg.
      Object.keys(asked).forEach(function (key) {
        if (source[key] == null && key !== "colors" && key !== "banner") source[key] = asked[key];
      });
      if (Array.isArray(asked.connections)) source.connections = asked.connections;
      // Ohne Nitro-Angabe im Speicher entscheidet die Abfrage ueber Verlauf und Banner.
      if (loaded.premium == null && asked.premium != null && !looks[id]) {
        ["premium", "colors", "banner"].forEach(function (key) { source[key] = asked[key]; });
      }
      return source;
    });
  }

  function copyProfile(id, only) {
    if (!/^\d{17,20}$/.test(id)) return Promise.resolve(0);
    // Wechselt man waehrenddessen den Account, landet nichts beim falschen.
    var slot = storage.slot;
    return Promise.all([
      readProfile(id, !!only).then(function (source) {
        return only ? source : fillColors(source);
      }),
      !only || only === "activity" ? readHistory(id) : null
    ]).then(function (results) {
      if (storage.slot !== slot) return 0;
      var source = results[0], history = results[1];
      var look = cleanLook(only ? { banner: only === "banner" ? source.anyBanner : null } : source);
      var badges = only && only !== "badges" ? [] : cleanBadges(source.badges);
      var connections = only ? [] : cleanConnections(source.connections);
      var extra = readExtra(id, only);
      if (history) extra.history = history;
      if (!only) {
        clearAll();
        storage.hideReal = "1";
        storage.colorSource = source.colorSource;
      }
      if (look.banner) storage.banner = look.banner;
      if (look.colors && look.colors.indexOf(null) < 0) storage.colors = look.colors.map(hex).join(" ");
      if (badges.length) storage.badges = JSON.stringify({ list: cleanBadges(ownBadges().concat(badges)) });
      if (connections.length) {
        storage.connections = JSON.stringify({ list: cleanConnections(ownConnections().concat(connections)) });
      }
      var identity = only ? 0 : copyIdentity(id, source);
      saveLook(look);
      saveExtra(extra);
      refresh();
      var parts = Object.keys(look).filter(function (key) {
        return key !== "premium" && !(key === "accent" && look.colors);
      }).length;
      return identity + parts + badges.length + connections.length +
        (extra.widgets ? 1 : 0) + (extra.wishlist ? 1 : 0) +
        (extra.activities || []).length + (history ? history.entries.length : 0);
    });
  }

  function hex(color) {
    return "#" + ("00000" + color.toString(16)).slice(-6).toUpperCase();
  }

  function clearAll() {
    dropCopiedId();
    storage.colorSource = "";
    storage.fakeName = storage.fakeUsername = storage.fakeDate = "";
    storage.look = storage.extra = storage.badges = storage.connections = storage.banner = storage.colors = "";
    storage.hideReal = "0";
    refresh();
  }

  function parseColors(text) {
    var found = String(text || "").match(/[0-9a-f]{6}/gi);
    if (!found) return null;
    return [parseInt(found[0], 16), parseInt(found[1] || found[0], 16)];
  }

  // ---- Verbindungen ----------------------------------------------------
  // Nur fuer das eigene Profil und nur auf diesem Geraet.
  var PLATFORMS = {
    youtube: "YouTube", twitch: "Twitch", tiktok: "TikTok", instagram: "Instagram",
    twitter: "X / Twitter", spotify: "Spotify", steam: "Steam", github: "GitHub",
    roblox: "Roblox", xbox: "Xbox", playstation: "PlayStation", epicgames: "Epic Games",
    riotgames: "Riot Games", leagueoflegends: "League of Legends", battlenet: "Battle.net",
    reddit: "Reddit", crunchyroll: "Crunchyroll", bluesky: "Bluesky", mastodon: "Mastodon",
    facebook: "Facebook", ebay: "eBay", paypal: "PayPal", bungie: "Bungie",
    "amazon-music": "Amazon Music", domain: "Domain"
  };
  var FAKE_ID = "coolid-";
  // Merkt sich selbst gebaute Listen, damit nichts doppelt angehaengt wird.
  var madeLists = new WeakMap();

  function cleanConnections(raw) {
    var seen = {};
    return (Array.isArray(raw) ? raw : []).filter(function (entry) {
      var ok = entry && PLATFORMS[entry.type] && typeof entry.name === "string" && entry.name;
      var key = ok && entry.type + "/" + entry.name;
      if (!ok || seen[key]) return false;
      return (seen[key] = true);
    }).map(function (entry) {
      var clean = { type: entry.type, name: entry.name, verified: hasCheck(entry) };
      var info = cleanMetadata(entry.metadata);
      if (info) clean.metadata = info;
      return clean;
    });
  }

  /** Der Haken neben dem Namen. Fehlt die Angabe, gibt es keinen. */
  function hasCheck(entry) {
    var value = entry.verified !== undefined ? entry.verified : entry.isVerified;
    return value === true || value === 1 || value === "1" || value === "true";
  }

  /** Zusatzangaben wie Follower oder "seit". Nur einfache Werte. */
  function cleanMetadata(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var clean = {}, count = 0;
    Object.keys(raw).slice(0, 20).forEach(function (key) {
      var value = raw[key];
      var simple = typeof value === "string" ? value.length <= 200 : typeof value === "number" || typeof value === "boolean";
      if (/^\w{1,40}$/.test(key) && simple) { clean[key] = value; count++; }
    });
    return count ? clean : null;
  }

  function ownConnections(config) {
    return cleanConnections(parse((config || storage).connections).list);
  }

  function saveConnections(list) {
    storage.connections = JSON.stringify({ list: list });
    refreshLooks();
  }

  /** Haengt eigene Verbindungen oder Abzeichen an die echten an. */
  function dressList(profile, key, wantedList, hide) {
    var current = profile[key];
    // Server-Profile haben keine eigenen Listen.
    if (!Array.isArray(current) || madeLists.get(current) === wantedList) return;
    var ids = {};
    if (!hide) current.forEach(function (entry) { ids[entry.id] = true; });
    var list = (hide ? [] : current).concat(wantedList.filter(function (entry) { return !ids[entry.id]; }));
    madeLists.set(list, wantedList);
    set(profile, key, list);
  }

  /** Ohne Link zeichnet Discord die Verbindung, oeffnet beim Antippen aber nichts. */
  function patchPlatformLinks() {
    var platforms = metro.findByProps("isSupported", "getByUrl");
    var undo = [];
    Object.keys(PLATFORMS).forEach(function (type) {
      var platform = platforms.get(type);
      if (!platform || typeof platform.getPlatformUserUrl !== "function") return;
      undo.push(patcher.after("getPlatformUserUrl", platform, function (args, url) {
        var account = args[0];
        var fake = account && String(account.id).indexOf(FAKE_ID) === 0;
        // Bei undefined wuerde der Patcher den alten Link behalten, deshalb null.
        return fake ? null : url;
      }));
    });
    if (!undo.length) throw new Error("platforms");
    return function () { undo.forEach(function (unpatch) { unpatch(); }); };
  }

  // ---- Abzeichen -------------------------------------------------------
  // Wie die Verbindungen nur fuer das eigene Profil.
  function cleanBadges(raw) {
    var seen = {};
    return (Array.isArray(raw) ? raw : []).filter(function (badge) {
      var ok = badge && typeof badge.id === "string" && /^\w+$/.test(badge.icon || "") && !seen[badge.id];
      if (ok) seen[badge.id] = true;
      return ok;
    }).map(function (badge) {
      var clean = { id: badge.id, description: String(badge.description || ""), icon: badge.icon };
      if (/^https:\/\/(\w+\.)?discord\.com\//.test(badge.link || "")) clean.link = badge.link;
      return clean;
    });
  }

  function ownBadges(config) {
    return cleanBadges(parse((config || storage).badges).list);
  }

  function saveBadges(list) {
    storage.badges = JSON.stringify({ list: list });
    refreshLooks();
  }

  /** Abzeichen, Verbindungen und der Schalter zum Ausblenden. */
  function privateLook(config, id) {
    var look = {}, badges = ownBadges(config), connections = ownConnections(config);
    var hide = config.hideReal === "1";
    var extra = ownExtra(config);
    if (hide) look.hide = true;
    if (extra.widgets) look.widgets = decode(extra.widgets);
    if (extra.wishlist) look.wishlist = decode(extra.wishlist);
    if (extra.history) look.history = swapText(decode(extra.history), ME, id);
    if (hide || extra.activities) look.activities = decode(extra.activities || []);
    if (hide || badges.length) look.badges = badges;
    if (hide || connections.length) {
      look.connections = connections.map(function (entry, index) {
        return Object.assign({ id: FAKE_ID + index }, entry);
      });
    }
    return look;
  }

  // ---- Board, Wunschliste, Aktivitaet ----------------------------------
  var EMPTY = [];
  // Echte Liste -> Liste mit kopierten Aktivitaeten, damit das Ergebnis stabil bleibt.
  var mergedLists = new WeakMap();

  /** Speichert auch Datumswerte so, dass Discord sie nach einem Neustart wieder versteht. */
  function encode(value) {
    if (value instanceof Date) return { $date: value.getTime() };
    if (Array.isArray(value)) return value.map(encode);
    if (!value || typeof value !== "object") return value;
    var copy = {};
    Object.keys(value).forEach(function (key) {
      if (typeof value[key] !== "function") copy[key] = encode(value[key]);
    });
    return copy;
  }

  function decode(value) {
    if (Array.isArray(value)) return value.map(decode);
    if (!value || typeof value !== "object") return value;
    if (typeof value.$date === "number") return new Date(value.$date);
    var copy = {};
    Object.keys(value).forEach(function (key) { copy[key] = decode(value[key]); });
    return copy;
  }

  /** Nur was man sieht. Beitreten, Zuschauen und Knoepfe fallen weg. */
  function cleanActivity(raw) {
    var clean = { flags: 0 };
    ["name", "type", "created_at", "application_id", "details", "state", "timestamps", "assets",
      "platform", "status_display_type"].forEach(function (key) {
      if (raw[key] != null) clean[key] = encode(raw[key]);
    });
    clean.id = FAKE_ID + (raw.application_id || raw.name);
    // Spotify erkennt Discord nur an diesen beiden Feldern.
    if (raw.type === 2) {
      clean.id = raw.id;
      clean.sync_id = raw.sync_id;
    }
    return clean;
  }

  // ---- Alte Aktivitaeten ----
  // Platzhalter fuer die ID der kopierten Person, beim Anzeigen steht dort die eigene.
  var ME = "$me";

  function swapText(value, from, to) {
    if (value === from) return to;
    if (!value || typeof value !== "object" || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map(function (entry) { return swapText(entry, from, to); });
    var copy = {};
    Object.keys(value).forEach(function (key) { copy[key] = swapText(value[key], from, to); });
    return copy;
  }

  function cleanHistory(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return null;
    var entries = raw.entries.filter(function (entry) { return entry && typeof entry === "object"; });
    return entries.length ? Object.assign({}, raw, { entries: entries }) : null;
  }

  /** Liest den Verlauf aus Discords Speicher, sonst ueber dieselbe Anfrage wie Discord. */
  function readHistory(id) {
    function keep(raw) {
      var history = cleanHistory(raw);
      if (!history) return null;
      history = swapText(encode(history), id, ME);
      history.entries.forEach(function (entry) {
        // Sonst wuerden kopierte Eintraege nach ein paar Tagen verschwinden.
        if (typeof entry.expires_at === "string") entry.expires_at = "2099-01-01T00:00:00.000Z";
      });
      return history;
    }
    var stored = null;
    try { stored = keep(metro.findByStoreName("ContentInventoryOutboxStore").getUserOutbox(id)); } catch (e) {}
    if (stored) return Promise.resolve(stored);
    return Promise.resolve().then(function () {
      return metro.findByProps("getAPIBaseURL", "get").get({ url: "/content-inventory/users/" + id + "/outbox" });
    }).then(function (response) { return keep(response.body); }).catch(function () { return null; });
  }

  function emptyHistory(real) {
    if (!real || typeof real !== "object") return real;
    if (!mergedLists.has(real)) mergedLists.set(real, Object.assign({}, real, { entries: [] }));
    return mergedLists.get(real);
  }

  function historyLabel(entry) {
    var info = entry.extra || {};
    var media = info.media || {};
    return "Früher: " + (info.game_name || info.activity_name || media.title || info.media_title || "Aktivität");
  }

  function ownExtra(config) {
    var saved = parse((config || storage).extra), extra = {};
    if (Array.isArray(saved.widgets) && saved.widgets.length) extra.widgets = saved.widgets;
    if (saved.wishlist && Array.isArray(saved.wishlist.ids) && saved.wishlist.ids.length) extra.wishlist = saved.wishlist;
    if (Array.isArray(saved.activities)) {
      var activities = saved.activities.filter(function (entry) { return entry && typeof entry.name === "string"; });
      if (activities.length) extra.activities = activities;
    }
    var history = cleanHistory(saved.history);
    if (history) extra.history = history;
    return extra;
  }

  function saveExtra(change) {
    var extra = Object.assign(ownExtra(), change);
    Object.keys(extra).forEach(function (key) { if (extra[key] === null) delete extra[key]; });
    storage.extra = JSON.stringify(extra);
    refreshLooks();
  }

  function readExtra(id, only) {
    function ask(storeName, method, args) {
      try { return metro.findByStoreName(storeName)[method].apply(metro.findByStoreName(storeName), args); } catch (e) {}
    }
    var extra = {};
    if (!only || only === "activity") {
      // Typ 4 ist der eigene Status-Text, kein Spiel.
      var activities = (ask("PresenceStore", "getActivities", [id]) || []).filter(function (entry) {
        return entry && entry.type !== 4;
      });
      if (activities.length) extra.activities = activities.map(cleanActivity);
    }
    if (only) return extra;
    var widgets = ask("UserProfileStore", "getWidgets", [id]);
    if (Array.isArray(widgets) && widgets.length) extra.widgets = encode(widgets);
    var ids = ask("UserProfileStore", "getWishlistIds", [id]);
    if (Array.isArray(ids) && ids.length) {
      extra.wishlist = { ids: ids.slice(), settings: {} };
      ids.forEach(function (wishlist) {
        extra.wishlist.settings[wishlist] = encode(ask("UserProfileStore", "getWishlistSettings", [id, wishlist])) || null;
      });
    }
    return extra;
  }

  function mergeActivities(look, real) {
    var wantedList = look.activities;
    if (!wantedList) return real;
    if (look.hide || !Array.isArray(real) || !real.length) return wantedList;
    if (!mergedLists.has(real)) mergedLists.set(real, wantedList.concat(real));
    return mergedLists.get(real);
  }

  /** Patcht alle Abfragen eines Stores, die es in dieser Discord-Version gibt. */
  function patchStore(storeName, methods) {
    var store = metro.findByStoreName(storeName);
    var undo = [];
    Object.keys(methods).forEach(function (method) {
      if (typeof store[method] !== "function") return;
      undo.push(patcher.after(method, store, function (args, result) {
        var look = mine[args[0]] && looks[args[0]];
        return look ? methods[method](look, args, result) : result;
      }));
    });
    if (!undo.length) throw new Error(storeName);
    return function () { undo.forEach(function (unpatch) { unpatch(); }); };
  }

  function patchExtras() {
    tryPatch("Board", function () {
      return patchStore("UserProfileStore", {
        getWidgets: function (look, args, real) { return look.widgets || (look.hide && real ? EMPTY : real); }
      });
    });
    tryPatch("Wunschliste", function () {
      return patchStore("UserProfileStore", {
        getWishlistIds: function (look, args, real) { return look.wishlist ? look.wishlist.ids : look.hide ? EMPTY : real; },
        getFirstWishlistId: function (look, args, real) { return look.wishlist ? look.wishlist.ids[0] : look.hide ? null : real; },
        getWishlistSettings: function (look, args, real) {
          return (look.wishlist && look.wishlist.settings && look.wishlist.settings[args[1]]) || real;
        }
      });
    });
    // Nur die Anzeige. Der SelfPresenceStore bleibt unberuehrt, denn daraus
    // schickt Discord die eigene Aktivitaet an andere.
    tryPatch("Aktivität", function () {
      return patchStore("PresenceStore", {
        getActivities: function (look, args, real) { return mergeActivities(look, real); },
        getUnfilteredActivities: function (look, args, real) { return mergeActivities(look, real); },
        getPrimaryActivity: function (look, args, real) {
          return look.activities ? look.activities[0] || null : real;
        },
        findActivity: function (look, args, real) {
          var found = (look.activities || EMPTY).filter(function (entry) { return args[1](entry); })[0];
          return found || (look.hide ? null : real);
        },
        getApplicationActivity: function (look, args, real) {
          var found = (look.activities || EMPTY).filter(function (entry) { return entry.application_id === args[1]; })[0];
          return found || (look.hide ? null : real);
        }
      });
    });
  }

  function patchHistory() {
    return patchStore("ContentInventoryOutboxStore", {
      getUserOutbox: function (look, args, real) { return look.history || (look.hide ? emptyHistory(real) : real); }
    });
  }

  /** Was Discord gerade fuer das eigene Profil sieht. Nur zur Fehlersuche. */
  function colorInfo() {
    try {
      var profile = metro.findByStoreName("UserProfileStore").getUserProfile(ownId);
      return "Nitro " + profile.premiumType + ", Verlauf " +
        (profile.themeColors || (profile.premiumType === 2 ? "aus dem Profilbild" : "keiner")) +
        ", Farbe " + profile.accentColor + ", Banner " + (profile.banner ? "ja" : "nein") +
        ", Nutzer-Nitro " + userStore().getUser(ownId).premiumType;
    } catch (e) { return "Profil noch nicht geladen"; }
  }

  /** Die gespeicherten Verlaufsfarben des gewaehlten Accounts. */
  function savedColors(look) {
    if (!look.colors) return "keine";
    return look.colors.map(function (color) { return color == null ? "von Discord" : hex(color); }).join(" ");
  }

  function tagInfo() {
    try { return (readTag(userStore().getUser(ownId)) || { tag: "keiner" }).tag; } catch (e) { return "unbekannt"; }
  }

  function hits(counts) {
    return Object.keys(counts).map(function (key) { return key + " " + counts[key] + "x"; }).join(", ");
  }

  function activityLabel(activity) {
    var start = activity.timestamps && Number(activity.timestamps.start);
    var hours = start ? Math.floor((Date.now() - start) / 3600000) : 0;
    return activity.name + (hours > 0 ? " (" + hours + " Std.)" : "");
  }

  /** Einzeln abgesichert: Aendert Discord eine Stelle, laeuft der Rest weiter. */
  function tryPatch(name, apply) {
    try {
      unpatches.push(apply());
      status[name] = true;
    } catch (e) {
      status[name] = false;
    }
  }

  function patchAll() {
    tryPatch("ID kopieren", function () {
      return patcher.before("setString", metro.common.clipboard, function (args) {
        // Nur exakt die eigenen IDs ersetzen, alles andere normal kopieren.
        // Direkt aus den Einstellungen, die koennen sich ohne refresh aendern.
        var wish = typeof args[0] === "string" && mine[args[0]];
        if (wish) args[0] = wish.config.fakeId || DEFAULT_ID;
      });
    });
    tryPatch("Eigener Nutzer", function () {
      return patcher.after("getCurrentUser", userStore(), function (args, user) {
        return present(user);
      });
    });
    tryPatch("Profil-Cosmetics", function () {
      return patcher.after("getUserProfile", metro.findByStoreName("UserProfileStore"), function (args, profile) {
        return presentProfile(args[0], profile);
      });
    });
    tryPatch("Server-Profil-Cosmetics", function () {
      return patcher.after("getGuildMemberProfile", metro.findByStoreName("UserProfileStore"), function (args, profile) {
        return presentProfile(args[0], profile);
      });
    });
    tryPatch("Profil-Verlauf", patchProfileTheme);
    tryPatch("Banner", function () { return patchImageHelper("getUserBannerURL", swapBannerUrl); });
    tryPatch("Profilbild", function () { return patchImageHelper("getUserAvatarURL", swapAvatarUrl); });
    tryPatch("Profilbild (Quelle)", function () { return patchImageHelper("getUserAvatarSource", swapAvatarSource); });
    tryPatch("Profilbild (Nutzer)", patchAvatarMethods);
    ["jsx", "jsxs"].forEach(function (name) {
      tryPatch("Bilder (" + name + ")", function () {
        return patcher.before(name, metro.findByProps("jsx", "jsxs"), swapImages);
      });
    });
    tryPatch("Name überall", function () {
      return patcher.after("getUser", userStore(), function (args, user) {
        return present(user);
      });
    });
    tryPatch("Name auf Servern", function () {
      return patcher.after("getNick", metro.findByStoreName("GuildMemberStore"), function (args, nick) {
        var wish = mine[args[1]];
        return wish && wish.globalName ? wish.globalName : nick;
      });
    });
    tryPatch("Name im Chat", function () {
      return patcher.after("generate", metro.findByName("RowManager").prototype, function (args, row) {
        var message = row && row.message;
        var wish = message && mine[message.authorId];
        if (wish && wish.globalName) message.username = wish.globalName;
      });
    });
    tryPatch("Rahmen im Chat (Absender)", function () {
      return patcher.before("generate", metro.findByName("RowManager").prototype, function (args) {
        // Nachrichten haben eine eigene Kopie des Nutzers, die getUser nie sieht.
        var message = args[0] && args[0].message;
        if (message) dressUser(message.author);
      });
    });
    tryPatch("Rahmen im Chat (Anzeige)", function () {
      return patcher.after("generate", metro.findByName("RowManager").prototype, function (args, row) {
        dressRow(row && row.message);
      });
    });
    tryPatch("Rahmen im Chat (direkt)", function () {
      var native = (RN.NativeModules && RN.NativeModules.DCDChatManager) || metro.findByProps("updateRows");
      return patcher.before("updateRows", native, dressNativeRows);
    });
    tryPatch("Nachrichten-Datum", function () {
      var proto = metro.findByName("RowManager").prototype;
      var undo = [patcher.before("generate", proto, shiftRowBefore), patcher.after("generate", proto, shiftRowAfter)];
      // Rueckwaerts loesen, damit nichts von uns haengen bleibt.
      undo.reverse();
      return function () {
        undo.forEach(function (unpatch) { unpatch(); });
        shifting.splice(0).forEach(unshift);
      };
    });
    tryPatch("Rahmen in Listen", function () {
      return patchGetter("avatarDecoration", function (look) { return look.deco; });
    });
    tryPatch("Nameplate in Listen", function () {
      return patchGetter("nameplate", function (look) { return look.plate; });
    });
    tryPatch("Verbindungen ohne Link", patchPlatformLinks);
    patchExtras();
    tryPatch("Alte Aktivitäten", patchHistory);
    tryPatch("Join-Datum", function () {
      return patcher.after("extractTimestamp", metro.findByProps("extractTimestamp"), function (args, time) {
        var wish = mine[args[0]];
        if (wish && wish.time !== null) return wish.time;
        // Manche Ansichten lesen die Uhrzeit aus der Nachrichten-ID.
        if (shiftedId && args[0] === shiftedId) return time - shiftedBy;
        return time - listShift(args[0]);
      });
    });
  }

  // ---- Einstellungen ---------------------------------------------------
  var KINDS = { deco: "Rahmen", plate: "Nameplate", effect: "Profileffekt" };
  var INPUT = {
    color: "#ffffff", backgroundColor: "#1e1f22", borderRadius: 8, padding: 12, fontSize: 16, marginTop: 8
  };

  function Settings() {
    vendetta.storage.useProxy(root);
    var h = React.createElement;
    var openState = React.useState(""), open = openState[0], setOpen = openState[1];
    var sureState = React.useState(false), sure = sureState[0], setSure = sureState[1];
    var noteState = React.useState(""), note = noteState[0], setNote = noteState[1];
    var catalogState = React.useState(null), catalog = catalogState[0], setCatalog = catalogState[1];
    var kindState = React.useState("deco"), kind = kindState[0], setKind = kindState[1];
    var searchState = React.useState(""), search = searchState[0], setSearch = searchState[1];
    var countState = React.useState(30), count = countState[0], setCount = countState[1];
    var typeState = React.useState("youtube"), type = typeState[0], setType = typeState[1];
    var nameState = React.useState(""), name = nameState[0], setName = nameState[1];
    var verifiedState = React.useState(true), verified = verifiedState[0], setVerified = verifiedState[1];

    var look = cleanLook(ownLook()), badges = ownBadges(), connections = ownConnections(), extra = ownExtra();
    var hide = storage.hideReal === "1";

    function text(content, color) {
      return h(RN.Text, { style: { color: color || "#949ba4", fontSize: 14, marginTop: 10 } }, content);
    }
    function title(content) {
      return h(RN.Text, { style: { color: "#ffffff", fontSize: 18, fontWeight: "bold" } }, content);
    }
    function field(value, placeholder, change) {
      return h(RN.TextInput, {
        value: value == null ? "" : String(value), placeholder: placeholder, placeholderTextColor: "#80848e",
        autoCorrect: false, autoCapitalize: "none", onChangeText: change, style: INPUT
      });
    }
    function setting(key, placeholder) {
      return field(storage[key], placeholder, function (value) { storage[key] = value; refresh(); });
    }
    /** Beim Tippen ungueltige Zwischenstaende stehen lassen, angewendet wird nur Gueltiges. */
    function lookField(key, placeholder) {
      return field(ownLook()[key] || "", placeholder, function (value) {
        var change = {};
        change[key] = value || null;
        saveLook(change);
      });
    }
    function button(label, action, on, big) {
      return h(RN.TouchableOpacity, {
        key: label, onPress: action,
        style: {
          backgroundColor: on ? "#5865f2" : "#4e5058", borderRadius: 8, marginTop: 8,
          padding: big ? 14 : 10, marginRight: big ? 0 : 8, alignItems: "center"
        }
      }, h(RN.Text, { style: { color: "#ffffff", fontSize: big ? 17 : 14, fontWeight: big ? "bold" : "normal" } }, label));
    }
    function row(children) {
      return h(RN.View, { style: { flexDirection: "row", flexWrap: "wrap" } }, children);
    }
    function card(children) {
      return h.apply(null, [RN.View, {
        style: { backgroundColor: "#2b2d31", borderRadius: 12, padding: 14, marginBottom: 12 }
      }].concat(children));
    }
    /** Eingeklappter Bereich. Der Inhalt wird erst beim Oeffnen gebaut. */
    function section(key, label, build) {
      return card([
        h(RN.TouchableOpacity, { onPress: function () { setOpen(open === key ? "" : key); } },
          title((open === key ? "▾  " : "▸  ") + label))
      ].concat(open === key ? build() : []));
    }
    function chip(key, label, image, remove) {
      return h(RN.TouchableOpacity, {
        key: key, onPress: remove,
        style: {
          flexDirection: "row", alignItems: "center", backgroundColor: "#4e5058",
          borderRadius: 8, padding: 8, marginTop: 8, marginRight: 8
        }
      },
        image ? h(RN.Image, {
          source: { uri: image }, resizeMode: "contain", style: { width: 26, height: 26, marginRight: 6 }
        }) : null,
        h(RN.Text, { style: { color: "#ffffff", fontSize: 14 } }, label + "  ✕"));
    }
    function dropLook(key) {
      return function () {
        var change = {};
        change[key] = null;
        if (key === "colors") change.accent = null;
        if (key === "banner" || key === "colors") storage[key] = "";
        saveLook(change);
      };
    }
    function copy(only) {
      return function () {
        var slot = storage.slot;
        setNote("Kopiere ...");
        Promise.resolve().then(function () { return copyProfile(String(storage.copyFrom || "").trim(), only); }).then(function (found) {
          if (storage.slot !== slot) return;
          setNote(found ? found + (found === 1 ? " Teil" : " Teile") + " kopiert. Was du nicht willst, tippst du unten an."
            : "Nichts gefunden. Stimmt die User-ID?");
        }).catch(function () {
          if (storage.slot === slot) setNote("Profil konnte nicht geladen werden. Öffne es zuerst in Discord.");
        });
      };
    }
    /** Beim Wechseln gehoeren Meldung und Rueckfrage zum alten Account. */
    function switching(action) {
      return function () {
        try { RN.Keyboard.dismiss(); } catch (e) {}
        setNote("");
        setSure(false);
        action();
      };
    }

    var chips = [];
    [["fakeName", "Name: "], ["fakeUsername", "Username: "], ["fakeDate", "Join-Datum: "]].forEach(function (entry) {
      if (!storage[entry[0]]) return;
      chips.push(chip(entry[0], entry[1] + storage[entry[0]], null, function () {
        storage[entry[0]] = "";
        refresh();
      }));
    });
    if (idIsCopied()) chips.push(chip("fakeId", "Kopier-ID: " + storage.fakeId, null, dropCopiedId));
    if (look.avatar) chips.push(chip("avatar", "Profilbild", look.avatar, dropLook("avatar")));
    if (look.bio) chips.push(chip("bio", "Bio", null, dropLook("bio")));
    if (look.pronouns) chips.push(chip("pronouns", "Pronomen: " + look.pronouns, null, dropLook("pronouns")));
    if (look.deco) chips.push(chip("deco", "Rahmen", CDN + "avatar-decoration-presets/" + look.deco.asset + ".png?size=96&passthrough=false", dropLook("deco")));
    if (look.plate) chips.push(chip("plate", "Nameplate", CDN + "assets/collectibles/" + look.plate.asset + "static.png", dropLook("plate")));
    if (look.tag) chips.push(chip("tag", "Server-Tag: " + look.tag.tag, tagBadge(look.tag), dropLook("tag")));
    if (look.frame) chips.push(chip("frame", "Profilrahmen", null, dropLook("frame")));
    if (look.effect) chips.push(chip("effect", "Profileffekt", look.effect.thumbnailPreviewSrc, dropLook("effect")));
    if (look.colors) chips.push(chip("colors", "Farbverlauf", null, dropLook("colors")));
    else if (look.accent !== undefined) chips.push(chip("accent", "Profilfarbe", null, dropLook("accent")));
    if (look.banner) chips.push(chip("banner", "Banner", look.banner, dropLook("banner")));
    if (extra.widgets) chips.push(chip("widgets", "Board", null, function () { saveExtra({ widgets: null }); }));
    if (extra.wishlist) chips.push(chip("wishlist", "Wunschliste", null, function () { saveExtra({ wishlist: null }); }));
    (extra.activities || []).forEach(function (activity, index) {
      chips.push(chip("a" + index, activityLabel(activity), null, function () {
        saveExtra({ activities: extra.activities.filter(function (other) { return other !== activity; }) });
      }));
    });
    (extra.history ? extra.history.entries : []).forEach(function (entry, index) {
      chips.push(chip("h" + index, historyLabel(entry), null, function () {
        saveExtra({ history: Object.assign({}, extra.history, {
          entries: extra.history.entries.filter(function (other) { return other !== entry; })
        }) });
      }));
    });
    badges.forEach(function (badge) {
      chips.push(chip("b" + badge.id, badge.description || badge.id, CDN + "badge-icons/" + badge.icon + ".png", function () {
        saveBadges(badges.filter(function (other) { return other !== badge; }));
      }));
    });
    connections.forEach(function (entry) {
      var label = PLATFORMS[entry.type] + ": " + entry.name + (entry.verified ? " ✓" : "");
      chips.push(chip("c" + entry.type + entry.name, label, null, function () {
        saveConnections(connections.filter(function (other) { return other !== entry; }));
      }));
    });

    var accounts = slots(), at = slotIndex(accounts.length), many = accounts.length > 1;
    var myId = validId(storage.realId);
    var idWrong = !myId;
    // Andere Tabs mit derselben echten ID. Kein Fehler: Es gilt einfach der offene Tab.
    var sameId = myId ? accounts.map(function (config, index) {
      return index !== at && validId(config.realId) === myId ? index + 1 : 0;
    }).filter(Boolean) : [];
    var dateWrong = storage.fakeDate && parseDate(storage.fakeDate) === null;
    var missing = Object.keys(status).filter(function (key) { return !status[key]; });

    return h(
      RN.ScrollView,
      // "always": Ein Tipp wechselt sofort, auch wenn gerade die Tastatur offen ist.
      { contentContainerStyle: { padding: 12, paddingBottom: 60 }, keyboardShouldPersistTaps: "always" },
      // Ganz oben und immer drueckbar, egal was in den Feldern steht.
      card([
        row(accounts.map(function (config, index) {
          var name = String(config.fakeName || "").trim();
          var label = "Account " + (index + 1) + (name ? ": " + name : validId(config.realId) ? "" : " (leer)");
          return button(label, switching(function () { if (index !== at) selectSlot(index); }), index === at);
        }).concat([button("+ Account hinzufügen", switching(addSlot))]))
      ]),
      card([
        title(many ? "Account " + (at + 1) : "Profil kopieren"),
        text("User-ID zum Kopieren: Profil der Person öffnen, auch Board und Wunschliste kurz antippen. Dann ihre User-ID kopieren und hier einfügen."),
        field(storage.copyFrom, "User-ID der Person", function (value) { storage.copyFrom = value; }),
        text("Darunter deine echte User-ID. Dieser Account sieht dann so aus."),
        setting("realId", "17 bis 20 Ziffern"),
        idWrong ? text("Noch keine echte User-ID: Dieser Account ändert noch nichts. Wechseln geht trotzdem jederzeit oben.") : null,
        sameId.length ? text("Account " + sameId.join(", ") + " hat dieselbe echte ID. Kein Problem: Es gilt immer der Tab, den du gerade offen hast.") : null,
        button("Alles kopieren", copy(), true, true),
        row([button("Nur Banner", copy("banner")), button("Nur Abzeichen", copy("badges")), button("Nur Aktivität", copy("activity"))]),
        note ? text(note, "#ffffff") : null,
        text("Alles kopieren ersetzt den bisherigen Look dieses Accounts und auch seine Wunsch-ID."),
        many ? row([
          !sure ? button("Account entfernen", function () { setSure(true); }) : null,
          sure ? button("Ja, Account " + (at + 1) + " entfernen", switching(removeSlot), true) : null
        ]) : null
      ]),

      card([
        title(many ? "Look von Account " + (at + 1) : "Mein Look"),
        text(chips.length ? "Antippen zum Entfernen:" : "Noch leer. Kopiere oben ein Profil oder wähle unten etwas aus."),
        row(chips),
        button("Echtes ausblenden: " + (hide ? "AN" : "AUS"), function () {
          storage.hideReal = hide ? "0" : "1";
          refreshLooks();
        }, hide, true),
        chips.length ? button("Alles entfernen", clearAll) : null
      ]),

      section("me", "Name, Datum und ID", function () {
        return [
          text("Anzeigename (leer = nicht ändern)"), setting("fakeName", "Cooler Name"),
          text("Username (leer = nicht ändern)"), setting("fakeUsername", "cooler_name"),
          text("Join-Datum (leer = nicht ändern)"), setting("fakeDate", "Nov 1, 2008"),
          dateWrong ? text("Datum nicht erkannt. Beispiel: Nov 1, 2008", "#f23f43") : null,
          text("Pronomen (leer = nicht ändern)"), lookField("pronouns", "er/ihm"),
          text("Bio (leer = nicht ändern)"), lookField("bio", "Über mich"),
          text("Wunsch-ID beim Kopieren"), setting("fakeId", DEFAULT_ID)
        ];
      }),

      section("shop", "Aus dem Shop wählen", function () {
        var matches = (catalog || []).filter(function (item) {
          return item.kind === kind && item.name.toLowerCase().indexOf(search.trim().toLowerCase()) >= 0;
        });
        var selected = look[kind] && look[kind].skuId;
        return [
          row(Object.keys(KINDS).map(function (key) {
            return button(KINDS[key], function () { setKind(key); setCount(30); }, key === kind);
          })),
          catalog ? field(search, "Suchen ...", function (value) { setSearch(value); setCount(30); })
            : button("Auswahl laden", function () {
              Promise.resolve().then(loadCatalog).then(setCatalog).catch(function () {
                setNote("Shop konnte nicht geladen werden.");
              });
            }, true, true),
          row(matches.slice(0, count).map(function (item) {
            return h(RN.TouchableOpacity, {
              key: item.value.skuId,
              onPress: function () {
                var change = {};
                change[kind] = item.value;
                saveLook(change);
              },
              style: {
                width: kind === "plate" ? "47%" : "30%", margin: "1.5%", padding: 6, borderRadius: 8,
                borderWidth: 2, borderColor: item.value.skuId === selected ? "#5865f2" : "#4e5058"
              }
            },
              h(RN.Image, { source: { uri: item.image }, resizeMode: "contain", style: { height: kind === "plate" ? 40 : 80 } }),
              h(RN.Text, { numberOfLines: 1, style: { color: "#949ba4", fontSize: 12 } }, item.name));
          })),
          matches.length > count ? button("Mehr anzeigen", function () { setCount(count + 30); }) : null
        ];
      }),

      section("paint", "Farben, Banner und Profilbild", function () {
        return [
          text("Profilbild-Link (https)"), lookField("avatar", "https://..."),
          text("Zwei Profilfarben"),
          field(storage.colors, "#5865F2 #EB459E", function (value) {
            storage.colors = value;
            saveLook({ colors: parseColors(value), accent: null });
          }),
          text("Banner-Link (https)"),
          field(storage.banner, "https://...", function (value) {
            storage.banner = value;
            saveLook({ banner: value.trim() || null });
          })
        ];
      }),

      section("time", "Nachrichten-Datum" + (shiftLabel() ? ": " + shiftLabel() : ""), function () {
        return [
          text("Zahl allein = Wochen, mit t = Tage. Leer = echtes Datum."),
          field(storage.shiftWeeks, "10   oder   3t", function (value) {
            storage.shiftWeeks = value;
            redrawMessages();
          }),
          storage.shiftWeeks && !parseShift(storage.shiftWeeks) ? text("Nicht erkannt. Beispiele: 10, 7, 1,5 oder 3t", "#f23f43") : null,
          button(storage.shiftAll === "1" ? "Gilt für: alle Nachrichten" : "Gilt für: nur meine Nachrichten", function () {
            storage.shiftAll = storage.shiftAll === "1" ? "0" : "1";
            redrawMessages();
          }, storage.shiftAll === "1"),
          text("Gilt auch für die Zeit neben jedem Chat in der Liste. Nur auf deinem Handy. Öffne den Chat danach neu.")
        ];
      }),

      section("connect", "Verbindung hinzufügen", function () {
        return [
          row(Object.keys(PLATFORMS).map(function (key) {
            return button(PLATFORMS[key], function () { setType(key); }, key === type);
          })),
          field(name, "Name bei " + PLATFORMS[type], setName),
          row([
            button(verified ? "Mit Haken ✓" : "Ohne Haken", function () { setVerified(!verified); }, verified),
            button("Hinzufügen", function () {
              if (!name.trim()) return;
              saveConnections(cleanConnections(connections.concat([{ type: type, name: name.trim(), verified: verified }])));
              setName("");
            }, true)
          ])
        ];
      }),

      section("debug", missing.length ? "Diagnose: " + missing.length + " Problem" + (missing.length > 1 ? "e" : "") : "Diagnose: alles OK", function () {
        return [text(Object.keys(status).map(function (key) {
          return (status[key] ? "OK: " : "FEHLT: ") + key;
        }).join("\n") + (chatFields ? "\nChat-Felder: " + chatFields : "") +
          "\nAccounts: " + accounts.length + ", gewählt " + (at + 1) + ", aktiv " + Object.keys(mine).length +
          "\nFarben: " + colorInfo() + (storage.colorSource ? "\nVerlauf der Person: " + storage.colorSource : "") +
          "\nGespeicherter Verlauf: " + savedColors(look) + "\nProfil-Verlauf: " + hits(themeHits) + "\nNachrichten-Datum: " + hits(timeHits) + "\nServer-Tag: " + tagInfo() + "\nBanner: " + hits(bannerHits) + "\nProfilbild: " + hits(avatarHits) +
          "\nGewählt: " + (Object.keys(look).join(", ") || "nichts") + "\nVersion: " + VERSION)];
      })
    );
  }

  return {
    onLoad: function () {
      // Nur fuer Account 0 und die gemeinsamen Schluessel. Andere Accounts kommen mit leeren
      // Feldern aus, das spart Schreibvorgaenge.
      if (typeof root.fakeId !== "string") root.fakeId = DEFAULT_ID;
      SLOT_KEYS.concat(["shiftWeeks", "shiftAll"]).forEach(function (key) {
        if (typeof root[key] !== "string") root[key] = "";
      });
      // Frueher gab es den Schalter getrennt fuer Abzeichen und Verbindungen.
      if (!root.hideReal) {
        root.hideReal = parse(root.badges).hide || parse(root.connections).hide ? "1" : "0";
      }
      migrateSlots();
      patchAll();
      refresh();
    },
    onUnload: function () {
      unpatches.forEach(function (unpatch) { unpatch(); });
      unpatches = [];
      displayPatched = null;
      restore();
      mine = Object.create(null);
      undress();
      looks = {};
      copies = new WeakMap();
      try { userStore().emitChange(); } catch (e) {}
    },
    settings: Settings
  };
})()
