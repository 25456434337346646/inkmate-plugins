/* global window, Application, wps */
// WPS Office JS Add-in 入口脚本：复用与 Microsoft Word 完全一致的 Taskpane Web UI。

(function initInkmateWpsAddon(globalScope) {
  var TASKPANE_STORAGE_KEY = "inkmate_office_addin_taskpane_id";
  var TASKPANE_TAB_KEY = "inkmate_office_addin_requested_tab";

  function getWpsApp() {
    if (globalScope.wps && typeof globalScope.wps.WpsApplication === "function") {
      try {
        var app = globalScope.wps.WpsApplication();
        if (app) return app;
      } catch (_err) {
        // ignore
      }
    }
    return globalScope.Application || (globalScope.wps && globalScope.wps.Application) || null;
  }

  function resolveTaskpaneUrl(tab) {
    var baseHref = (globalScope.location && globalScope.location.href) || "http://127.0.0.1:38443/wps-addon/index.html";
    var url = new URL("../taskpane/index.html", baseHref);
    url.searchParams.set("host", "wps");
    if (tab) {
      url.searchParams.set("tab", tab);
    }
    return url.toString();
  }

  function getPluginStorage(app) {
    if (app && app.PluginStorage) return app.PluginStorage;
    if (globalScope.wps && globalScope.wps.PluginStorage) return globalScope.wps.PluginStorage;
    return null;
  }

  function openOrFocusTaskpane(tab) {
    var app = getWpsApp();
    if (!app || typeof app.CreateTaskPane !== "function") {
      return null;
    }

    var storage = getPluginStorage(app);
    var targetUrl = resolveTaskpaneUrl(tab || "search");
    var existingId = storage && typeof storage.getItem === "function" ? storage.getItem(TASKPANE_STORAGE_KEY) : null;
    var pane = null;

    if (existingId && typeof app.GetTaskPane === "function") {
      try {
        pane = app.GetTaskPane(existingId);
      } catch (_err) {
        pane = null;
      }
    }

    if (storage && typeof storage.setItem === "function" && tab) {
      storage.setItem(TASKPANE_TAB_KEY, tab);
    }

    if (!pane) {
      pane = app.CreateTaskPane(targetUrl);
      if (pane && storage && typeof storage.setItem === "function" && pane.ID) {
        storage.setItem(TASKPANE_STORAGE_KEY, String(pane.ID));
      }
    } else {
      try {
        if (typeof pane.Navigate === "function") {
          pane.Navigate(targetUrl);
        }
      } catch (_err) {
        // 某些 WPS 版本无需重新 Navigate，直接显示即可
      }
    }

    if (pane) {
      try {
        var rightDock =
          (app.Enum && app.Enum.msoCTPDockPositionRight) ||
          (globalScope.wps && globalScope.wps.Enum && globalScope.wps.Enum.msoCTPDockPositionRight) ||
          2;
        pane.DockPosition = rightDock;
        pane.Width = 380;
        pane.Visible = true;
      } catch (_err) {
        pane.Visible = true;
      }
    }
    return pane;
  }

  function OnAddinLoad(ribbonUI) {
    var app = getWpsApp();
    if (app) {
      app.ribbonUI = ribbonUI;
    }
    return true;
  }

  function OnOpenTaskpane() {
    openOrFocusTaskpane("search");
  }

  function OnReverseImport() {
    openOrFocusTaskpane("reverse");
  }

  function OnOpenSettings() {
    openOrFocusTaskpane("connect");
  }

  function GetImage(control) {
    var id = control && control.Id ? String(control.Id) : "";
    if (id === "btnInkmateSettings") {
      return "assets/icon-32.png";
    }
    return "assets/icon-32.png";
  }

  function GetEnabled() {
    return true;
  }

  function GetVisible() {
    return true;
  }

  globalScope.OnAddinLoad = OnAddinLoad;
  globalScope.OnOpenTaskpane = OnOpenTaskpane;
  globalScope.OnReverseImport = OnReverseImport;
  globalScope.OnOpenSettings = OnOpenSettings;
  globalScope.GetImage = GetImage;
  globalScope.GetEnabled = GetEnabled;
  globalScope.GetVisible = GetVisible;
  globalScope.InkmateWpsAddon = {
    resolveTaskpaneUrl: resolveTaskpaneUrl,
    openOrFocusTaskpane: openOrFocusTaskpane,
  };
})(typeof window !== "undefined" ? window : globalThis);
