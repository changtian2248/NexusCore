/**
 * 官方 UI 包 SDK 源码（docs/UI_PACK_SPEC.md §5/§6，Protocol v1）。
 * 纯原生浏览器 JS（ES2017），无依赖、无 TypeScript 语法；不引用任何 Node/宿主对象。
 * 由 GET /api/v1/ui-packs/_sdk/nexus-ui.js 原样提供。
 */
export const NEXUS_UI_SDK_SOURCE = `/* NexusCore UI pack SDK. Packs get per-capability READ-ONLY access:
 * request() only passes GETs your manifest declared and the user confirmed.
 * Writes, backups, memory text, credentials, approvals and installs are
 * closed to packs no matter what you declare; out-of-scope calls are refused
 * by the host bridge and again by the server, and they land in the audit.
 * post()/patch()/delete() stay for protocol compatibility but the bridge
 * will refuse them. See docs/UI_PACK_SPEC.md. */
(function () {
  "use strict";

  if (typeof window === "undefined") return;
  if (window.NexusUI) return;

  var PROTOCOL = 1;
  var VERSION = "0.1.0";
  var pendingRpc = {};
  var pendingStorage = {};
  var seq = 0;
  var context = null;
  var outbox = [];
  var themeCallbacks = [];
  var motionCallbacks = [];
  var localeCallbacks = [];
  var deactivateCallbacks = [];
  var handlers = [];
  var initSettled = false;
  var initResolve = null;
  var initReject = null;
  var initTimer = null;
  var helloTimers = [];

  class NexusUIError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "NexusUIError";
      this.code = code;
    }
  }

  var readyPromise = new Promise(function (resolve, reject) {
    initResolve = resolve;
    initReject = reject;
  });
  // 避免未调用 ready() 时因握手超时触发 unhandledrejection；调用方 await 仍会收到拒绝。
  readyPromise.catch(function () {});

  initTimer = setTimeout(function () {
    if (initSettled) return;
    initSettled = true;
    var err = new NexusUIError("NXC-UI_PACK-HOST_TIMEOUT", "宿主握手超时（15 秒内未收到 nexus:init）");
    initReject(err);
    rejectPending(pendingRpc, err.code, err.message);
    rejectPending(pendingStorage, err.code, err.message);
  }, 15000);

  function post(msg) {
    msg.source = "nexus-pack";
    window.parent.postMessage(msg, "*");
  }

  function send(msg) {
    if (context === null && msg.type !== "nexus:hello") {
      outbox.push(msg);
      return;
    }
    post(msg);
  }

  function flushOutbox() {
    if (outbox.length === 0) return;
    var queued = outbox;
    outbox = [];
    for (var i = 0; i < queued.length; i++) post(queued[i]);
  }

  function currentChannels() {
    var seen = {};
    var list = [];
    for (var i = 0; i < handlers.length; i++) {
      var channels = handlers[i].channels;
      for (var j = 0; j < channels.length; j++) {
        var channel = channels[j];
        if (!seen[channel]) {
          seen[channel] = true;
          list.push(channel);
        }
      }
    }
    return list;
  }

  function sendSubscribe() {
    send({ type: "nexus:subscribe", channels: currentChannels() });
  }

  function rejectPending(map, code, message) {
    var ids = Object.keys(map);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var item = map[id];
      if (!item) continue;
      delete map[id];
      if (item.timer) clearTimeout(item.timer);
      try {
        item.reject(new NexusUIError(code, message));
      } catch (err) {}
    }
  }

  function clearHelloTimers() {
    for (var i = 0; i < helloTimers.length; i++) clearTimeout(helloTimers[i]);
    helloTimers = [];
  }

  window.addEventListener("message", function (e) {
    if (!e || e.source !== window.parent) return;
    var m = e.data;
    if (!m || typeof m !== "object" || m.source !== "nexus-host") return;

    switch (m.type) {
      case "nexus:init": {
        context = m.context;
        clearTimeout(initTimer);
        clearHelloTimers();
        flushOutbox();
        if (handlers.length) sendSubscribe();
        if (!initSettled) {
          initSettled = true;
          initResolve(context);
        }
        break;
      }
      case "nexus:rpc:result": {
        var rpc = pendingRpc[m.id];
        if (!rpc) break;
        delete pendingRpc[m.id];
        if (rpc.timer) clearTimeout(rpc.timer);
        if (m.ok === true) {
          rpc.resolve({ status: m.status, body: m.body });
        } else {
          var rerr = m.error || {};
          rpc.reject(
            new NexusUIError(rerr.code || "NXC-UI_PACK-BRIDGE_REJECTED", rerr.message || "请求被宿主拒绝")
          );
        }
        break;
      }
      case "nexus:storage:result": {
        var item = pendingStorage[m.id];
        if (!item) break;
        delete pendingStorage[m.id];
        if (item.timer) clearTimeout(item.timer);
        if (m.ok === true) {
          item.resolve(m.value);
        } else {
          var serr = m.error || {};
          item.reject(new NexusUIError(serr.code || "NXC-UI_PACK-STORAGE", serr.message || "存储操作失败"));
        }
        break;
      }
      case "nexus:event": {
        var snapshot = handlers.slice();
        for (var i = 0; i < snapshot.length; i++) {
          var entry = snapshot[i];
          var matched = false;
          for (var j = 0; j < entry.channels.length; j++) {
            if (entry.channels[j] === m.channel) {
              matched = true;
              break;
            }
          }
          if (!matched) continue;
          try {
            entry.handler({ channel: m.channel, event: m.event });
          } catch (err) {}
        }
        break;
      }
      case "nexus:theme": {
        if (context && context.host) {
          context.host.theme = m.theme;
          if (typeof m.soundEnabled === "boolean") context.host.soundEnabled = m.soundEnabled;
          if (typeof m.reduceMotion === "boolean") context.host.reduceMotion = m.reduceMotion;
          if (typeof m.motionIntensity === "number") context.host.motionIntensity = m.motionIntensity;
          if (m.tokens !== undefined) context.host.themeTokens = m.tokens;
        }
        for (var ti = 0; ti < themeCallbacks.length; ti++) {
          try {
            themeCallbacks[ti](m.theme, m.tokens);
          } catch (err) {}
        }
        break;
      }
      case "nexus:motion": {
        if (context && context.host) {
          context.host.reduceMotion = m.reduceMotion;
          context.host.motionIntensity = m.motionIntensity;
          if (typeof m.meteors === "boolean") context.host.meteors = m.meteors;
          if (typeof m.powerSaver === "boolean") context.host.powerSaver = m.powerSaver;
        }
        for (var mi = 0; mi < motionCallbacks.length; mi++) {
          try { motionCallbacks[mi]({ reduceMotion: m.reduceMotion, motionIntensity: m.motionIntensity,
            powerSaver: context && context.host.powerSaver, meteors: context && context.host.meteors }); } catch (err) {}
        }
        break;
      }
      case "nexus:locale": {
        if (context && context.host) context.host.locale = m.locale;
        for (var li = 0; li < localeCallbacks.length; li++) {
          try {
            localeCallbacks[li](m.locale);
          } catch (err) {}
        }
        break;
      }
      case "nexus:pack-reload":
      case "nexus:deactivate": {
        for (var di = 0; di < deactivateCallbacks.length; di++) {
          try {
            deactivateCallbacks[di](m);
          } catch (err) {}
        }
        rejectPending(pendingRpc, "NXC-UI_PACK-DISCONNECTED", "UI 包已停用或重载，请求已取消");
        rejectPending(pendingStorage, "NXC-UI_PACK-DISCONNECTED", "UI 包已停用或重载，存储请求已取消");
        break;
      }
      default:
        break;
    }
  });

  function request(method, path, options) {
    if (typeof method !== "string" || method === "") {
      throw new TypeError("method 必须是非空字符串");
    }
    if (typeof path !== "string" || path === "") {
      throw new TypeError("path 必须是非空字符串");
    }
    var opt = options || {};
    var id = "r" + (++seq) + "." + Date.now();
    var timeoutMs = opt.timeoutMs || 60000;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        if (!pendingRpc[id]) return;
        delete pendingRpc[id];
        reject(new NexusUIError("NXC-UI_PACK-TIMEOUT", "请求超时（" + timeoutMs + "ms）"));
      }, timeoutMs);
      pendingRpc[id] = { resolve: resolve, reject: reject, timer: timer };
      send({
        type: "nexus:rpc",
        id: id,
        method: method,
        path: path,
        body: opt.body,
        headers: opt.headers
      });
    });
  }

  function buildOptions(body, options) {
    var opts = {};
    if (options) {
      if (options.headers !== undefined) opts.headers = options.headers;
      if (options.timeoutMs !== undefined) opts.timeoutMs = options.timeoutMs;
      if (options.body !== undefined) opts.body = options.body;
    }
    if (opts.body === undefined && body !== undefined) opts.body = body;
    return opts;
  }

  function get(path, options) {
    return request("GET", path, options);
  }

  function postRequest(path, body, options) {
    return request("POST", path, buildOptions(body, options));
  }

  function patch(path, body, options) {
    return request("PATCH", path, buildOptions(body, options));
  }

  function put(path, body, options) {
    return request("PUT", path, buildOptions(body, options));
  }

  function del(path, options) {
    return request("DELETE", path, options);
  }

  function subscribe(channels, handler) {
    if (!Array.isArray(channels)) throw new TypeError("channels 必须是数组");
    if (typeof handler !== "function") throw new TypeError("handler 必须是函数");
    var entry = { channels: channels.slice(), handler: handler };
    handlers.push(entry);
    sendSubscribe();
    return function unsubscribe() {
      var idx = handlers.indexOf(entry);
      if (idx === -1) return;
      handlers.splice(idx, 1);
      sendSubscribe();
    };
  }

  var events = {
    subscribe: subscribe,
    on: function (channel, handler) {
      return subscribe([channel], handler);
    }
  };

  function storageRequest(op, key, value) {
    return new Promise(function (resolve, reject) {
      var id = "s" + (++seq) + "." + Date.now();
      var timer = setTimeout(function () {
        if (!pendingStorage[id]) return;
        delete pendingStorage[id];
        reject(new NexusUIError("NXC-UI_PACK-TIMEOUT", "存储操作超时（60000ms）"));
      }, 60000);
      pendingStorage[id] = { resolve: resolve, reject: reject, timer: timer };
      var msg = { type: "nexus:storage", id: id, op: op };
      if (key !== undefined) msg.key = key;
      if (op === "set") msg.value = value;
      send(msg);
    });
  }

  function assertStorageKey(key) {
    if (typeof key !== "string" || key === "") {
      throw new TypeError("storage key 必须是非空字符串");
    }
  }

  var storage = {
    get: function (key, fallback) {
      assertStorageKey(key);
      return storageRequest("get", key).then(function (value) {
        return value === undefined ? fallback : value;
      });
    },
    set: function (key, value) {
      assertStorageKey(key);
      var serialized;
      try {
        serialized = JSON.stringify(value);
      } catch (err) {
        return Promise.reject(new TypeError("storage value 必须可 JSON 序列化"));
      }
      if (serialized === undefined) {
        return Promise.reject(new TypeError("storage value 必须可 JSON 序列化"));
      }
      return storageRequest("set", key, value).then(function () {});
    },
    remove: function (key) {
      assertStorageKey(key);
      return storageRequest("remove", key).then(function () {});
    },
    clear: function () {
      return storageRequest("clear").then(function () {});
    }
  };

  function markReady(meta) {
    var msg = { type: "nexus:ready" };
    if (meta && meta.title) msg.app = { title: String(meta.title) };
    send(msg);
  }

  function getContext() {
    return context;
  }

  function ready() {
    return readyPromise;
  }

  function openManager() {
    send({ type: "nexus:open-manager" });
  }

  function reload() {
    send({ type: "nexus:reload" });
  }

  function setTitle(title) {
    send({ type: "nexus:set-title", title: String(title) });
  }

  function playSound(key) {
    if (["boot", "click", "hover", "notify", "success", "error", "tab-switch"].indexOf(key) < 0) return;
    try { send({ type: "nexus:play-sound", key: key }); } catch (err) {}
  }

  function notify(title, body) {
    var msg = { type: "nexus:notify", title: String(title) };
    if (body !== undefined) msg.body = String(body);
    send(msg);
  }

  function openExternal(url) {
    send({ type: "nexus:open-external", url: String(url) });
  }

  function log(level) {
    var parts = [];
    for (var i = 1; i < arguments.length; i++) {
      var arg = arguments[i];
      if (typeof arg === "string") {
        parts.push(arg);
      } else {
        var text;
        try {
          text = JSON.stringify(arg);
        } catch (err) {
          text = undefined;
        }
        parts.push(text === undefined ? String(arg) : text);
      }
    }
    send({ type: "nexus:log", level: String(level), message: parts.join(" ").slice(0, 2000) });
  }

  function addCallback(list, cb) {
    if (typeof cb !== "function") throw new TypeError("回调必须是函数");
    list.push(cb);
    return function removeCallback() {
      var idx = list.indexOf(cb);
      if (idx !== -1) list.splice(idx, 1);
    };
  }

  function onTheme(cb) {
    return addCallback(themeCallbacks, cb);
  }

  function onLocale(cb) {
    return addCallback(localeCallbacks, cb);
  }

  function onDeactivate(cb) {
    return addCallback(deactivateCallbacks, cb);
  }

  window.NexusUI = {
    protocol: PROTOCOL,
    version: VERSION,
    NexusUIError: NexusUIError,
    ready: ready,
    markReady: markReady,
    getContext: getContext,
    request: request,
    get: get,
    post: postRequest,
    patch: patch,
    put: put,
    del: del,
    events: events,
    storage: storage,
    openManager: openManager,
    reload: reload,
    setTitle: setTitle,
    notify: notify,
    playSound: playSound,
    openExternal: openExternal,
    log: log,
    onTheme: onTheme,
    onMotion: function (cb) { return addCallback(motionCallbacks, cb); },
    onLocale: onLocale,
    onDeactivate: onDeactivate
  };

  function sendHello() {
    post({ type: "nexus:hello", protocol: PROTOCOL });
  }

  // 脚本执行即发 hello；若宿主尚未挂载监听，按 300ms/1000ms/2500ms 补发，直到收到 init。
  sendHello();
  (function scheduleHelloRetries() {
    var delays = [300, 1000, 2500];
    for (var i = 0; i < delays.length; i++) {
      (function (delay) {
        helloTimers.push(
          setTimeout(function () {
            if (context === null) sendHello();
          }, delay)
        );
      })(delays[i]);
    }
  })();
})();
`;
