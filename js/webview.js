const path = require("path");
const axios = require("axios");
const https = require("https");
const hardware = require("./hardware");
const integration = require("./integration");
const {
  app,
  nativeTheme,
  globalShortcut,
  ipcMain,
  dialog,
  screen,
  session,
  BaseWindow,
  WebContentsView,
} = require("electron");

// Freeze diagnostics (render/network/input watchdogs, stall recovery, extra logging, TOUCHKIO_* env vars)
// only run when started from source, never in a packaged (release) build
const DIAGNOSTICS = !app.isPackaged;

global.WEBVIEW = global.WEBVIEW || {
  initialized: false,
  tracker: {
    display: {
      on: null,
      off: null,
    },
    pointer: {
      position: {},
      time: new Date(),
    },
    window: {
      status: null,
    },
    view: {
      idle: null,
      timer: null,
      shown: null,
    },
    watchdog: {
      running: false,
      stalled: false,
      checked: 0,
      timers: [],
    },
    header: {
      enabled: null,
    },
    pager: {
      enabled: null,
    },
    widget: {
      enabled: null,
      focused: null,
    },
    navigation: {
      enabled: null,
    },
    screenshot: {
      data: null,
      changed: null,
      capturing: null,
    },
  },
};

/**
 * Initializes the webview with the provided arguments.
 *
 * @returns {Promise<boolean>} True if the initialization was successful.
 */
