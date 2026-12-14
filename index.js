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
    refreshLooks();
  }

  // ---- Cosmetics -------------------------------------------------------
  // Aufbau eines Looks: deco, plate, effect (Objekte), colors [a, b], banner (URL).
  var CDN = "https://cdn.discordapp.com/";
  var looks = {};
  var shared = {};
  var changed = [];
  var loaded = false;

  function parse(json) {
    try { return JSON.parse(json) || {}; } catch (e) { return {}; }
  }

  function ownLook() {
    return parse(storage.look);
  }

  /** Die gemeinsame Liste kommt aus dem Netz, deshalb nur bekannte Formen zulassen. */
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
    if (effect) look.effect = effect;
    if (Array.isArray(raw.colors) && raw.colors.length === 2 && raw.colors.every(function (c) {
      return typeof c === "number" && c >= 0 && c <= 0xffffff;
    })) look.colors = raw.colors.slice();
    if (/^https:\/\/\S+$/.test(raw.banner || "")) look.banner = raw.banner;
    return look;
  }

  function set(target, key, value) {
    if (target[key] === value) return;
    changed.push({ target: target, key: key, value: target[key] });
    target[key] = value;
  }

  function dressUser(user) {
    var look = user && looks[user.id];
    if (!look) return;
    if (look.deco) set(user, "avatarDecorationData", look.deco);
    if (look.plate && (!look.collectibles || user.collectibles !== look.collectibles)) {
      look.collectibles = Object.assign({}, user.collectibles, { nameplate: look.plate });
      set(user, "collectibles", look.collectibles);
    }
  }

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

  /** Chat-Zeilen enthalten fertige Links statt Nutzerdaten. */
  function dressRow(message) {
    if (!message) return;
    var fields = Object.keys(message).filter(function (key) { return /avatar|decoration/i.test(key); });
    if (!chatFields && fields.length) chatFields = fields.join(", ");
    var look = looks[message.authorId];
    if (!look || !look.deco) return;
    var links = fields.filter(function (key) {
      return /decoration.*ur[il]$/i.test(key) && (message[key] == null || typeof message[key] === "string");
    });
    if (!links.length) links = ["avatarDecorationURL"];
    links.forEach(function (key) { message[key] = decoUrl(look.deco, message[key]); });
  }

  function dressProfile(userId, profile) {
    var look = profile && looks[userId];
    if (!look) return;
    if (look.colors) {
      set(profile, "themeColors", look.colors);
      set(profile, "accentColor", look.colors[0]);
      // Nur im Profil: Ohne diesen Wert zeichnet Discord keine Profilfarben.
      set(profile, "premiumType", 2);
    }
    if (look.effect) {
      set(profile, "profileEffect", look.effect);
      set(profile, "profileEffectId", look.effect.id || look.effect.skuId);
    }
  }

  function undress() {
    for (var i = changed.length - 1; i >= 0; i--) changed[i].target[changed[i].key] = changed[i].value;
    changed = [];
  }

  function refreshLooks() {
    undress();
    looks = {};
    Object.keys(shared).forEach(function (id) {
      if (/^\d{17,20}$/.test(id)) looks[id] = cleanLook(shared[id]);
    });
    if (ownId) {
      var own = cleanLook(ownLook());
      if (Object.keys(own).length) looks[ownId] = own;
    }
    try {
      var store = userStore();
      Object.keys(looks).forEach(function (id) { dressUser(store.getUser(id)); });
      store.emitChange();
    } catch (e) {}
    try { metro.findByStoreName("UserProfileStore").emitChange(); } catch (e) {}
  }

  function loadShared() {
    if (!vendetta.plugin.id) return;
    fetch(vendetta.plugin.id + "cosmetics.json?t=" + Date.now(), { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : {}; })
      .then(function (list) {
        if (!loaded) return;
        shared = list && typeof list === "object" ? list : {};
        refreshLooks();
      })
      .catch(function () {});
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

  /** Uebernimmt Cosmetics, die Discord von einer anderen Person schon geladen hat. */
  function copyFrom(id) {
    var user = userStore().getUser(id);
    var profile = metro.findByStoreName("UserProfileStore").getUserProfile(id);
    if (!user) return false;
    var plate = user.collectibles && user.collectibles.nameplate;
    var effect = profile && profile.profileEffect;
    var look = cleanLook({
      deco: user.avatarDecorationData, plate: plate, effect: effect,
      colors: profile && profile.themeColors
    });
    if (!Object.keys(look).length) return false;
    saveLook(look);
    return true;
  }

  function sharedJson() {
    var list = Object.assign({}, shared);
    list[ownId] = cleanLook(ownLook());
    return JSON.stringify(list, null, 2);
  }

  function parseColors(text) {
    var found = String(text || "").match(/[0-9a-f]{6}/gi);
    if (!found) return null;
    return [parseInt(found[0], 16), parseInt(found[1] || found[0], 16)];
  }

  function Cosmetics(props) {
    vendetta.storage.useProxy(storage);
    var h = React.createElement;
    var text = props.text, style = props.style;
    var catalogState = React.useState(null), catalog = catalogState[0], setCatalog = catalogState[1];
    var kindState = React.useState("deco"), kind = kindState[0], setKind = kindState[1];
    var searchState = React.useState(""), search = searchState[0], setSearch = searchState[1];
    var countState = React.useState(30), count = countState[0], setCount = countState[1];
    var noteState = React.useState(""), note = noteState[0], setNote = noteState[1];
    var personState = React.useState(""), person = personState[0], setPerson = personState[1];
    var look = ownLook();
    var KINDS = { deco: "Avatar-Rahmen", plate: "Nameplate", effect: "Profileffekt" };

    function button(label, action, on) {
      return h(RN.TouchableOpacity, {
        key: label, onPress: action,
        style: { backgroundColor: on ? "#5865f2" : "#4e5058", borderRadius: 8, padding: 12, marginTop: 8, marginRight: 8 }
      }, h(RN.Text, { style: { color: "#ffffff", fontSize: 15 } }, label));
    }
    function field(value, placeholder, change) {
      return h(RN.TextInput, {
        value: value, placeholder: placeholder, placeholderTextColor: "#80848e",
        autoCorrect: false, autoCapitalize: "none", onChangeText: change, style: style
      });
    }
    function row(children) {
      return h(RN.View, { style: { flexDirection: "row", flexWrap: "wrap" } }, children);
    }

    var matches = (catalog || []).filter(function (item) {
      return item.kind === kind && item.name.toLowerCase().indexOf(search.trim().toLowerCase()) >= 0;
    });
    var selected = look[kind] && look[kind].skuId;

    return h(RN.View, null,
      text("COSMETICS", "#ffffff"),
      row(Object.keys(KINDS).map(function (key) {
        return button(KINDS[key] + (look[key] ? " ✓" : ""), function () { setKind(key); setCount(30); }, key === kind);
      })),
      row([
        catalog ? null : button("Shop-Auswahl laden", function () {
          setNote("Lade ...");
          Promise.resolve().then(loadCatalog).then(function (items) {
            setCatalog(items);
            setNote("");
          }).catch(function () { setNote("Shop konnte nicht geladen werden."); });
        }),
        look[kind] ? button(KINDS[kind] + " entfernen", function () {
          var change = {};
          change[kind] = null;
          saveLook(change);
        }) : null
      ]),
      catalog ? field(search, "Suchen ...", function (value) { setSearch(value); setCount(30); }) : null,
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
      matches.length > count ? button("Mehr anzeigen", function () { setCount(count + 30); }) : null,
      text("Zwei Profilfarben (leer = nicht ändern)"),
      field(storage.colors, "#5865F2 #EB459E", function (value) {
        storage.colors = value;
        saveLook({ colors: parseColors(value) });
      }),
      text("Banner-Link (https, leer = nicht ändern)"),
      field(storage.banner, "https://...", function (value) {
        storage.banner = value;
        saveLook({ banner: value.trim() || null });
      }),
      text("Cosmetics einer anderen Person übernehmen: erst ihr Profil öffnen, dann ihre User-ID eintragen"),
      field(person, "User-ID", setPerson),
      button("Übernehmen", function () {
        var ok = false;
        try { ok = copyFrom(person.trim()); } catch (e) {}
        setNote(ok ? "Übernommen." : "Nichts gefunden. Öffne zuerst das Profil der Person.");
      }),
      text("Damit andere mit diesem Plugin deinen Look sehen: kopieren und in cosmetics.json auf GitHub einfügen"),
      button("Für andere kopieren", function () {
        if (!ownId) return setNote("Trage zuerst deine echte User-ID ein.");
        metro.common.clipboard.setString(sharedJson());
        setNote("Kopiert.");
      }),
      note ? text(note, "#ffffff") : null
    );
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
    tryPatch("Profil-Cosmetics", function () {
      return patcher.after("getUserProfile", metro.findByStoreName("UserProfileStore"), function (args, profile) {
        dressProfile(args[0], profile);
      });
    });
    tryPatch("Server-Profil-Cosmetics", function () {
      return patcher.after("getGuildMemberProfile", metro.findByStoreName("UserProfileStore"), function (args, profile) {
        dressProfile(args[0], profile);
      });
    });
    tryPatch("Banner", function () {
      return patcher.after("getUserBannerURL", metro.findByProps("getUserBannerURL"), function (args, url) {
        var look = args[0] && looks[args[0].id];
        return look && look.banner ? look.banner : url;
      });
    });
    tryPatch("Name überall", function () {
      return patcher.after("getUser", userStore(), function (args, user) {
        rename(user);
        dressUser(user);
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
      h(Cosmetics, {
        text: text,
        style: { color: "#ffffff", backgroundColor: "#1e1f22", borderRadius: 8, padding: 12, fontSize: 16, marginTop: 8 }
      }),
      text(Object.keys(status).map(function (name) {
        return (status[name] ? "OK: " : "FEHLT: ") + name;
      }).join("\n") + (chatFields ? "\nChat-Felder: " + chatFields : ""))
    );
  }

  return {
    onLoad: function () {
      if (typeof storage.fakeId !== "string") storage.fakeId = DEFAULT_ID;
      ["realId", "fakeName", "fakeUsername", "fakeDate", "look", "colors", "banner"].forEach(function (key) {
        if (typeof storage[key] !== "string") storage[key] = "";
      });
      loaded = true;
      patchAll();
      refresh();
      loadShared();
    },
    onUnload: function () {
      loaded = false;
      unpatches.forEach(function (unpatch) { unpatch(); });
      unpatches = [];
      restore();
      undress();
      looks = {};
      try { userStore().emitChange(); } catch (e) {}
    },
    settings: Settings
  };
})()
