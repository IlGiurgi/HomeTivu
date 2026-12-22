/*
 * Nucleo dell'app: pila delle schermate, gestione dei tasti, sessione Xtream e cache dei contenuti.
 *
 * Ogni schermata registrata è un oggetto con:
 *   el                 elemento <section> della schermata
 *   enter(params)      chiamata quando la schermata viene aperta
 *   pause()            (opz.) quando sopra si apre un'altra schermata
 *   resume()           (opz.) quando si torna alla schermata da una successiva
 *   leave()            (opz.) quando la schermata viene chiusa
 *   handleKey(action, key) (opz.) restituisce true se ha gestito il tasto
 */
(function (root) {
  'use strict';

  var EXIT_CONFIRM_MS = 2000;
  var DESIGN_WIDTH = 1920;
  var DESIGN_HEIGHT = 1080;
  var MOBILE_MAX_SHORT_SIDE = 600;

  var lastBackAt = 0;
  var guardSeq = 0; // richieste di apertura del player in attesa del controllo sulla TV: vale solo l'ultima

  /** Converte i dati grezzi Xtream in oggetti uniformi usati da liste, preferiti e player. */
  var normalizers = {
    live: function (s) {
      return {
        type: 'live', id: String(s.stream_id), name: s.name || '', icon: s.stream_icon || '',
        num: s.num, categoryId: String(s.category_id)
      };
    },
    vod: function (s) {
      return {
        type: 'vod', id: String(s.stream_id), name: s.name || '', icon: s.stream_icon || '',
        ext: s.container_extension || 'mp4', rating: s.rating, categoryId: String(s.category_id)
      };
    },
    series: function (s) {
      return {
        type: 'series', id: String(s.series_id), name: s.name || '', icon: s.cover || '',
        rating: s.rating, categoryId: String(s.category_id)
      };
    }
  };

  var App = {
    client: null,
    session: null, // {user_info, server_info}
    settings: Storage.getSettings(),
    screens: {},
    stack: [],
    cache: {},

    register: function (name, screen) {
      this.screens[name] = screen;
    },

    current: function () {
      return this.stack[this.stack.length - 1] || null;
    },

    /** Apre una schermata sopra quella corrente. */
    show: function (name, params) {
      // Telefono: un solo flusso per abbonamento. Se una TV sta già riproducendo, il provider bloccherebbe
      // la seconda connessione: non si apre il player e si avvisa.
      if (name === 'player' && !Platform.isTV && Home.configured() && !(params && params.guarded)) {
        var self = this;
        var seq = ++guardSeq;
        Remote.tvPlaying().then(function (tv) {
          if (seq !== guardSeq) return; // doppio tocco: il player si apre una volta sola
          if (tv) {
            UI.toast('La TV sta guardando "' + tv.state + '": con due connessioni il provider ti blocca. ' +
              'Usa "Comanda la TV" o ferma prima la TV.', 7000);
            return;
          }
          self.show(name, Object.assign({}, params, { guarded: true }));
        });
        return;
      }
      var previous = this.current();
      if (previous) previous.lastFocus = Nav.current;
      if (previous && previous.pause) previous.pause();
      this.activate(this.screens[name]);
      this.stack.push(this.screens[name]);
      this.screens[name].enter(params || {});
    },

    /** Dopo il login: Home a riquadri sulla TV, altrove direttamente la lista (sezione di "Apri all'avvio"). */
    openHome: function () {
      if (root.FavSync) root.FavSync.start();
      this.reset(Platform.isTV ? 'launcher' : 'browse', { boot: true });
    },

    /** Sostituisce l'intera pila con una schermata (es. login -> home). */
    reset: function (name, params) {
      while (this.stack.length) {
        var screen = this.stack.pop();
        if (screen.leave) screen.leave();
      }
      this.show(name, params);
    },

    back: function () {
      if (this.stack.length > 1) {
        var closing = this.stack.pop();
        if (closing.leave) closing.leave();
        var previous = this.current();
        this.activate(previous);
        if (previous.resume) previous.resume();
        if (previous.lastFocus && Nav.isFocusable(previous.lastFocus)) Nav.focus(previous.lastFocus);
        else Nav.ensureFocus();
        return;
      }
      var now = Date.now();
      if (now - lastBackAt < EXIT_CONFIRM_MS) {
        this.exit();
      } else {
        lastBackAt = now;
        UI.toast('Premi di nuovo INDIETRO per uscire');
      }
    },

    activate: function (screen) {
      Object.keys(this.screens).forEach(function (key) {
        var s = this.screens[key];
        s.el.classList.toggle('active', s === screen);
      }, this);
      Nav.setRoot(screen.el);
    },

    exit: function () {
      Player.stop();
      if (Platform.isAndroidApp) {
        Platform.plugin('App').exitApp();
        return;
      }
      try {
        root.tizen.application.getCurrentApplication().exit();
      } catch (e) {
        UI.toast('Uscita disponibile solo sulla TV o nell\'app');
      }
    },

    /** Login: verifica le credenziali e salva l'account. */
    /**
     * Login: verifica le credenziali e salva l'account. Se il server non risponde riprova con l'altro
     * protocollo (https <-> http) e, se funziona, salva quello.
     */
    login: function (account) {
      return authenticate(account.server).catch(function (err) {
        var alternate = Xtream.alternateServer(account.server);
        if (!err.network || !alternate) throw err;
        return authenticate(alternate).catch(function () {
          err.triedBoth = true;
          throw err;
        });
      });

      function authenticate(server) {
        var client = new Xtream.Client({ server: server, username: account.username, password: account.password });
        return client.authenticate().then(function (session) {
          App.client = client;
          App.session = session;
          App.cache = {};
          Storage.setAccount({
            server: client.server, username: account.username, password: account.password,
            insecureTls: account.insecureTls
          });
          return session;
        });
      }
    },

    logout: function () {
      Player.stop();
      Storage.clearAccount();
      if (Platform.isAndroidApp) Platform.plugin('ServerTrust').setAllowedHost({ host: null });
      this.client = null;
      this.session = null;
      this.cache = {};
      this.reset('login', {});
    },

    /** Categorie e contenuti di un tipo ('live' | 'vod' | 'series'), scaricati una volta per sessione. */
    loadSection: function (type) {
      var cache = this.cache;
      if (!cache[type]) {
        cache[type] = Promise.all([
          this.client.getCategories(type),
          this.client.getStreams(type)
        ]).then(function (results) {
          return {
            categories: results[0].map(function (c) {
              return { id: String(c.category_id), name: c.category_name || '' };
            }),
            items: results[1].map(normalizers[type])
          };
        });
        cache[type].catch(function () { delete cache[type]; });
      }
      return cache[type];
    },

    clearCache: function () {
      this.cache = {};
    },

    streamUrl: function (item) {
      if (item.type === 'live') return this.client.liveUrl(item.id, this.settings.liveFormat);
      if (item.type === 'vod') return this.client.vodUrl(item.id, item.ext);
      return this.client.episodeUrl(item.id, item.ext);
    },

    /**
     * Feed di riserva di un canale live: gli altri canali con lo stesso nome (altre qualità o backup) e, per ultimo,
     * lo stesso canale nell'altro formato (TS/HLS) se l'abbonamento lo consente. [{url, label, item?}] (item: il canale, assente per l'altro formato)
     */
    alternateFeeds: function (item, channels, limit) {
      var feeds = Xtream.findAlternates(item, channels, limit).map(function (other) {
        return { url: App.streamUrl(other), label: other.name, item: other };
      });
      var format = this.settings.liveFormat === 'm3u8' ? 'ts' : 'm3u8';
      var allowed = (this.session && this.session.user_info && this.session.user_info.allowed_output_formats) || [];
      if (allowed.indexOf(format) !== -1) {
        feeds.push({ url: this.client.liveUrl(item.id, format), label: item.name + (format === 'm3u8' ? ' (HLS)' : ' (TS)') });
      }
      return feeds;
    },

    saveSettings: function () {
      Storage.setSettings(this.settings);
      Player.setUserAgent(this.settings.userAgent);
      applyApiUserAgent();
    }
  };
  Player.setUserAgent(App.settings.userAgent);

  /** Solo nell'app Android le richieste API sono native e accettano lo User-Agent scelto nelle Impostazioni. */
  function applyApiUserAgent() {
    var names = { vlc: 'VLC/3.0.20 LibVLC/3.0.20', smarters: 'IPTVSmartersPro' };
    Xtream.setApiUserAgent(Platform.isAndroidApp ? names[App.settings.userAgent] : '');
  }
  applyApiUserAgent();

  function onKeyDown(event) {
    var key = Keys.parse(event);
    var active = root.document.activeElement;

    // Mentre si scrive in un campo di testo i tasti vanno al campo, tranne quelli per uscirne.
    if (active && active.tagName === 'INPUT') {
      var leave = key.action === 'enter' || key.action === 'done' || key.action === 'cancel' ||
        key.action === 'up' || key.action === 'down' ||
        (key.action === 'back' && event.keyCode !== 8);
      if (!leave) return;
      active.blur();
      event.preventDefault();
      if (key.action !== 'up' && key.action !== 'down') return;
    }

    if (!key.action) return;
    event.preventDefault();
    App.handleAction(key.action, key);
  }

  /** Esegue un'azione del telecomando (anche da mouse): prima la schermata, poi il comportamento standard. */
  App.handleAction = function (action, key) {
    var screen = App.current();
    if (!screen) return;
    if (root.HomePopup && root.HomePopup.handleKey(action)) return;
    if (root.Matches && root.Matches.handleKey(action)) return;
    if (screen.handleKey && screen.handleKey(action, key || { action: action, digit: null })) return;

    switch (action) {
      case 'left':
      case 'right':
      case 'up':
      case 'down':
        Nav.move(key.action);
        break;
      case 'enter':
        if (Nav.current && typeof Nav.current.onSelect === 'function') Nav.current.onSelect();
        break;
      case 'back':
        App.back();
        break;
    }
  };

  /**
   * Adatta il layout 1920x1080 alla finestra, centrandolo (sulla TV la scala è 1).
   * Sui telefoni (lato corto < 600px) usa invece il layout "mobile" responsive, senza scala.
   */
  function fitToWindow() {
    // clientWidth/Height e non innerWidth/Height: sui browser mobili innerWidth viene gonfiato dal
    // contenuto largo 1920px e l'app finirebbe fuori schermo.
    var viewport = root.document.documentElement;
    var width = viewport.clientWidth || root.innerWidth;
    var height = viewport.clientHeight || root.innerHeight;
    var mobile = !Platform.isTV && Math.min(width, height) < MOBILE_MAX_SHORT_SIDE;
    viewport.classList.toggle('mobile', mobile);
    if (mobile) {
      root.document.getElementById('app').style.transform = '';
      Nav.scale = 1;
      return;
    }
    var scale = Math.min(width / DESIGN_WIDTH, height / DESIGN_HEIGHT);
    var x = Math.max(0, (width - DESIGN_WIDTH * scale) / 2);
    var y = Math.max(0, (height - DESIGN_HEIGHT * scale) / 2);
    root.document.getElementById('app').style.transform =
      'translate(' + x + 'px, ' + y + 'px) scale(' + scale + ')';
    Nav.scale = scale;
  }

  function start() {
    Keys.register();
    fitToWindow();
    // Sulla TV la finestra non cambia mai: la tastiera a schermo la riduce soltanto, e rifare la scala
    // rimpicciolirebbe tutta l'app con bordi neri ai lati mentre si scrive.
    root.addEventListener('resize', function () { if (!Platform.isTV) fitToWindow(); });
    root.document.addEventListener('keydown', onKeyDown);
    root.document.addEventListener('visibilitychange', function () {
      if (root.document.hidden) Player.suspend();
      else Player.restore();
    });
    if (Platform.isAndroidApp) {
      // Tasto Indietro di Android: chiude prima la tastiera, poi si comporta come INDIETRO del telecomando.
      Platform.plugin('App').addListener('backButton', function () {
        var active = root.document.activeElement;
        if (active && active.tagName === 'INPUT') active.blur();
        else App.handleAction('back');
      });
    }

    var account = Storage.getAccount();
    if (!account) {
      App.show('login', {});
      return;
    }
    UI.withLoader(App.login(account)).then(function () {
      App.openHome();
    }, function (err) {
      App.show('login', { account: account, error: err.message });
    });
  }

  root.App = App;
  root.addEventListener('load', start);
})(this);