const init = async () => {
  if (ARGS.web_url.length === 0) {
    console.error("Please provide the '--web-url' parameter");
    return app.quit();
  }
  if (ARGS.web_url.some((url) => !/^https?:\/\//.test(url))) {
    console.error("Please provide the '--web-url' parameter with http(s)");
    return app.quit();
  }

  // Clear cache or full session (diagnostics: TOUCHKIO_KEEP_CACHE=1 keeps cache and service workers)
  if (!(DIAGNOSTICS && process.env.TOUCHKIO_KEEP_CACHE) || ARGS.app_reset.includes("session")) {
    await clearData({ cache: true, session: ARGS.app_reset.includes("session") });
  }

  // Parse arguments
  const debug = "app_debug" in ARGS;
  const widget = ARGS.web_widget !== "false";
  const pager = ARGS.web_pager !== "false";
  const zoom = (parseFloat(ARGS.web_zoom) || 1.25) * 100;
  const theme = ["light", "dark"].find((v) => v === ARGS.web_theme) || "dark";
  const kiosk = ["framed", "fullscreen", "maximized", "minimized"].find((v) => v === ARGS.app_kiosk) || "fullscreen";
  const urls = [loaderHtml(theme), ...ARGS.web_url];

  // Init global views
  WEBVIEW.views = [];
  WEBVIEW.viewUrls = urls;
  WEBVIEW.viewActive = 0;

  // Init global controls
  WEBVIEW.tracker.header.enabled = !debug;
  WEBVIEW.tracker.pager.enabled = pager;
  WEBVIEW.tracker.widget.enabled = widget;
  WEBVIEW.tracker.navigation.enabled = widget;

  // Init global display
  const display = screen.getPrimaryDisplay();
  WEBVIEW.display = display ? display.workAreaSize : {};
  if (!WEBVIEW.display.width || !WEBVIEW.display.height) {
    WEBVIEW.display = { width: 800, height: 600 };
  }

  // Init global theme manager
  WEBVIEW.theme = {
    set: function (value) {
      const theme = value.toLowerCase();
      nativeTheme.themeSource = theme;
      if (typeof this.callback === "function") this.callback();
    },
    get: function () {
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    },
    toggle: function () {
      this.set(nativeTheme.shouldUseDarkColors ? "light" : "dark");
    },
    reset: function () {
      this.set(this.default);
    },
    store: function () {
      cookieStore("web-theme", this.get());
    },
    init: function (value, callback) {
      this.callback = callback;
      this.default = value;
      this.reset();
    },
  };

  // Init global zoom manager
  WEBVIEW.zoom = {
    set: function (value) {
      const zoom = Math.max(0.25, Math.min(4.0, value / 100.0));
      WEBVIEW.views[WEBVIEW.viewActive].webContents.setZoomFactor(zoom);
      if (typeof this.callback === "function") this.callback();
    },
    get: function () {
      const zoom = WEBVIEW.views[WEBVIEW.viewActive].webContents.getZoomFactor();
      return Math.round(zoom * 100.0);
    },
    minus: function () {
      this.set(Math.floor((this.get() - 1) / 10) * 10);
    },
    plus: function () {
      this.set(Math.ceil((this.get() + 1) / 10) * 10);
    },
    reset: function () {
      this.set(this.default);
    },
    store: function () {
      cookieStore("web-zoom", this.get());
    },
    init: function (value, callback) {
      this.callback = callback;
      this.default = value;
      this.reset();
    },
  };

  // Init root window
  WEBVIEW.window = new BaseWindow({
    title: APP.title,
    icon: APP.icon,
    hasShadow: false,
    autoHideMenuBar: true,
    frame: !WEBVIEW.tracker.header.enabled,
    width: Math.floor(WEBVIEW.display.width * 0.85),
    height: Math.floor(WEBVIEW.display.height * 0.75),
    minWidth: 188,
    minHeight: 188,
  });

  // Init global webview
  WEBVIEW.viewUrls.forEach((url, i) => {
    const view = new WebContentsView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
      },
    });
    view.setVisible(i === 0);
    view.setBackgroundColor("#FFFFFFFF");
    WEBVIEW.window.contentView.addChildView(view);
    WEBVIEW.views.push(view);
    onlineStatus(url).then(() => {
      view.webContents.loadURL(url);
    });
  });

  // Init global pager
  WEBVIEW.pager = new WebContentsView({
    transparent: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  WEBVIEW.pager.setBackgroundColor("#00000000");
  WEBVIEW.window.contentView.addChildView(WEBVIEW.pager);
  WEBVIEW.pager.webContents.loadFile(path.join(APP.path, "html", "pager.html"));

  // Init global widget
  WEBVIEW.widget = new WebContentsView({
    transparent: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  WEBVIEW.widget.setBackgroundColor("#00000000");
  WEBVIEW.window.contentView.addChildView(WEBVIEW.widget);
  WEBVIEW.widget.webContents.loadFile(path.join(APP.path, "html", "widget.html"));

  // Init global header
  WEBVIEW.header = new WebContentsView({
    transparent: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  WEBVIEW.header.setBackgroundColor("#00000000");
  WEBVIEW.window.contentView.addChildView(WEBVIEW.header);
  WEBVIEW.header.webContents.loadFile(path.join(APP.path, "html", "header.html"));

  // Init global navigation
  WEBVIEW.navigation = new WebContentsView({
    transparent: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  WEBVIEW.navigation.setBackgroundColor("#00000000");
  WEBVIEW.window.contentView.addChildView(WEBVIEW.navigation);
  WEBVIEW.navigation.webContents.loadFile(path.join(APP.path, "html", "navigation.html"));

  // Init global layout
  const { width, height, x, y } = WEBVIEW.window.getBounds();
  console.info(`Open Window: ${width}x${height}+${x}+${y}`);
  WEBVIEW.kiosk = kiosk.charAt(0).toUpperCase() + kiosk.slice(1);
  WEBVIEW.theme.init(theme, updateTheme);
  WEBVIEW.zoom.init(zoom, updateZoom);

  // Register global events
  await windowEvents();
  await headerEvents();
  await widgetEvents();
  await pagerEvents();
  await navigationEvents();
  await viewEvents();
  await appEvents();

  return true;
};

/**
 * Updates the shared webview properties.
 *
 * @returns {Promise<void>}
 */
const update = async () => {
  if (!WEBVIEW.initialized || APP.exiting) {
    return;
  }
  console.debug("webview.js: update()");

  // Update window status
  updateStatus();

  // Update pager status
  updatePager();

  // Update widget status
  updateWidget();

  // Update navigation status
  updateNavigation();
};

/**
 * Updates the application theme.
 *
 * @returns {void}
 */
const updateTheme = () => {
  if (APP.exiting) {
    return;
  }
  const theme = WEBVIEW.theme.get();

  // Update controls theme
  WEBVIEW.headerTheme = theme;
  WEBVIEW.pagerTheme = theme;
  WEBVIEW.widgetTheme = theme;
  WEBVIEW.navigationTheme = theme;
  WEBVIEW.window.setMenuBarVisibility(false);

  // Update application theme
  WEBVIEW.theme.store();
  if (WEBVIEW.initialized) {
    console.info("Update Application Theme:", theme);
    resizeView();
  }
  EVENTS.emit("updatePage");
};

/**
 * Updates the page zoom.
 *
 * @returns {void}
 */
const updateZoom = () => {
  if (APP.exiting) {
    return;
  }
  const zoom = WEBVIEW.zoom.get();

  // Update page zoom
  WEBVIEW.zoom.store();
  if (WEBVIEW.initialized) {
    console.info("Update Page Zoom:", zoom);
  }
  EVENTS.emit("updatePage");
};

/**
 * Shows the active view or the idle page.
 *
 * @param {boolean} idle - True to show the idle page, false to show the active view.
 * @returns {void}
 */
const applyView = (idle) => {
  const off = WEBVIEW.tracker.display.off > WEBVIEW.tracker.display.on;
  if (!off || ARGS.app_disable.includes("web_idle")) {
    if (WEBVIEW.tracker.view.timer) {
      if (DIAGNOSTICS) {
        console.verbose("Clear View Idle Timer");
      }
      clearTimeout(WEBVIEW.tracker.view.timer);
      WEBVIEW.tracker.view.timer = null;
    }
    WEBVIEW.tracker.view.idle = idle = false;
  }
  const shown = idle ? 0 : WEBVIEW.viewActive;
  if (DIAGNOSTICS && shown !== WEBVIEW.tracker.view.shown) {
    console.verbose(`Apply View: ${shown === 0 ? "idle page" : `view ${shown}`} (display ${off ? "off" : "on"})`);
    WEBVIEW.tracker.view.shown = shown;
  }
  WEBVIEW.views.forEach((view, i) => view.setVisible(i === shown));
};

/**
 * Idles the active view after a delay or shows it immediately.
 *
 * @param {boolean} idle - True to hide after the delay, false to show immediately.
 * @param {number} [delay] - Idle set delay in milliseconds.
 * @returns {void}
 */
const idleView = (idle, delay = ((DIAGNOSTICS && parseInt(process.env.TOUCHKIO_IDLE_DELAY, 10)) || 600) * 1000) => {
  if (ARGS.app_disable.includes("web_idle")) {
    return;
  }
  if (!idle) {
    if (WEBVIEW.tracker.view.idle) {
      console.verbose("Set View Idle:", false);
    }
    applyView(false);
    return;
  }
  if (!WEBVIEW.tracker.view.timer) {
    if (DIAGNOSTICS) {
      console.verbose(`Set View Idle Timer: ${Math.round(delay / 1000)}s`);
    }
    WEBVIEW.tracker.view.timer = setTimeout(() => {
      if (!WEBVIEW.tracker.view.idle) {
        console.verbose("Set View Idle:", true);
      }
      WEBVIEW.tracker.view.timer = null;
      WEBVIEW.tracker.view.idle = true;
      applyView(true);
    }, delay);
  }
};

/**
 * Updates the active view.
 *
 * @returns {void}
 */
const updateView = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  const url = view.webContents.getURL();

  // Build window title
  const host = url.startsWith("data:") ? "whoopsie" : new URL(url).host;
  const name = host.includes("github") ? `${APP.title} v${APP.version}` : APP.title;
  const title = `${name} - ${host} (${WEBVIEW.viewActive})`;
  const previous = WEBVIEW.window.getTitle();

  // Update window title
  if (previous !== title) {
    console.info(`Update View: ${title}`);
  }
  WEBVIEW.header.webContents.send("text-content", { id: "title", content: title });
  WEBVIEW.window.setTitle(title);

  // Update stored theme and zoom
  cookieStore("web-theme").then((value) => {
    if (value && value !== WEBVIEW.theme.get()) {
      WEBVIEW.theme.set(value);
    }
  });
  cookieStore("web-zoom").then((value) => {
    if (value && value !== WEBVIEW.zoom.get()) {
      WEBVIEW.zoom.set(value);
    }
  });

  // Update webview screenshot
  applyView(false);
  captureView(1000).then(() => {
    applyView(WEBVIEW.tracker.view.idle);
    EVENTS.emit("updateScreenshot");
  });
  EVENTS.emit("updatePage");
  update();
};

/**
 * Updates the window status.
 *
 * @returns {void}
 */
const updateStatus = () => {
  const previous = WEBVIEW.tracker.window.status;

  // Set window status
  if (WEBVIEW.window.isFullScreen()) {
    WEBVIEW.tracker.window.status = "Fullscreen";
  } else if (WEBVIEW.window.isMinimized()) {
    WEBVIEW.tracker.window.status = "Minimized";
  } else if (WEBVIEW.window.isMaximized()) {
    WEBVIEW.tracker.window.status = "Maximized";
  } else {
    WEBVIEW.tracker.window.status = "Framed";
  }

  // Update window status
  if (previous !== WEBVIEW.tracker.window.status) {
    console.info(`Update Kiosk Status: ${WEBVIEW.tracker.window.status}`);
  }
  EVENTS.emit("updateStatus");
};

/**
 * Updates the pager control.
 *
 * @returns {void}
 */
const updatePager = () => {
  // Disable pager buttons
  WEBVIEW.pager.webContents.send("button-disabled", {
    id: "previous",
    disabled: WEBVIEW.viewActive <= 1,
  });
  WEBVIEW.pager.webContents.send("button-disabled", {
    id: "next",
    disabled: WEBVIEW.viewActive >= WEBVIEW.viewUrls.length - 1,
  });
};

/**
 * Updates the widget control.
 *
 * @returns {void}
 */
const updateWidget = () => {
  // Hide keyboard button
  WEBVIEW.widget.webContents.send("button-hidden", {
    id: "keyboard",
    hidden: !HARDWARE.support.keyboardVisibility,
  });

  // Hide navigation button
  WEBVIEW.widget.webContents.send("button-hidden", {
    id: "navigation",
    hidden: !WEBVIEW.tracker.navigation.enabled,
  });
};

/**
 * Updates the navigation control.
 *
 * @returns {void}
 */
const updateNavigation = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  const defaultUrl = WEBVIEW.viewUrls[WEBVIEW.viewActive];
  const currentUrl = view.webContents.getURL();

  // Hide pager buttons
  WEBVIEW.navigation.webContents.send("button-hidden", {
    id: "previous",
    hidden: WEBVIEW.viewUrls.length <= 2,
  });
  WEBVIEW.navigation.webContents.send("button-hidden", {
    id: "next",
    hidden: WEBVIEW.viewUrls.length <= 2,
  });

  // Disable pager buttons
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "previous",
    disabled: WEBVIEW.viewActive <= 1,
  });
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "next",
    disabled: WEBVIEW.viewActive >= WEBVIEW.viewUrls.length - 1,
  });

  // Update url text
  WEBVIEW.navigation.webContents.send("input-text", {
    id: "url",
    text: currentUrl.startsWith("data:") ? "" : currentUrl,
    placeholder: defaultUrl.startsWith("data:") ? "" : defaultUrl,
  });
  WEBVIEW.navigation.webContents.send("input-readonly", {
    id: "url",
    readonly: !!HARDWARE.support.keyboardVisibility,
  });

  // Disable zoom buttons
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "minus",
    disabled: WEBVIEW.zoom.get() <= 25,
  });
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "plus",
    disabled: WEBVIEW.zoom.get() >= 400,
  });

  // Disable history buttons
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "backward",
    disabled: !view.webContents.navigationHistory.canGoBack(),
  });
  WEBVIEW.navigation.webContents.send("button-disabled", {
    id: "forward",
    disabled: !view.webContents.navigationHistory.canGoForward(),
  });
};

/**
 * Shows or hides the webview navigation bar.
 *
 * @param {string|null} [force] - Force the navigation bar visibility to 'ON' or 'OFF'.
 * @returns {void}
 */
const toggleNavigation = (force = null) => {
  if (!WEBVIEW.tracker.navigation.enabled) {
    return;
  }
  const window = WEBVIEW.window.getBounds();
  const header = WEBVIEW.header.getBounds();
  const navigation = WEBVIEW.navigation.getBounds();

  // Calculate navigation height
  const height = force === "ON" ? 50 : force === "OFF" ? 0 : navigation.height > 0 ? 0 : 50;
  if (height === navigation.height) {
    return;
  }

  // Show or hide navigation based on height
  WEBVIEW.navigation.setBounds({
    x: 0,
    y: window.height - header.height - height,
    width: window.width,
    height: height,
  });

  // Resize webview
  resizeView();
};

