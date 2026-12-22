/*
 * Comunica a Home Assistant cosa si sta guardando: un sensore (es. sensor.hometivu_ue49mu6500) con il canale
 * come stato e programma, tipo e feed come attributi, da usare nelle automazioni.
 *
 * Il sensore si crea con POST /api/states: Home Assistant lo dimentica al riavvio, per questo
 * l'app lo rimanda a ogni cambio e comunque ogni pochi minuti.
 * Attivo solo sulla TV con Home Assistant collegato (Impostazioni → Casa), disattivabile.
 */
(function (root) {
  'use strict';

  var HEARTBEAT_MS = 5 * 60000;
  var OFF = 'spento';
  // Home Assistant spento o token rifiutato: si riprova con pause crescenti, mai subito.
  var RETRY_MIN_MS = 5000;
  var RETRY_MAX_MS = 5 * 60000;

  var last = null; // ultimo stato inviato {state, attributes}
  var lastJson = '';
  var lastSent = 0;
  var sending = false;
  var retryTimer = null;
  var retryDelay = RETRY_MIN_MS;

  /** Nome del modello della TV in minuscolo (ue49mu6500), per distinguere un sensore per TV. */
  function deviceSlug() {
    var model = '';
    try { model = root.webapis.productinfo.getRealModel(); } catch (e) { /* API assente */ }
    if (!model) {
      try { model = root.webapis.productinfo.getModel(); } catch (e) { /* API assente */ }
    }
    var slug = String(model || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    return slug || 'tv';
  }

  var entityId = 'sensor.hometivu_' + deviceSlug();

  function enabled() {
    return Platform.isTV && Home.configured() && Storage.getHome().report !== false;
  }

  function send(force) {
    if (!last || sending || !enabled()) return;
    var json = JSON.stringify(last);
    if (!force && (json === lastJson || retryTimer)) return; // in attesa dopo un errore: il nuovo tentativo manderà lo stato più recente
    clearTimeout(retryTimer);
    retryTimer = null;
    sending = true;
    // "aggiornato" cambia a ogni invio (anche al battito): il telefono lo usa per capire se la TV è ancora viva.
    // Non entra nel confronto "è cambiato?" (json), altrimenti ogni controllo sembrerebbe una novità.
    var payload = { state: last.state, attributes: Object.assign({}, last.attributes, { aggiornato: new Date().toISOString(), collegamento: (root.Home && root.Home.status.ws) || '', ultimo_comando: (root.Remote && root.Remote.last) || '', registro: root.Netlog ? root.Netlog.lines(40).join('\n') : '', primo_rifiuto: root.Netlog ? root.Netlog.firstRefusal() : '' }) };
    Home.request('/api/states/' + entityId, payload).then(function () {
      lastJson = json;
      lastSent = Date.now();
      sending = false;
      retryDelay = RETRY_MIN_MS;
      if (JSON.stringify(last) !== lastJson) send(false); // cambiato mentre si inviava
    }, function () {
      sending = false;
      retryTimer = setTimeout(function () {
        retryTimer = null;
        send(false);
      }, retryDelay);
      retryDelay = Math.min(RETRY_MAX_MS, retryDelay * 2);
    });
  }

  var Watching = {
    entityId: entityId,

    /** All'apertura dell'app: la TV si annuncia a Home Assistant come "spento", senza toccare uno stato già inviato. */
    announce: function () {
      if (!last) this.update(null);
    },
    enabled: enabled,

    /** Rimanda subito lo stato (es. dopo un cambio di collegamento o un comando ricevuto): serve alla diagnosi da Home Assistant. */
    touch: function () { send(true); },

    /**
     * @param {Object|null} info {item, status, program, next, feed}; null = non si guarda niente
     */
    update: function (info) {
      if (root.Cinema) root.Cinema.onWatching(info);
      var attributes = { friendly_name: 'HomeTivu ' + (String(Storage.getHome().tvName || '').trim() || deviceSlug().toUpperCase()), icon: 'mdi:television-play' };
      var state = OFF;
      if (info && info.item) {
        var it = info.item;
        state = it.name || OFF;
        attributes.tipo = it.type === 'live' ? 'canale' : it.type === 'vod' ? 'film' : 'episodio';
        attributes.stato = info.status || '';
        if (it.num) attributes.numero = it.num;
        if (it.icon) attributes.entity_picture = it.icon;
        if (info.program) {
          attributes.programma = info.program.title;
          attributes.inizio = new Date(info.program.start).toISOString();
          attributes.fine = new Date(info.program.end).toISOString();
        }
        if (info.next) attributes.dopo = info.next.title;
        if (info.feed) attributes.feed = info.feed;
      }
      // Home Assistant accetta stati fino a 255 caratteri.
      last = { state: String(state).slice(0, 255), attributes: attributes };
      send(false);
    }
  };

  setInterval(function () {
    if (last && Date.now() - lastSent > HEARTBEAT_MS) send(true);
  }, 60000);

  root.Watching = Watching;
})(this);
