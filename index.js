(function () {
  // Der Loader fuehrt "return <diese Datei>" aus: Die Datei muss deshalb direkt
  // mit dem Ausdruck beginnen und darf nicht mit einem Semikolon enden.
  var DEFAULT_ID = "1234";
  var metro = vendetta.metro;
  var patcher = vendetta.patcher;
  var React = metro.common.React;
  var RN = metro.common.ReactNative;
  var storage = vendetta.plugin.storage;

  var unpatches = [];
  var status = {};
  // Zwischenspeicher: getUser wird extrem oft aufgerufen.
  var wanted = { globalName: "", username: "", time: null };
  // Wird nicht erkannt, sondern in den Einstellungen eingetragen.
  var ownId = null;
  var records = [];
  var real = {};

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

  function remember(user) {
    for (var i = 0; i < records.length; i++) if (records[i].user === user) return records[i];
    var entry = { user: user };
    ["globalName", "username"].forEach(function (key) {
      // Discord kopiert Nutzer manchmal samt schon geaendertem Namen.
      var copied = wanted[key] && user[key] === wanted[key] && key in real;
      entry[key] = copied ? real[key] : user[key];
      real[key] = entry[key];
    });
    records.push(entry);
    return entry;
  }

  function rename(user) {
    if (!user || user.id !== ownId) return;
    var entry = remember(user);
    var globalName = wanted.globalName || entry.globalName;
    var username = wanted.username || entry.username;
    if (user.globalName !== globalName) user.globalName = globalName;
    if (user.username !== username) user.username = username;
  }

  function restore() {
    records.forEach(function (entry) {
      entry.user.globalName = entry.globalName;
      entry.user.username = entry.username;
    });
    records = [];
    real = {};
  }

  function refresh() {
    var id = (storage.realId || "").trim();
    id = /^\d{17,20}$/.test(id) ? id : null;
    if (id !== ownId) restore();
    ownId = id;
    wanted.globalName = (storage.fakeName || "").trim();
    wanted.username = (storage.fakeUsername || "").trim();
    wanted.time = parseDate(storage.fakeDate);
    try {
      var store = userStore();
      if (ownId) rename(store.getUser(ownId));
      records.forEach(function (entry) { rename(entry.user); });
      store.emitChange();
    } catch (e) {}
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
        // Nur exakt die eigene ID ersetzen, alles andere normal kopieren.
        if (ownId && args[0] === ownId) args[0] = storage.fakeId || DEFAULT_ID;
      });
    });
    tryPatch("Eigener Nutzer", function () {
      return patcher.after("getCurrentUser", userStore(), function (args, user) {
        rename(user);
      });
    });
    tryPatch("Name überall", function () {
      return patcher.after("getUser", userStore(), function (args, user) {
        rename(user);
      });
    });
    tryPatch("Name auf Servern", function () {
      return patcher.after("getNick", metro.findByStoreName("GuildMemberStore"), function (args, nick) {
        return ownId && args[1] === ownId && wanted.globalName ? wanted.globalName : nick;
      });
    });
    tryPatch("Name im Chat", function () {
      return patcher.after("generate", metro.findByName("RowManager").prototype, function (args, row) {
        var message = row && row.message;
        if (message && ownId && message.authorId === ownId && wanted.globalName) {
          message.username = wanted.globalName;
        }
      });
    });
    tryPatch("Join-Datum", function () {
      return patcher.after("extractTimestamp", metro.findByProps("extractTimestamp"), function (args, time) {
        return ownId && args[0] === ownId && wanted.time !== null ? wanted.time : time;
      });
    });
  }

  function Settings() {
    vendetta.storage.useProxy(storage);
    var h = React.createElement;

    function text(content, color) {
      return h(RN.Text, { style: { color: color || "#949ba4", marginTop: 16, marginBottom: 8 } }, content);
    }
    function input(key, placeholder) {
      return h(RN.TextInput, {
        value: storage[key],
        placeholder: placeholder,
        placeholderTextColor: "#80848e",
        autoCorrect: false,
        autoCapitalize: "none",
        onChangeText: function (value) {
          storage[key] = value;
          refresh();
        },
        style: { color: "#ffffff", backgroundColor: "#1e1f22", borderRadius: 8, padding: 12, fontSize: 16 }
      });
    }
    var idWrong = !/^\d{17,20}$/.test((storage.realId || "").trim());
    var dateWrong = storage.fakeDate && parseDate(storage.fakeDate) === null;

    return h(
      RN.ScrollView,
      { contentContainerStyle: { padding: 16 } },
      text("Deine echte User-ID (Pflicht)"),
      input("realId", "17 bis 20 Ziffern"),
      idWrong ? text("Ohne gültige echte User-ID ändert das Plugin nichts.", "#f23f43") : null,
      text("Wunsch-ID beim Kopieren"),
      input("fakeId", DEFAULT_ID),
      text("Anzeigename (leer = nicht ändern)"),
      input("fakeName", "Cooler Name"),
      text("Username (leer = nicht ändern)"),
      input("fakeUsername", "cooler_name"),
      text("Join-Datum (leer = nicht ändern)"),
      input("fakeDate", "Nov 1, 2008"),
      dateWrong ? text("Datum nicht erkannt. Beispiel: Nov 1, 2008", "#f23f43") : null,
      text(Object.keys(status).map(function (name) {
        return (status[name] ? "OK: " : "FEHLT: ") + name;
      }).join("\n"))
    );
  }

  return {
    onLoad: function () {
      if (typeof storage.fakeId !== "string") storage.fakeId = DEFAULT_ID;
      ["realId", "fakeName", "fakeUsername", "fakeDate"].forEach(function (key) {
        if (typeof storage[key] !== "string") storage[key] = "";
      });
      patchAll();
      refresh();
    },
    onUnload: function () {
      unpatches.forEach(function (unpatch) { unpatch(); });
      unpatches = [];
      restore();
      try { userStore().emitChange(); } catch (e) {}
    },
    settings: Settings
  };
})()