/**
 * Shows or hides the webview header.
 *
 * @param {string|null} [force] - Force the header visibility to 'ON' or 'OFF'.
 * @returns {void}
 */
const toggleHeader = (force = null) => {
  if (!WEBVIEW.tracker.header.enabled) {
    return;
  }
  const window = WEBVIEW.window.getBounds();
  const header = WEBVIEW.header.getBounds();

  // Calculate header height
  const height = force === "ON" ? 40 : force === "OFF" ? 0 : header.height > 0 ? 0 : 40;
  if (height === header.height) {
    return;
  }

  // Show or hide header based on height
  WEBVIEW.header.setBounds({
    x: 0,
    y: 0,
    width: window.width,
    height: height,
  });

  // Resize webview
  resizeView();
};

/**
 * Clears internal and webview application data.
 *
 * @param {Object} [options] - Options for which application data to clear.
 * @param {boolean} [options.logs] - Clear internal memory logs.
 * @param {boolean} [options.history] - Clear navigation history of views.
 * @param {boolean} [options.cache] - Clear cache and service workers.
 * @param {boolean} [options.session] - Clear full session data.
 * @returns {Promise<void>}
 */
const clearData = async ({ logs = false, history = false, cache = false, session: full = false } = {}) => {
  if (logs || full) {
    APP.logs = [];
  }
  if (history || full) {
    (WEBVIEW.views || []).forEach((view) => view.webContents.navigationHistory.clear());
  }
  if (cache || full) {
    return session.defaultSession.clearData(full ? {} : { dataTypes: ["cache", "serviceWorkers"] });
  }
};

/**
 * Decreases page zoom on the active webview.
 *
 * @returns {void}
 */
const zoomMinus = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  WEBVIEW.zoom.minus();
  updateView();
};

/**
 * Increases page zoom on the active webview.
 *
 * @returns {void}
 */
const zoomPlus = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  WEBVIEW.zoom.plus();
  updateView();
};

/**
 * Navigates backward in the history of the active webview.
 *
 * @returns {void}
 */
const historyBackward = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  if (view.webContents.navigationHistory.canGoBack()) {
    view.webContents.navigationHistory.goBack();
  }
};

/**
 * Navigates forward in the history of the active webview.
 *
 * @returns {void}
 */
const historyForward = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  if (view.webContents.navigationHistory.canGoForward()) {
    view.webContents.navigationHistory.goForward();
  }
};

/**
 * Activates the previous webview page.
 *
 * @returns {void}
 */
const previousView = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  if (WEBVIEW.viewActive > 1) {
    WEBVIEW.viewActive--;
  }
  updateView();
};

/**
 * Activates the next webview page.
 *
 * @returns {void}
 */
const nextView = () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  if (WEBVIEW.viewActive < WEBVIEW.views.length - 1) {
    WEBVIEW.viewActive++;
  }
  updateView();
};

/**
 * Reloads the default url and settings on the active webview.
 *
 * @returns {Promise<void>}
 */
const homeView = async () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  const defaultUrl = WEBVIEW.viewUrls[WEBVIEW.viewActive];
  const currentUrl = view.webContents.getURL();
  const targetUrl = currentUrl != defaultUrl ? defaultUrl : currentUrl;

  // Reset page zoom and theme
  WEBVIEW.zoom.reset();
  WEBVIEW.theme.reset();

  // Clear logs, history and cache
  await clearData({ logs: true, history: true, cache: true });

  // Refresh the page or reload the target url
  if (targetUrl.includes("#") && targetUrl === currentUrl) {
    view.webContents.reloadIgnoringCache();
  } else {
    view.webContents.loadURL(targetUrl);
  }
};

/**
 * Reloads the current url on the active webview.
 *
 * @returns {Promise<void>}
 */
const reloadView = async () => {
  if (!WEBVIEW.viewActive) {
    return;
  }
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  const defaultUrl = WEBVIEW.viewUrls[WEBVIEW.viewActive];
  const currentUrl = view.webContents.getURL();
  const targetUrl = currentUrl.startsWith("data:") ? defaultUrl : currentUrl;

  // Clear logs and cache
  await clearData({ logs: true, cache: true });

  // Refresh the page or reload the target url
  if (targetUrl.includes("#") && targetUrl === currentUrl) {
    view.webContents.reloadIgnoringCache();
  } else {
    view.webContents.loadURL(targetUrl);
  }
};

/**
 * Resizes and positions all webviews.
 *
 * @returns {Promise<void>}
 */
const resizeView = async () => {
  const window = WEBVIEW.window.getBounds();
  const header = WEBVIEW.header.getBounds();
  const navigation = WEBVIEW.navigation.getBounds();
  const pager = { width: 20, height: window.height };
  const widget = { width: 60, height: 200 };

  // Update view size
  WEBVIEW.views.forEach((view, i) => {
    console.debug(`webview.js: resizeView(${i})`);
    view.setBounds({
      x: 0,
      y: header.height,
      width: window.width,
      height: window.height - header.height - (WEBVIEW.tracker.navigation.enabled ? navigation.height : 0),
    });
  });

  // Update pager size
  if (WEBVIEW.tracker.pager.enabled) {
    WEBVIEW.pager.setBounds({
      x: window.width - pager.width,
      y: header.height,
      width: pager.width,
      height: pager.height - header.height - (WEBVIEW.tracker.navigation.enabled ? navigation.height : 0),
    });
    WEBVIEW.pager.webContents.send("data-theme", {
      theme: WEBVIEW.viewUrls.length > 2 ? WEBVIEW.pagerTheme : "hidden",
    });
  } else {
    WEBVIEW.pager.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    WEBVIEW.pager.webContents.send("data-theme", { theme: "hidden" });
  }

  // Update widget size
  if (WEBVIEW.tracker.widget.enabled) {
    WEBVIEW.widget.setBounds({
      x: WEBVIEW.tracker.widget.focused ? window.width - widget.width : window.width - pager.width,
      y: header.height + parseInt((window.height - header.height - widget.height) / 2, 10),
      width: widget.width,
      height: widget.height,
    });
    WEBVIEW.widget.webContents.send("data-theme", {
      theme: WEBVIEW.tracker.widget.focused ? WEBVIEW.widgetTheme : "hidden",
    });
  } else {
    WEBVIEW.tracker.widget.focused = false;
    WEBVIEW.widget.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    WEBVIEW.widget.webContents.send("data-theme", { theme: "hidden" });
  }

  // Update header size
  if (WEBVIEW.tracker.header.enabled) {
    WEBVIEW.header.setBounds({
      x: 0,
      y: 0,
      width: window.width,
      height: header.height,
    });
    WEBVIEW.header.webContents.send("data-theme", {
      theme: WEBVIEW.headerTheme,
    });
  }

  // Update navigation size
  if (WEBVIEW.tracker.navigation.enabled) {
    WEBVIEW.navigation.setBounds({
      x: 0,
      y: window.height - navigation.height,
      width: window.width,
      height: navigation.height,
    });
    WEBVIEW.navigation.webContents.send("data-theme", {
      theme: WEBVIEW.navigationTheme,
    });
  } else {
    WEBVIEW.navigation.setBounds({ x: 0, y: window.height, width: window.width, height: 0 });
    WEBVIEW.navigation.webContents.send("data-theme", { theme: "hidden" });
  }

  // Update webview screenshot
  applyView(false);
  captureView(1000).then(() => {
    applyView(WEBVIEW.tracker.view.idle);
    EVENTS.emit("updateScreenshot");
  });
};

/**
 * Register window events and handler.
 *
 * @returns {Promise<void>}
 */
const windowEvents = async () => {
  console.debug("webview.js: windowEvents()");

  // Handle window status updates
  WEBVIEW.window.setStatus = async (status) => {
    if (APP.exiting) {
      return;
    }
    const apply = (func, ...args) => {
      if (APP.exiting) {
        return Promise.resolve();
      }
      func.apply(WEBVIEW.window, args);
      return new Promise((r) => setTimeout(r, 50));
    };
    if (WEBVIEW.window.isMinimized()) {
      await apply(WEBVIEW.window.restore);
    }
    switch (status) {
      case "Framed":
        if (WEBVIEW.window.isFullScreen()) {
          await apply(WEBVIEW.window.setFullScreen, false);
        }
        if (WEBVIEW.window.isMaximized()) {
          await apply(WEBVIEW.window.unmaximize);
        }
        break;
      case "Fullscreen":
        if (!WEBVIEW.window.isMaximized()) {
          await apply(WEBVIEW.window.maximize);
        }
        if (!WEBVIEW.window.isFullScreen()) {
          await apply(WEBVIEW.window.setFullScreen, true);
        }
        break;
      case "Maximized":
        if (WEBVIEW.window.isFullScreen()) {
          await apply(WEBVIEW.window.setFullScreen, false);
        }
        if (!WEBVIEW.window.isMaximized()) {
          await apply(WEBVIEW.window.maximize);
        }
        break;
      case "Minimized":
        if (WEBVIEW.window.isFullScreen()) {
          await apply(WEBVIEW.window.setFullScreen, false);
        }
        if (!WEBVIEW.window.isMinimized()) {
          await apply(WEBVIEW.window.minimize);
        }
        break;
      case "Terminated":
        process.exitCode = 0;
        app.quit();
        break;
    }
  };
  WEBVIEW.window.onStatus = () => {
    clearTimeout(WEBVIEW.window.onStatus.timeout);
    WEBVIEW.window.onStatus.timeout = setTimeout(update, 200);
  };
  WEBVIEW.window.on("restore", WEBVIEW.window.onStatus);
  WEBVIEW.window.on("minimize", WEBVIEW.window.onStatus);
  WEBVIEW.window.on("maximize", WEBVIEW.window.onStatus);
  WEBVIEW.window.on("unmaximize", WEBVIEW.window.onStatus);
  WEBVIEW.window.on("enter-full-screen", WEBVIEW.window.onStatus);
  WEBVIEW.window.on("leave-full-screen", WEBVIEW.window.onStatus);

  // Handle window resize events
  WEBVIEW.window.on("resize", resizeView);
  resizeView();

  // Handle global shortcut events
  globalShortcut.register("Control+Left", () => {
    previousView();
  });
  globalShortcut.register("Control+Right", () => {
    nextView();
  });
  globalShortcut.register("Control+numsub", () => {
    zoomMinus();
  });
  globalShortcut.register("Control+numadd", () => {
    zoomPlus();
  });
  globalShortcut.register("Alt+Left", () => {
    historyBackward();
  });
  globalShortcut.register("Alt+Right", () => {
    historyForward();
  });

  // Check for window touch events (every full 1s)
  interval(() => {
    if (APP.exiting) {
      return;
    }
    const now = new Date();
    const then = WEBVIEW.tracker.pointer.time;
    const delta = (now - then) / 1000;

    // Auto-hide controls
    if (delta > 60) {
      if (WEBVIEW.tracker.widget.focused) {
        WEBVIEW.views[WEBVIEW.viewActive].webContents.focus();
      }
      toggleNavigation("OFF");
    }
  }, 1 * 1000);
};

/**
 * Register header events and handler.
 *
 * @returns {Promise<void>}
 */
const headerEvents = async () => {
  console.debug("webview.js: headerEvents()");

  // Handle header button click events
  ipcMain.on("button-click", (e, button) => {
    console.debug(`webview.js: headerEvents(button-click-${button.id})`);
    WEBVIEW.tracker.pointer.time = new Date();
    switch (button.id) {
      case "release":
        const latest = APP.releases.latest;
        if (WEBVIEW.viewActive && latest?.url) {
          WEBVIEW.views[WEBVIEW.viewActive].webContents.loadURL(latest.url);
        }
        break;
      case "minimize":
        WEBVIEW.window.setStatus("Minimized");
        break;
      case "terminate":
        WEBVIEW.header.webContents.send("button-disabled", { id: "release", disabled: true });
        WEBVIEW.header.webContents.send("button-disabled", { id: "minimize", disabled: true });
        WEBVIEW.header.webContents.send("button-disabled", { id: "fullscreen", disabled: true });
        WEBVIEW.header.webContents.send("button-disabled", { id: "terminate", disabled: true });
        const button = dialog.showMessageBoxSync(WEBVIEW.window, {
          type: "question",
          title: "Confirm",
          message: `\nExit ${APP.title}?`,
          buttons: ["No", "Yes"],
        });
        switch (button) {
          case 1:
            WEBVIEW.window.setStatus("Terminated");
            break;
          default:
            WEBVIEW.header.webContents.send("button-disabled", { id: "release", disabled: false });
            WEBVIEW.header.webContents.send("button-disabled", { id: "minimize", disabled: false });
            WEBVIEW.header.webContents.send("button-disabled", { id: "fullscreen", disabled: false });
            WEBVIEW.header.webContents.send("button-disabled", { id: "terminate", disabled: false });
        }
        break;
    }
  });
};

/**
 * Register widget events and handler.
 *
 * @returns {Promise<void>}
 */
const widgetEvents = async () => {
  console.debug("webview.js: widgetEvents()");

  // Handle widget enabled updates
  WEBVIEW.widget.setEnabled = (enabled) => {
    WEBVIEW.tracker.widget.enabled = enabled;
    WEBVIEW.navigation.setEnabled(enabled);
  };

  // Handle widget focus events
  WEBVIEW.widget.webContents.on("focus", () => {
    if (!WEBVIEW.tracker.widget.enabled) {
      return;
    }
    WEBVIEW.tracker.pointer.time = new Date();
    const window = WEBVIEW.window.getBounds();
    const widget = WEBVIEW.widget.getBounds();

    // Show widget
    WEBVIEW.widget.setBounds({
      x: window.width - 60,
      y: widget.y,
      width: widget.width,
      height: widget.height,
    });
    WEBVIEW.widget.webContents.send("data-theme", {
      theme: WEBVIEW.widgetTheme,
    });
    WEBVIEW.tracker.widget.focused = true;
    console.debug("webview.js: widgetEvents(widget-focus)");
  });

  // Handle widget blur events
  WEBVIEW.widget.webContents.on("blur", () => {
    if (!WEBVIEW.tracker.widget.enabled) {
      return;
    }
    const window = WEBVIEW.window.getBounds();
    const widget = WEBVIEW.widget.getBounds();

    // Hide widget
    WEBVIEW.widget.setBounds({
      x: window.width - 20,
      y: widget.y,
      width: widget.width,
      height: widget.height,
    });
    WEBVIEW.widget.webContents.send("data-theme", {
      theme: "hidden",
    });
    WEBVIEW.tracker.widget.focused = false;
    console.debug("webview.js: widgetEvents(widget-blur)");
  });

  // Handle widget button click events
  ipcMain.on("button-click", (e, button) => {
    console.debug(`webview.js: widgetEvents(button-click-${button.id})`);
    WEBVIEW.tracker.pointer.time = new Date();
    switch (button.id) {
      case "fullscreen":
        WEBVIEW.window.setStatus(WEBVIEW.tracker.window.status === "Fullscreen" ? "Framed" : "Fullscreen");
        break;
      case "theme":
        WEBVIEW.theme.toggle();
        break;
      case "keyboard":
        hardware.setKeyboardVisibility(hardware.getKeyboardVisibility() === "ON" ? "OFF" : "ON");
        break;
      case "navigation":
        toggleNavigation();
        break;
    }
  });
};

/**
 * Register pager events and handler.
 *
 * @returns {Promise<void>}
 */
const pagerEvents = async () => {
  console.debug("webview.js: pagerEvents()");

  // Handle pager enabled updates
  WEBVIEW.pager.setEnabled = (enabled) => {
    WEBVIEW.tracker.pager.enabled = enabled;
    resizeView();
    update();
  };
};

/**
 * Register navigation events and handler.
 *
 * @returns {Promise<void>}
 */
const navigationEvents = async () => {
  console.debug("webview.js: navigationEvents()");

  // Handle navigation enabled updates
  WEBVIEW.navigation.setEnabled = (enabled) => {
    WEBVIEW.tracker.navigation.enabled = enabled;
    resizeView();
    update();
  };

  // Handle input blur events
  let selected = false;
  ipcMain.on("input-blur", (e, input) => {
    console.debug(`webview.js: navigationEvents(input-blur-${input.id})`);
    switch (input.id) {
      case "url":
        if (selected) {
          hardware.setKeyboardVisibility("OFF", () => {
            selected = false;
            WEBVIEW.navigation.webContents.send("input-select", { id: "url", select: selected });
            WEBVIEW.navigation.webContents.send("input-readonly", { id: "url", readonly: !selected });
          });
        }
        break;
    }
  });

  // Handle input focus events
  ipcMain.on("input-focus", (e, input) => {
    console.debug(`webview.js: navigationEvents(input-focus-${input.id})`);
    WEBVIEW.tracker.pointer.time = new Date();
    switch (input.id) {
      case "url":
        hardware.setKeyboardVisibility("ON", () => {
          setTimeout(() => {
            selected = true;
            WEBVIEW.navigation.webContents.focus();
            WEBVIEW.navigation.webContents.send("input-select", { id: "url", select: selected });
            WEBVIEW.navigation.webContents.send("input-readonly", { id: "url", readonly: !selected });
          }, 400);
        });
        break;
    }
  });

  // Handle input enter events
  ipcMain.on("input-enter", (e, input) => {
    console.debug(`webview.js: navigationEvents(input-enter-${input.id})`);
    WEBVIEW.tracker.pointer.time = new Date();
    switch (input.id) {
      case "url":
        let url = input.text.trim();
        if (url && !/^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(url)) {
          url = "https://" + url;
        }
        if (!url) {
          url = WEBVIEW.viewUrls[WEBVIEW.viewActive];
        }
        WEBVIEW.views[WEBVIEW.viewActive].webContents.loadURL(url);
        break;
    }
  });

  // Handle navigation button click events
  ipcMain.on("button-click", (e, button) => {
    console.debug(`webview.js: navigationEvents(button-click-${button.id})`);
    WEBVIEW.tracker.pointer.time = new Date();
    switch (button.id) {
      case "home":
        homeView();
        break;
      case "refresh":
        reloadView();
        break;
      case "previous":
        previousView();
        break;
      case "next":
        nextView();
        break;
      case "minus":
        zoomMinus();
        break;
      case "plus":
        zoomPlus();
        break;
      case "backward":
        historyBackward();
        break;
      case "forward":
        historyForward();
        break;
    }
  });
};

/**
 * Register view events and handler.
 *
 * @returns {Promise<void>}
 */
const viewEvents = async () => {
  const loaded = (i) => {
    if (WEBVIEW.viewActive) {
      return true;
    }

    // Set initial kiosk window status
    if (i === 0 && !("app_debug" in ARGS)) {
      WEBVIEW.window.setStatus(WEBVIEW.kiosk);
    }

    // Hide loader and show first view
    const ready = WEBVIEW.views.filter((view) => view.webContents.ready);
    const done = ready.length >= WEBVIEW.views.length;
    if (done) {
      WEBVIEW.viewActive = 1;
      WEBVIEW.views[0].webContents.loadURL(idleHtml(WEBVIEW.theme.get()));
      updateView();
    }
    console.debug(`webview.js: viewEvents(${i},loaded-${ready.length}/${WEBVIEW.views.length})`);

    return done;
  };

  // Handle events per webview
  WEBVIEW.views.forEach((view, i) => {
    // Enable webview touch emulation
    if (!ARGS.app_disable.includes("web_touch")) {
      view.webContents.debugger.attach("1.1");
      view.webContents.debugger.sendCommand("Emulation.setEmitTouchEventsForMouse", {
        configuration: "mobile",
        enabled: true,
      });
    }

    // Log renderer responsiveness
    if (DIAGNOSTICS) {
      view.webContents.on("unresponsive", () => console.warn(`Render Process Unresponsive: view ${i}`));
      view.webContents.on("responsive", () => console.info(`Render Process Responsive: view ${i}`));
    }

    // Redirect webview hyperlinks
    view.webContents.setWindowOpenHandler(({ url }) => {
      view.webContents.loadURL(url);
      return { action: "deny" };
    });

    // Update webview layout
    view.webContents.once("dom-ready", () => {
      console.debug(`webview.js: viewEvents(${i},dom-ready)`);
      if (ARGS.app_reset.length > 0) {
        cookieStore("web-theme", WEBVIEW.theme.default, view);
        cookieStore("web-zoom", WEBVIEW.zoom.default, view);
      }
    });
    view.webContents.on("dom-ready", async () => {
      if (view.webContents.ready) {
        return;
      }
      view.webContents.ready = true;
      await view.webContents.insertCSS(
        "html, body { scrollbar-width: none !important; } ::-webkit-scrollbar { display: none !important; }",
      );

      // Track the last pointer event the page received, to tell lost input from a blocked page
      if (DIAGNOSTICS && i > 0) {
        view.webContents
          .executeJavaScript(
            `window.__tkPointer || addEventListener("pointerdown", () => (window.__tkPointer = Date.now()), true)`,
          )
          .catch(() => {});
      }

      // Debug only: a ticker repainted by the page every 500ms, so frozen output is visible on any page
      if (DIAGNOSTICS && i > 0 && process.env.TOUCHKIO_DEBUG_TICKER) {
        view.webContents
          .executeJavaScript(
            `(() => {
              if (window.__tkTicker) return;
              const el = document.createElement("div");
              el.style.cssText = "position:fixed;right:4px;bottom:4px;z-index:2147483647;pointer-events:none;" +
                "font:12px monospace;color:#0f0;background:#000a;padding:1px 4px";
              document.documentElement.appendChild(el);
              window.__tkTicker = setInterval(() => (el.textContent = new Date().toISOString().slice(11, 22)), 500);
            })()`,
          )
          .catch(() => {});
      }
    });

    // Webview fully loaded
    view.webContents.on("did-finish-load", () => {
      console.debug(`webview.js: viewEvents(${i},did-finish-load)`);
      if ("app_debug" in ARGS) {
        setTimeout(() => {
          view.webContents.openDevTools();
        }, 2000);
      }
      loaded(i);
    });

    // Webview not loaded
    view.webContents.on("did-fail-load", (e, code, text, url, mainframe) => {
      if (mainframe) {
        console.debug(`webview.js: viewEvents(${i},did-fail-load)`);
        switch (code) {
          case -3:
            console.warn(`Load Warning: ${url}, ERR_ABORTED (${code})`);
            break;
          default:
            console.error(`Load Error: ${url}, ${text} (${code})`);
            view.webContents.loadURL(errorHtml(WEBVIEW.theme.get(), code, text, url));
        }
        loaded(i);
      }
    });

    // Webview url changed
    view.webContents.on("did-navigate", (e, url) => {
      console.debug(`webview.js: viewEvents(${i},did-navigate)`);
      if (DIAGNOSTICS) {
        console.verbose(`Navigate: view ${i} ${url.startsWith("data:") ? "data:(internal page)" : url}`);
      }
      view.webContents.ready = false;
      updateView();
    });
    view.webContents.on("did-navigate-in-page", (e, url, mainframe) => {
      if (mainframe) {
        console.debug(`webview.js: viewEvents(${i},did-navigate-in-page)`);
        if (DIAGNOSTICS) {
          console.verbose(`Navigate: view ${i} ${url} (in-page)`);
        }
        updateView();
      }
    });

    // Handle webview mouse events
    view.webContents.on("before-mouse-event", (e, mouse) => {
      const now = new Date();
      const then = WEBVIEW.tracker.pointer.time;
      const delta = (now - then) / 1000;

      // Check mouse event type
      switch (mouse.type) {
        case "mouseMove":
          const posNew = { x: Math.round(mouse.globalX), y: Math.round(mouse.globalY) };
          if (posNew.x < 0 || posNew.y < 0) {
            break;
          }
          console.debug(`webview.js: viewEvents(${i},${mouse.type}-${posNew.x}-${posNew.y})`);

          // Update tracker pointer time and position
          const posOld = WEBVIEW.tracker.pointer.position;
          if (posOld.x !== posNew.x || posOld.y !== posNew.y) {
            WEBVIEW.tracker.pointer.time = now;
            WEBVIEW.tracker.pointer.position = posNew;

            // Update last active on pointer position change
            if (delta > 30) {
              console.info("Update Last Active");
              integration.update();
            }
          }
          break;
        case "mouseDown":
          console.debug(`webview.js: viewEvents(${i},${mouse.type}-${mouse.button})`);
          switch (mouse.button) {
            case "left":
              const off = WEBVIEW.tracker.display.off > WEBVIEW.tracker.display.on;
              console.debug(`webview.js: viewEvents(${i},display-${off ? "off" : "on"})`);

              // Ignore touch event if display was off
              if (off && !ARGS.app_disable.includes("web_wake")) {
                console.verbose("Display Touch Event: Ignored");
                e.preventDefault();

                // Turn display on if it was off
                hardware.setDisplayStatus("ON");
                WEBVIEW.tracker.display.on = now;
                idleView(false);
                if (DIAGNOSTICS) {
                  scheduleWakeChecks();
                }
              } else if (DIAGNOSTICS) {
                checkInput(view, i, now, mouse);
              }
              if (
                DIAGNOSTICS &&
                !off &&
                (WEBVIEW.tracker.watchdog.stalled || now - WEBVIEW.tracker.watchdog.checked > 5000)
              ) {
                // Probe rendering on touch, so a frozen screen is caught right when it's noticed
                if (WEBVIEW.tracker.watchdog.stalled) {
                  console.verbose(`Touch During Stall: view ${i}`);
                }
                checkView("touch");
              }
              break;
            case "back":
              historyBackward();
              break;
            case "forward":
              historyForward();
              break;
          }
          break;
      }
    });
  });
};

/**
 * Register app events and handler.
 *
 * @returns {Promise<void>}
 */
const appEvents = async () => {
  console.debug("webview.js: appEvents()");

  // Handle global events
  EVENTS.on("reloadView", reloadView);
  EVENTS.on("updateView", updateView);
  EVENTS.on("updateDisplay", (reported) => {
    const status = reported || hardware.getDisplayStatus();
    const wasOff = WEBVIEW.tracker.display.off > WEBVIEW.tracker.display.on;
    if (status) {
      WEBVIEW.tracker.display[status.toLowerCase()] = new Date();
    }
    const isOff = WEBVIEW.tracker.display.off > WEBVIEW.tracker.display.on;
    if (DIAGNOSTICS && wasOff !== isOff) {
      console.verbose(
        `Display Event: ${status} (tracker ${wasOff ? "off" : "on"} -> ${isOff ? "off" : "on"},`,
        `view idle: ${!!WEBVIEW.tracker.view.idle}, idle timer: ${!!WEBVIEW.tracker.view.timer})`,
      );
    }
    idleView(status === "OFF");
    if (DIAGNOSTICS && wasOff && !isOff) {
      scheduleWakeChecks();
    }
  });
  EVENTS.on("updateStatus", () => {
    const status = WEBVIEW.tracker.window.status;
    const visibility = hardware.getKeyboardVisibility();
    if (visibility === "ON" && ["Fullscreen", "Minimized"].includes(status)) {
      hardware.setKeyboardVisibility("OFF");
    }
    toggleHeader(["Framed", "Minimized"].includes(status) ? "ON" : "OFF");
  });
  EVENTS.on("updateKeyboard", () => {
    const status = WEBVIEW.tracker.window.status;
    const visibility = hardware.getKeyboardVisibility();
    if (visibility === "ON" && ["Fullscreen"].includes(status)) {
      WEBVIEW.window.setStatus("Maximized");
    } else if (visibility === "OFF" && ["Maximized"].includes(status)) {
      WEBVIEW.window.setStatus("Fullscreen");
    }
  });
  EVENTS.on("updateApp", () => {
    const latest = APP.releases.latest;
    if (latest?.version) {
      const outdated = APP.version.localeCompare(latest.version, "en", { numeric: true }) < 0;
      WEBVIEW.header.webContents.send("button-hidden", {
        id: "release",
        hidden: !outdated,
      });
    }
  });

  // Handle multiple instances
  app.on("second-instance", () => {
    if (WEBVIEW.window.isMinimized()) {
      WEBVIEW.window.restore();
    }
    WEBVIEW.window.focus();
  });

  // Handle crash events
  app.on("render-process-gone", (e, wc, details) => {
    const url = wc.getURL() || "Unknown";
    if (!url.startsWith("data:")) {
      console.error(`Render Process ${details.reason} (code ${details.exitCode}): ${url}`);
    }
    reloadView();
  });
  app.on("child-process-gone", (e, details) => {
    const name = details.name || details.serviceName || "Unknown";
    console.error(`${details.type} Process ${details.reason} (code ${details.exitCode}): ${name}`);
  });

  if (DIAGNOSTICS) {
    // Log gpu status (once the gpu process reported, earlier values are placeholders)
    app.once("gpu-info-update", () => {
      const status = app.getGPUFeatureStatus();
      console.info("GPU Feature Status:", JSON.stringify(status));
      app.getGPUInfo("complete").then(
        (info) => console.info("GPU Info:", info.auxAttributes?.glRenderer, info.auxAttributes?.glVersion),
        (error) => console.warn("GPU Info:", error.message),
      );
    });

    // Check rendering of active view and stuck requests (every full 10s)
    trackNetwork();
    interval(() => {
      if (APP.exiting) {
        return;
      }
      checkView("interval");
      logPendingNetwork();
    }, 10 * 1000);
  }

  // Update latest screenshot (every full 1min)
  interval(() => {
    if (APP.exiting) {
      return;
    }
    captureView(5000).then(() => {
      EVENTS.emit("updateScreenshot");
    });
  }, 60 * 1000);

  // Check latest release (every full 2h)
  interval(() => {
    if (APP.exiting) {
      return;
    }
    latestRelease();
  }, 7200 * 1000);
  latestRelease();

  // Webview initialized
  WEBVIEW.initialized = true;
};

/**
 * Fetches the latest app release infos from github.
 *
 * @returns {Promise<void>}
 */
const latestRelease = async () => {
  try {
    const response = await axios.get(APP.releases.url, { timeout: 20000 });
    const release = response?.data?.find((item) => {
      return !item.draft && (!item.prerelease || "app_early" in ARGS);
    });
    if (release) {
      APP.releases.latest = {
        title: APP.title,
        version: (release.tag_name || " ").replace(/^v/i, ""),
        summary: release.body || " ",
        url: release.html_url || " ",
      };
      EVENTS.emit("updateApp");
    }
  } catch (error) {
    console.warn("Github Error:", error.message);
  }
};

/**
 * Checks for network connectivity by requesting a known url.
 *
 * @param {string} url - Url to request.
 * @param {number} [interval] - Interval between requests in milliseconds.
 * @param {number} [timeout] - Maximum time to repeat requests in milliseconds.
 * @returns {Promise<boolean>} True if online, false on timeout.
 */
const onlineStatus = (url, interval = 1000, timeout = 60 * 1000) => {
  return new Promise((resolve) => {
    if (url.startsWith("data:")) {
      return resolve(true);
    }
    const start = Date.now();
    const agent = new https.Agent({ rejectUnauthorized: !("ignore_certificate_errors" in ARGS) });
    const check = async () => {
      const elapsed = Date.now() - start;
      try {
        await axios.get(url, { httpsAgent: agent, timeout: 20000 });
        resolve(true);
      } catch (error) {
        if (elapsed >= interval) {
          console.warn(`Checking Connection: ${url}`, error.message);
        }
        if (elapsed >= timeout) {
          if (error.message?.includes("certificate")) {
            console.error("Certificate Error: See https://github.com/leukipp/touchkio/issues/76");
          }
          resolve(false);
        } else {
          setTimeout(check, interval);
        }
      }
    };
    check();
  });
};

/**
 * Stores, retrieves or deletes a cookie from the active webview.
 *
 * @param {string} key - The key of the webview cookie.
 * @param {string|number|null} [value] - The value to store, null to delete, omit to read.
 * @param {WebContentsView} [view] - The webview that stores the cookie.
 * @returns {Promise<string|number|null|undefined>} The cookie value, null if deleted, undefined if unavailable.
 */
const cookieStore = async (key, value, view = WEBVIEW.views[WEBVIEW.viewActive]) => {
  const url = view ? view.webContents.getURL() : null;
  if (!/^https?:\/\//.test(url)) {
    return;
  }
  try {
    // Use origin session cookies
    const name = `${APP.name}-${key}`;
    const origin = new URL(url).origin;
    const cookies = view.webContents.session.cookies;
    const expires = Math.floor(Date.now() / 1000) + 3600 * 24 * 365;

    // Delete cookie if value is null
    if (value === null) {
      await cookies.remove(origin, name);
      return null;
    }

    // Write cookie if value is provided
    if (value !== undefined) {
      await cookies.set({ url: origin, name: name, value: `${value}`, expirationDate: expires });
      return value;
    }

    // Read cookie if no value is provided
    const cookie = (await cookies.get({ url: origin, name: name }))[0] || {};
    return !isNaN(Number(cookie.value)) ? Number(cookie.value) : cookie.value;
  } catch (error) {
    console.warn("Cookie Store Error:", error.message);
  }
};

/**
 * Probes if a webview still produces frames, by waiting for two animation frames in the page.
 *
 * Resolves `frame: false` if no frame arrived within the timeout (compositor/gpu stall or hidden page),
 * and additionally `hung: true` if the page did not answer at all (renderer main thread blocked).
 *
 * @param {WebContentsView} view - The view to probe.
 * @param {number} [timeout] - Maximum time to wait for a frame in milliseconds.
 * @returns {Promise<Object>} The probe result.
 */
const probeView = async (view, timeout = 3000) => {
  const script = `new Promise((resolve) => {
    const start = performance.now();
    const state = () => ({ ms: Math.round(performance.now() - start), visibility: document.visibilityState });
    const timer = setTimeout(() => resolve({ frame: false, ...state() }), ${timeout});
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve({ frame: true, ...state() });
    }));
  })`;
  let timer = null;
  const hung = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ frame: false, hung: true }), timeout + 2000);
  });
  try {
    return await Promise.race([view.webContents.executeJavaScript(script), hung]);
  } catch (error) {
    return { frame: false, error: error.message };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Checks if the active view is expected to render (display on, not idle, visible).
 *
 * @returns {boolean} True if the active view should be producing frames.
 */
const viewExpectedLive = () => {
  if (APP.exiting || !WEBVIEW.initialized || !WEBVIEW.viewActive) {
    return false;
  }
  const off = WEBVIEW.tracker.display.off > WEBVIEW.tracker.display.on;
  const view = WEBVIEW.views[WEBVIEW.viewActive];
  return (
    !off &&
    !WEBVIEW.tracker.view.idle &&
    !["Minimized"].includes(WEBVIEW.tracker.window.status) &&
    !!view &&
    !view.webContents.isDestroyed() &&
    view.getVisible()
  );
};

/**
 * Collects state that helps to classify a rendering stall.
 *
 * @param {WebContentsView} view - The stalled view.
 * @returns {Object} Diagnostic values.
 */
const stallDiagnostics = (view) => {
  const wc = view.webContents;
  const pid = wc.getOSProcessId();
  const metrics = app.getAppMetrics();
  const cpu = (m) => (m ? Math.round(m.cpu.percentCPUUsage * 10) / 10 : null);
  const onSince = WEBVIEW.tracker.display.on ? Math.round((Date.now() - WEBVIEW.tracker.display.on) / 1000) : null;
  return {
    url: wc.getURL(),
    loading: wc.isLoading(),
    crashed: wc.isCrashed(),
    bounds: view.getBounds(),
    window: WEBVIEW.tracker.window.status,
    displayOnSince: onSince,
    sysfs: global.HARDWARE?.display?.status?.value,
    screenshotCapturing: WEBVIEW.tracker.screenshot.capturing,
    cpu: { renderer: cpu(metrics.find((m) => m.pid === pid)), gpu: cpu(metrics.find((m) => m.type === "GPU")) },
  };
};

/**
 * Tries to bring a stalled view back, from least to most invasive, and logs which step worked.
 *
 * @param {WebContentsView} view - The stalled view.
 * @returns {Promise<void>}
 */
const recoverView = async (view) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = [
    ["invalidate", async () => view.webContents.invalidate()],
    [
      "visibility",
      async () => {
        view.setVisible(false);
        await sleep(100);
        view.setVisible(true);
      },
    ],
    [
      "bounds",
      async () => {
        const bounds = view.getBounds();
        view.setBounds({ ...bounds, height: Math.max(1, bounds.height - 1) });
        await sleep(100);
        view.setBounds(bounds);
      },
    ],
  ];
  for (const [name, step] of steps) {
    if (!viewExpectedLive() || WEBVIEW.views[WEBVIEW.viewActive] !== view) {
      return;
    }
    await step();
    const result = await probeView(view, 2000);
    if (result.frame) {
      console.warn(`View Watchdog: recovered via '${name}' (frame in ${result.ms}ms)`);
      WEBVIEW.tracker.watchdog.stalled = false;
      return;
    }
    console.warn(`View Watchdog: '${name}' did not help`, JSON.stringify(result));
  }
  console.error("View Watchdog: reloading stalled view");
  WEBVIEW.tracker.watchdog.stalled = false;
  view.webContents.reload();
};

/**
 * Checks if the active view is still rendering, logs stalls and optionally recovers.
 *
 * @param {string} reason - What triggered the check (interval, wake, touch).
 * @returns {Promise<void>}
 */
const checkView = async (reason) => {
  if (WEBVIEW.tracker.watchdog.running || !viewExpectedLive()) {
    return;
  }
  WEBVIEW.tracker.watchdog.running = true;
  WEBVIEW.tracker.watchdog.checked = Date.now();
  try {
    const view = WEBVIEW.views[WEBVIEW.viewActive];
    const result = await probeView(view);

    // Ignore results if the expected state changed while probing
    if (!viewExpectedLive() || WEBVIEW.views[WEBVIEW.viewActive] !== view) {
      return;
    }
    if (result.frame) {
      if (WEBVIEW.tracker.watchdog.stalled || reason !== "interval") {
        console.verbose(`View Watchdog [${reason}]: frame in ${result.ms}ms (${result.visibility})`);
      }
      WEBVIEW.tracker.watchdog.stalled = false;
      return;
    }

    // Probe an overlay view in the same window to tell a page stall from a window/compositor stall
    const overlay = await probeView(WEBVIEW.widget, 2000);
    WEBVIEW.tracker.watchdog.stalled = true;
    console.warn(
      `View Watchdog [${reason}]: no frame from view ${WEBVIEW.viewActive}`,
      JSON.stringify({ result, overlay, ...stallDiagnostics(view), network: networkSummary() }),
    );
    if (!ARGS.app_disable.includes("web_recover")) {
      await recoverView(view);
    }
  } catch (error) {
    console.warn("View Watchdog Error:", error.message);
  } finally {
    WEBVIEW.tracker.watchdog.running = false;
  }
};

/**
 * Schedules rendering checks shortly after the display was turned on.
 *
 * @returns {void}
 */
const scheduleWakeChecks = () => {
  WEBVIEW.tracker.watchdog.timers.forEach(clearTimeout);
  WEBVIEW.tracker.watchdog.timers = [1, 5, 15].map((s) => setTimeout(() => checkView(`wake+${s}s`), s * 1000));
};

/**
 * Tracks in-flight network requests of all webviews, to spot requests that never finish.
 *
 * @returns {void}
 */
const trackNetwork = () => {
  const pending = new Map();
  WEBVIEW.network = pending;
  const strip = (url) => url.split("?")[0].slice(0, 160);
  const webRequest = session.defaultSession.webRequest;
  webRequest.onBeforeRequest((details, callback) => {
    if (!details.url.startsWith("data:")) {
      pending.set(details.id, {
        url: strip(details.url),
        type: details.resourceType,
        from: details.webContentsId === undefined ? "worker" : `wc${details.webContentsId}`,
        start: Date.now(),
        logged: false,
      });
    }
    callback({});
  });
  const done = (details) => {
    const request = pending.get(details.id);
    if (request?.logged) {
      const age = Math.round((Date.now() - request.start) / 1000);
      console.verbose(`Network Done: ${age}s ${request.type} ${request.url} (${details.error || details.statusCode})`);
    }
    pending.delete(details.id);
  };
  webRequest.onCompleted(done);
  webRequest.onErrorOccurred(done);
};

/**
 * Summarizes in-flight requests per host and the ones pending longer than a minimum age.
 *
 * @param {number} [minAge] - Minimum age in milliseconds to list a request.
 * @returns {Object} The summary.
 */
const networkSummary = (minAge = 15000) => {
  const now = Date.now();
  const inFlight = {};
  const longPending = [];
  for (const request of WEBVIEW.network?.values() || []) {
    let host = "?";
    try {
      host = new URL(request.url).host;
    } catch {}
    inFlight[host] = (inFlight[host] || 0) + 1;
    if (now - request.start > minAge) {
      longPending.push(`${Math.round((now - request.start) / 1000)}s ${request.type} ${request.url}`);
    }
  }
  return { inFlight, longPending: longPending.slice(0, 15) };
};

/**
 * Logs requests that are pending for longer than 30s, once per request.
 *
 * @returns {void}
 */
const logPendingNetwork = () => {
  const now = Date.now();
  const fresh = [...(WEBVIEW.network?.values() || [])].filter((r) => !r.logged && now - r.start > 30000);
  if (fresh.length) {
    fresh.forEach((r) => (r.logged = true));
    console.verbose(
      `Network Pending: ${fresh.map((r) => `${r.type} ${r.url} (${r.from})`).join(", ")}`,
      JSON.stringify(networkSummary().inFlight),
    );
  }
};

/**
 * Checks if a touch the window received reached the page, shortly after it happened.
 *
 * @param {WebContentsView} view - The touched view.
 * @param {number} index - The view index.
 * @param {Date} sent - When the browser received the touch.
 * @param {Object} mouse - The mouse event.
 * @returns {void}
 */
const checkInput = (view, index, sent, mouse) => {
  if (index === 0) {
    return;
  }
  const at = `${Math.round(mouse.x)},${Math.round(mouse.y)}`;
  console.verbose(`Touch Input: view ${index} at ${at}`);
  setTimeout(async () => {
    if (APP.exiting || view.webContents.isDestroyed()) {
      return;
    }
    let timer = null;
    const hung = new Promise((resolve) => {
      timer = setTimeout(() => resolve("hung"), 3000);
    });
    const seen = await Promise.race([
      view.webContents.executeJavaScript("window.__tkPointer || 0").catch(() => "error"),
      hung,
    ]).finally(() => clearTimeout(timer));
    if (seen === "hung") {
      console.warn(
        `Input Check: view ${index} page not answering after touch at ${at}`,
        JSON.stringify({ ...stallDiagnostics(view), network: networkSummary() }),
      );
    } else if (typeof seen === "number" && seen < sent - 50) {
      const last = seen ? `${Math.round((sent - seen) / 1000)}s before` : "never";
      console.warn(
        `Input Check: touch at ${at} did not reach view ${index} (last pointerdown ${last})`,
        JSON.stringify({ url: view.webContents.getURL(), network: networkSummary() }),
      );
    }
  }, 1500);
};

/**
 * Captures a webview screenshot as a base64 image.
 *
 * @param {number} wait - The time to wait before capturing in milliseconds.
 * @returns {Promise<void>}
 */
const captureView = async (wait) => {
  if (!WEBVIEW.viewActive || WEBVIEW.tracker.screenshot.capturing) {
    return;
  }
  if (ARGS.app_disable.includes("mqtt_screenshot") || ["Minimized"].includes(WEBVIEW.tracker.window.status)) {
    return;
  }
  WEBVIEW.tracker.screenshot.changed = false;
  WEBVIEW.tracker.screenshot.capturing = true;
  try {
    await new Promise((r) => setTimeout(r, wait));
    const view = WEBVIEW.views[WEBVIEW.viewActive];
    let image;
    if (DIAGNOSTICS) {
      const started = Date.now();
      const pending = setTimeout(() => console.warn("Screenshot Pending: capturePage() not resolved after 15s"), 15000);
      image = await view.webContents.capturePage().finally(() => clearTimeout(pending));
      const elapsed = Date.now() - started;
      if (elapsed > 3000) {
        console.warn(`Screenshot Slow: capturePage() took ${elapsed}ms`);
      }
    } else {
      image = await view.webContents.capturePage();
    }
    if (image.isEmpty()) {
      return;
    }
    const [size, max] = [image.getSize(), 800];
    const scale = Math.min(max / size.width, max / size.height, 1);
    const png = (
      scale < 1
        ? image.resize({
            width: Math.max(1, Math.floor(size.width * scale)),
            height: Math.max(1, Math.floor(size.height * scale)),
          })
        : image
    ).toPNG();
    const data = png.toString("base64");
    if (data && data !== WEBVIEW.tracker.screenshot.data) {
      WEBVIEW.tracker.screenshot.data = data;
      WEBVIEW.tracker.screenshot.changed = true;
    }
  } catch (error) {
    console.warn("Screenshot Error:", error.message);
  } finally {
    WEBVIEW.tracker.screenshot.capturing = false;
  }
};

/**
 * Generates a html template for a spinning loader.
 *
 * @param {string} theme - The theme used for spinner colors.
 * @param {number} [size] - The size of the circle.
 * @param {number} [speed] - The rotation speed of the circle.
 * @returns {string} A data string with the generated html.
 */
const loaderHtml = (theme, size = 50, speed = 1.0) => {
  const color = {
    dark: { border: "#2A2A2A", spinner: "#03A9F4", background: "#111111" },
    light: { border: "#DCDCDC", spinner: "#03A9F4", background: "#FAFAFA" },
  }[theme];
  const html = `
    <html>
      <head>
        <style>
          body {
            display: flex;
            align-items: center;
            justify-content: center;
            background-color: ${color.background};
          }
          .spinner {
            width: ${size}px;
            height: ${size}px;
            border-radius: 50%;
            border: 4px solid ${color.border};
            border-top-color: ${color.spinner};
            animation: spin ${speed}s linear infinite;
          }
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
        </style>
      </head>
      <body>
        <div class="spinner"></div>
      </body>
    </html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/**
 * Generates a html template for an idle icon.
 *
 * @param {string} theme - The theme used for icon colors.
 * @param {number} [size] - The size of the icon.
 * @returns {string} A data string with the generated html.
 */
const idleHtml = (theme, size = 50) => {
  const color = {
    dark: { icon: "#03A9F4", background: "#111111" },
    light: { icon: "#03A9F4", background: "#FAFAFA" },
  }[theme];
  const html = `
    <html>
      <head>
        <style>
          body {
            display: flex;
            align-items: center;
            justify-content: center;
            background-color: ${color.background};
          }
          .icon {
            width: ${size}px;
            height: ${size}px;
            border-radius: 50%;
            box-shadow: inset ${Math.round(size * 0.3)}px 0 0 0 ${color.icon};
          }
        </style>
      </head>
      <body>
        <div class="icon"></div>
      </body>
    </html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/**
 * Generates a html template for an error page.
 *
 * @param {string} theme - The theme used for text colors.
 * @param {number} code - The error code of the response.
 * @param {string} text - The error text of the response.
 * @param {string} url - The url of the requested page.
 * @returns {string} A data string with the generated html.
 */
const errorHtml = (theme, code, text, url) => {
  const color = {
    dark: { icon: "#FFA500", text: "#E5E5E5", background: "#111111" },
    light: { icon: "#FFA500", text: "#1A1A1A", background: "#FAFAFA" },
  }[theme];
  const html = `
    <html>
      <head>
        <style>
          body {
            display: flex;
            align-items: center;
            text-align: center;
            justify-content: center;
            font-family: sans-serif;
            background-color: ${color.background};
          }
          .icon {
            margin: 0;
            font-size: 5rem;
            color: ${color.icon};
          }
          .title {
            margin: 0;
            color: ${color.text};
          }
          .url {
            color: ${color.text};
          }
          .error {
            color: ${color.text};
          }
        </style>
      </head>
      <body>
        <div>
          <p class="icon">&#9888;</p>
          <h1 class="title">Whoopsie!</h1>
          <p class="url"><strong>Loading:</strong> ${url}</p>
          <p class="error"><strong>Error:</strong> ${text} (${code})</p>
        </div>
      </body>
    </html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/**
 * Interval function that runs at interval boundaries.
 *
 * @param {Function} callback - The function to execute.
 * @param {number} ms - The interval time in milliseconds.
 * @returns {void}
 */
const interval = (callback, ms) => {
  const delay = ms - (Date.now() % ms);
  setTimeout(() => {
    callback();
    setInterval(callback, ms);
  }, delay);
};

module.exports = {
  init,
  update,
};
