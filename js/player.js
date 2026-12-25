// ── PROGRESSIVES SPULEN ──────────────────────────────────────────
var _seek = { active: false, target: 0, holdStart: 0, timer: null };
// Timeshift/Catchup: weiteste abrufbare Stelle in s ab Sendungsbeginn - bei einer
// laufenden Sendung "jetzt" minus etwas Abstand (der Server liefert die Zukunft nicht)
function _catchupMaxSec(s){
  var total = (s.cu_durationMin || 0) * 60;
  var live = Math.floor((Date.now() - s.cu_startMs) / 1000) - 90;
  return Math.max(0, Math.min(total - 30, live));
}

// fixedStep: feste Schrittweite (Doppeltipp am Handy) statt der Tasten-Logik
function progressiveSeek(dir, fixedStep){
  if(typeof BingeMode !== 'undefined' && BingeMode._active) return;
  var now = Date.now();
  var isCatchup = S.playerType === 'catchup' && S.currentStream;
  var curTime = isCatchup ? (S.currentStream.cu_offsetSec + (Player.vid.currentTime||0)) : (Player.vid.currentTime||0);
  var dur = isCatchup ? _catchupMaxSec(S.currentStream) : (Player.vid.duration||0);

  if(!dur) return;

  if(!_seek.active) {
    _seek.active = true;
    _seek.target = curTime;
    _seek.holdStart = now;
    Player.showControls();
  }

  // YouTube-Logik: Erste 2 Sekunden -> 10s Schritte. Danach -> 60s Schritte
  var holdTime = now - _seek.holdStart;
  var step = fixedStep || ((holdTime > CONFIG.SEEK_HOLD_THRESHOLD) ? CONFIG.SEEK_FAST_STEP : CONFIG.SEEK_NORMAL_STEP);

  _seek.target += dir * step;
  _seek.target = Math.max(0, Math.min(dur, _seek.target));

  var diff = _seek.target - curTime;
  var sign = diff > 0 ? '+' : '';
  showToast('Suchen: ' + sign + Math.round(diff) + 's (OK drücken)', 3000);

  Player._updateProgressUI(_seek.target, dur);

  clearTimeout(_seek.timer);
  _seek.timer = setTimeout(commitSeek, CONFIG.SEEK_AUTO_COMMIT_MS); // Automatisches Anwenden
}

function commitSeek(){
  if(!_seek.active) return;
  _seek.active = false;
  clearTimeout(_seek.timer);
  $('toast').classList.remove('show');
  
  var isCatchup = S.playerType === 'catchup' && S.currentStream;
  if (isCatchup) {
     // Adresse nur minutengenau: in Spulrichtung auf die nächste volle Minute, sonst lädt ein
     // kurzer Sprung dieselbe Stelle neu
     var cs = S.currentStream, from = cs.cu_offsetSec + Math.floor(Player.vid.currentTime || 0);
     var abs = cs.cu_startMs / 1000 + _seek.target, minAbs = _seek.target >= from ? Math.ceil(abs / 60) * 60 : Math.floor(abs / 60) * 60;
     cs.cu_offsetSec = Math.max(0, Math.min(_catchupMaxSec(cs), minAbs - cs.cu_startMs / 1000));
     showToast('Lade Stream...', 1000);
     Player.play(null, S.currentStream, 'catchup');
  } else {
     if(Player.vid.duration) Player.vid.currentTime = _seek.target;
  }
  Player.showControls();
}

// ── PLAYER ────────────────────────────────────────────────────────
// Laufende Sendung in der EPG-Liste mittig zeigen - nur die Liste scrollen
// (scrollIntoView verschob auch die ganze App-Fläche)
function _centerEpgNow(box){
  var el = box.querySelector('.now'); if(!el) return;
  var b = box.getBoundingClientRect(), r = el.getBoundingClientRect(), k = box.offsetHeight / (b.height || 1);
  box.scrollTop += ((r.top - b.top) - (b.height - r.height) / 2) * k;
}

var Player = {
  hls:null, mpegts:null, vid:null, _osdTimer:null, _brTimer:null, _clockTimer:null, _bitrate:0,
  _lastPlayedId: null, _retriedLive: false, _suspended: false, _resumeStream: null, _resumeType: null,
  get _subPanelOpen() { return S.subPanelOpen; }, set _subPanelOpen(v) { S.subPanelOpen = v; },
  get _audioPanelOpen() { return S.audioPanelOpen; }, set _audioPanelOpen(v) { S.audioPanelOpen = v; },

  init:function(){
    this.vid=$('video-el');
    this._bindVideoEvents();
    var self=this;
    var updateClocks = function(){
      var t = fmtClock();
      var dt = fmtDateClock();
      if($('osd-clock')) $('osd-clock').textContent = t;
      if($('nav-clock')) $('nav-clock').textContent = Settings.clock === 'time' ? t : dt;
    };
    updateClocks();
    this._clockTimer=setInterval(updateClocks, CONFIG.CLOCK_INTERVAL);
    // Bitraten-Überwachung
    this._brTimer=setInterval(function(){ self._checkBitrate(); }, CONFIG.BITRATE_INTERVAL);
  },

  _bindVideoEvents:function(){
    var self=this;
    // Puffer-Indikator
    this.vid.addEventListener('waiting',function(){
      $('buf-overlay').classList.remove('hidden');
      $('buf-info').textContent='Buffering…';
    });
    this.vid.addEventListener('playing',function(){
      Player.syncBackground();
      // Tonspuren/Untertitel kennt der Player oft erst kurz nach dem Start
      if(!Player._autoDone){ setTimeout(function(){ Player._autoTracks(); }, 1200); setTimeout(function(){ Player._autoTracks(); }, 4000); }
      $('buf-overlay').classList.add('hidden');
      $('btn-pp-vod').innerHTML='&#10074;&#10074;';
    });
    this.vid.addEventListener('pause',function(){
      Player.syncBackground();
      $('btn-pp-vod').innerHTML='&#9654;';
    });
    this.vid.addEventListener('loadedmetadata',function(){
      var w=Player.vid.videoWidth,h=Player.vid.videoHeight;
      if(w&&h) Player._updateBadges();
      Player.applyAspect();
    });
    // Auflösungswechsel im laufenden Stream
    this.vid.addEventListener('resize',function(){ Player.applyAspect(); });
    this.vid.addEventListener('timeupdate',function(){
      if(_seek.active) return; // WICHTIG: Überschreibe die Leiste nicht, wenn gespult wird
      if(S.playerType === 'catchup' && S.currentStream && S.currentStream.cu_durationMin) {
         var realSec = S.currentStream.cu_offsetSec + Math.floor(Player.vid.currentTime || 0);
         var totalSec = S.currentStream.cu_durationMin * 60;
         Player._updateProgressUI(realSec, totalSec);
         return;
      }
      if(!Player.vid.duration) return;
      if(Player.vid.currentTime > 0) Player._vodPos = Player.vid.currentTime;   // für das Neu-Öffnen nach Abbruch
      Player._updateProgressUI(Player.vid.currentTime, Player.vid.duration);
      Player._updateIntroBtn();
      
      // Binge-Modus 90 Sekunden vor Ende starten
      if(S.playerType === 'series' && !S._bingeTriggered && !BingeMode._active && Player.vid.duration > 75) {
        if(Player.vid.duration - Player.vid.currentTime <= 75) {
          S._bingeTriggered = true;
          var nextIdx = S.currentEpIdx + 1;
          if(nextIdx < S.currentEpsArray.length) BingeMode.start();
        }
      }

      if(S.playerType!=='live'&&S.currentStream){
        var id=S.playerType==='series'?(S.currentStream.episode_id||S.currentStream.series_id):S.currentStream.stream_id;
        var ct=Math.floor(Player.vid.currentTime);
        // Einstellung "Als gesehen markieren ab": Fortsetzen-Eintrag schon vor dem Ende löschen
        var wp=+Settings.watchedPct||100;
        if(wp<100&&!S._watchedMarked&&Player.vid.currentTime/Player.vid.duration*100>=wp){ S._watchedMarked=true; Player._clearResume(); }
        if(ct>10&&!S._watchedMarked&&ct%CONFIG.RESUME_SAVE_INTERVAL===0){
          S.resume[id]=ct; saveResume();
          if(typeof ContinueDur !== 'undefined') ContinueDur.set(id, Player.vid.duration);   // Länge für den Weiterschauen-Balken
          // Für Serien zusätzlich pro series_id einen Eintrag mit Metadaten ablegen,
          // damit der Weiterschauen-Tab ohne erneuten Serien-Info-Fetch rendern kann.
          if(S.playerType==='series'){
            var cs = S.currentSeriesStream || {};
            var sid = String(cs.series_id || S.currentStream.series_id || '');
            if(sid){
              S.resumeSeries = S.resumeSeries || {};
              S.resumeSeries[sid] = {
                series_id: sid,
                episode_id: S.currentStream.episode_id || '',
                episode_num: (S.currentEpsArray && S.currentEpsArray[S.currentEpIdx] && S.currentEpsArray[S.currentEpIdx].episode_num) || (S.currentEpIdx+1),
                season_num: S.seriesSeasonsArr ? S.seriesSeasonsArr[S.cursors.season] : '',
                ep_idx: S.currentEpIdx,
                season_idx: S.cursors.season,
                name: cs.name || S.currentStream.name || '',
                cover: cs.cover || cs.stream_icon || '',
                // Für Weiterschauen: Folgentitel und Länge (Fortschritt, "noch x Min")
                ep_title: (S.currentEpsArray && S.currentEpsArray[S.currentEpIdx] && S.currentEpsArray[S.currentEpIdx].title) || '',
                dur: Math.floor(Player.vid.duration) || 0,
                pos: ct,
                ts: Date.now()
              };
              if(typeof saveResumeSeries === 'function') saveResumeSeries();
            }
          }
        }
      }
    });
    this.vid.addEventListener('ended',function(){
      // webOS 26: der TV-Player hält Live-.ts nach wenigen Sekunden für "zu Ende" -
      // ab dann auf diesem Gerät Live-.ts immer über mpegts.js abspielen
      // (beendet der Anbieter die Verbindung unter mpegts.js, einfach neu verbinden)
      var tsLive = S.playerType==='live' && S.currentStream && S.playerVisible && Player._src && /\.ts(\?|$)/.test(Player._src.url||'');
      if(tsLive && (Player.mpegts || Player._mpegtsOk()) && (Player._mpRetries = (Player._mpRetries||0) + 1) <= 3){
        if(!Player.mpegts){
          Logger.info('[Player] Live-Stream endete im TV-Player, wechsle auf mpegts.js');
          try { localStorage.setItem('xcp_ts_mse', '1'); } catch(e) {}
        }
        Player._keepPanels = true;
        try { Player.play(API.liveUrl(S.currentStream), S.currentStream, 'live'); } finally { Player._keepPanels = false; }
        return;
      }
      Player._clearResume();
      if(S.playerType==='series'){
        if(S._bingeCancelled || !+Settings.bingeSecs) {
            Player.close(); // Zurück zur Episodenübersicht
        } else {
            var nextIdx = S.currentEpIdx + 1;
            if(nextIdx < S.currentEpsArray.length) Player.nextEp();
            else { showToast('Letzte Folge der Staffel', 2500); Player.close(); }   // zurück zur Episodenübersicht statt schwarzem Bild
        }
      } else if(S.playerType==='vod'){
        Player.close(); // Film fertig → zurück
      } else if (S.playerType==='catchup' && S.currentStream) {
         var realSec = S.currentStream.cu_offsetSec + Math.floor(Player.vid.currentTime || 0);
         if (realSec < _catchupMaxSec(S.currentStream) - 30) {
             S.currentStream.cu_offsetSec = realSec;
             Player.play(null, S.currentStream, 'catchup'); // Auto-Resume nach 3 Min LG-Bug
         } else {
             Player.close(); // Wirklich beendet -> Zurück
         }
      }
    });
    this.vid.addEventListener('pause',function(){ Player._pausedAt = Date.now(); });
    this.vid.addEventListener('playing',function(){ Player._pausedAt = 0; });
    this.vid.addEventListener('error',function(e){ 
      // Verbesserte Fehlermeldungen
      var elapsed = Date.now() - (_streamLoadStart||Date.now());
      
      // Automatischer Neuversuch für Live-TV bei schnellem Abbruch (z.B. Decoder-Absturz nach Profilwechsel)
      if(S.playerType === 'live' && elapsed < 8000 && !Player._retriedLive) {
          Logger.info("[Player] Auto-retrying live stream once...");
          Player._retriedLive = true;
          setTimeout(function(){
              if(S.currentStream && S.playerVisible && S.playerType === 'live') {
                  // Offene Senderliste/EPG stehen lassen - der Neuversuch passiert im Hintergrund
                  Player._keepPanels = true;
                  try { Player.play(API.liveUrl(S.currentStream), S.currentStream, 'live'); } finally { Player._keepPanels = false; }
              }
          }, 1500);
          return; // Fehler-Toast für den ersten Versuch stummschalten
      }

      var ve = Player.vid.error;
      var errCode = ve ? ve.code : 0;
      var errMsg = 'Stream lädt nicht';
      var errDetail = '';
      if(elapsed > 8000) errDetail = 'Timeout nach ' + Math.round(elapsed/1000) + 's';
      if(errCode === 2) { errMsg = 'Netzwerkfehler'; errDetail = 'Verbindung unterbrochen'; }
      else if(errCode === 3) { errMsg = 'Dekodierfehler'; errDetail = 'Format nicht unterstützt'; }
      else if(errCode === 4) { errMsg = 'Stream nicht verfügbar'; errDetail = errDetail || 'URL ungültig oder nicht autorisiert'; }
      if(Player.hls && Player.hls.networkError) {
        var ne = Player.hls.networkError;
        if(ne && ne.response) {
          var status = ne.response.code;
          if(status === 404) errDetail = '404 Not Found';
          else if(status === 403 || status === 401) errDetail = 'Nicht autorisiert ('+status+')';
          else if(status === 0) errDetail = 'Timeout nach ' + Math.round(elapsed/1000) + 's';
          else errDetail = 'HTTP ' + status;
        }
      }
      // Filme/Serien: Anbieter trennen die Verbindung nach längerer Pause - an der
      // letzten Position neu öffnen statt den Fehler zu zeigen. Bis zu drei Versuche je
      // Stelle mit wachsendem Abstand: bei nur einer erlaubten Verbindung gilt die alte
      // beim Anbieter oft noch einige Sekunden als belegt
      if((S.playerType==='vod'||S.playerType==='series') && Player._vodPos > 0){
          var at = Math.floor(Player._vodPos);
          if(Player._vodRetryAt !== at){ Player._vodRetryAt = at; Player._vodRetries = 0; }
          if(Player._vodRetries < 3){
              var wait = [1000, 4000, 10000][Player._vodRetries++];
              Logger.info('[Player] VOD-Fehler, öffne neu bei ' + Player._vodPos + 's (Versuch ' + Player._vodRetries + ')');
              $('buf-overlay').classList.remove('hidden');
              $('buf-info').textContent = 'Verbindung wird wiederhergestellt …';
              setTimeout(function(){ if(S.playerVisible) Player._reopenAt(Player._vodPos); }, wait);
              return;
          }
      }
      showStreamError(errMsg, errDetail);
      
      if (S.playerType==='catchup' && S.currentStream) {
         var realSec = S.currentStream.cu_offsetSec + Math.floor(Player.vid.currentTime || 0);
         if (realSec < _catchupMaxSec(S.currentStream) - 30 && S.currentStream._cuRetryAt !== realSec) {
             S.currentStream._cuRetryAt = realSec;     // nur ein Neuversuch je Stelle, sonst endlos bei abgelehnten Adressen
             S.currentStream.cu_offsetSec = realSec;
             setTimeout(function(){ Player.play(null, S.currentStream, 'catchup'); }, 1500);
         }
      }
    });
  },

  restart:function(){
    var isCatchup = S.playerType === 'catchup' && S.currentStream;
    if (isCatchup) {
       S.currentStream.cu_offsetSec = 0;
       showToast('Lade Stream...', 1000);
       this.play(null, S.currentStream, 'catchup');
    } else {
       if (this.vid.duration) this.vid.currentTime = 0;
    }
    this.showControls();
  },

  // Sender (oder sein Duplikat) mit Archiv für Timeshift - sonst null
  timeshiftStream: function() {
    var s = S.currentStream;
    if (S.playerType !== 'live' || !s) return null;
    var archiveDays = parseInt(s.tv_archive_duration || 0);
    if (archiveDays > 0 || s.tv_archive == 1) return s;
    var base = _baseName(s.name), all = S.streams || [];
    for (var k = 0; k < all.length; k++) if (all[k].tv_archive == 1 && _baseName(all[k].name) === base) return all[k];
    return null;
  },
  startLiveTimeshift: function() {
    if (S.playerType !== 'live') return;
    var s = S.currentStream;
    if (!s) return;

    var archiveDays = parseInt(s.tv_archive_duration || 0);
    var targetStream = s;
    if (!archiveDays && s.tv_archive != 1) {
      var base = _baseName(s.name);
      for(var k=0; k<S.streams.length; k++){
        if(S.streams[k].tv_archive == 1 && _baseName(S.streams[k].name) === base){
          archiveDays = parseInt(S.streams[k].tv_archive_duration||0);
          targetStream = S.streams[k];
          break;
        }
      }
    }
    if (archiveDays <= 0 && targetStream.tv_archive != 1) {
      showToast('Dieser Sender unterstützt kein Catchup/Timeshift', 2000);
      return;
    }

    var nowSec = Date.now() / 1000;
    var curProg = null;
    if (EpgData.loaded) {
      var epgId = EpgData.findId(targetStream);
      if (epgId && EpgData.programmes[epgId]) {
        var progs = EpgData.programmes[epgId];
        for (var i=0; i<progs.length; i++) {
          var st = progs[i].start.getTime()/1000;
          var sp = progs[i].stop.getTime()/1000;
          if (st <= nowSec && sp > nowSec) { curProg = progs[i]; break; }
        }
      }
    }
    if (!curProg) {
      var cce = findCurrentEpg(targetStream.stream_id, nowSec);
      if (cce) {
        curProg = {
          start: new Date(getTs(cce, 'start') * 1000),
          stop: new Date(getTs(cce, 'stop') * 1000),
          title: b64dec(cce.title||'')
        };
      }
    }

    if (!curProg) {
      // Kein EPG: Fenster der letzten 3 Stunden (bzw. des Archivs), Start kurz vor jetzt -
      // zurückspulen geht dann wie gewohnt
      var winMin = Math.min(180, (archiveDays > 0 ? archiveDays * 24 * 60 : 180));
      curProg = { start: new Date(Math.floor(Date.now() / 60000 - winMin) * 60000), stop: new Date(Math.ceil(Date.now() / 60000) * 60000), title: 'Timeshift', noEpg: true };
    }

    var startMs = curProg.start.getTime();
    var stopMs = curProg.stop.getTime();
    var durationMin = Math.ceil((stopMs - startMs) / 60000);
    var elapsedSec = Math.floor(nowSec - (startMs / 1000));

    var cuStream = Object.assign({}, targetStream);
    cuStream.name = (s.name || 'Live') + ' - ' + (curProg.title || 'Timeshift');
    cuStream.stream_id = targetStream.stream_id + '_cu_' + Math.floor(startMs/1000);
    cuStream.cu_original_id = targetStream.stream_id;
    cuStream.cu_startMs = startMs;
    cuStream.cu_durationMin = durationMin;
    cuStream.cu_offsetSec = curProg.noEpg ? Math.max(0, elapsedSec - 300) : Math.max(0, elapsedSec - 5);

    _catchupJustStarted = Date.now();
    if(S.epgOpen) this.toggleEpg();
    if(S.chListOpen) this.toggleChList();
    showToast('Starte Timeshift...', 1500);
    this.play(null, cuStream, 'catchup');
  },

  _updateProgressUI: function(cur, tot) {
    if(!tot) return;
    var pct = Math.max(0, Math.min(100, (cur / tot * 100))).toFixed(2);
    // DOM-Referenzen nur einmalig abfragen und cachen (Performance-Boost)
    if(!this._uiCached) {
       this._ui = { fill: $('seek-fill'), thumb: $('seek-thumb'), cur: $('pc-cur-t'), tot: $('pc-tot-t') };
       this._uiCached = true;
    }
    if(this._ui.fill) this._ui.fill.style.width = pct + '%';
    if(this._ui.thumb) this._ui.thumb.style.left = 'calc(' + pct + '% - 12px)';
    if(this._ui.cur) this._ui.cur.textContent = fmtDur(cur);
    if(this._ui.tot) this._ui.tot.textContent = fmtDur(tot);
  },

  _checkBitrate:function(){
    if(!this.hls||!S.playerVisible) return;
    this._updateBadges();
  },

  play:function(url,stream,type){
    // Einstellung "Angefangene Titel": fragen bzw. immer von vorn
    this._startFresh = !!(this._resumeDecided && this._resumeFresh);
    if(type !== 'live' && type !== 'catchup' && Settings.resumeMode !== 'auto' && !this._resumeDecided && !this._forceStartAt){
      var rid0 = type==='series' ? (stream.episode_id||stream.series_id) : stream.stream_id;
      var pos0 = S.resume[rid0];
      if(pos0 > 0){
        if(Settings.resumeMode === 'never'){ this._startFresh = true; }
        else {
          var self0 = this;
          showConfirm('Weiterschauen', 'Bei ' + fmtDur(pos0) + ' fortsetzen oder von vorn beginnen?', 'Fortsetzen', function(yes){
            if(yes === null) return;                       // Zurück: gar nicht starten
            self0._resumeDecided = true; self0._resumeFresh = !yes;
            try { self0.play(url, stream, type); } finally { self0._resumeDecided = false; self0._resumeFresh = false; }
          }, 'Von vorn', true);
          return;
        }
      }
    }
    if(type !== 'live' && Settings.aspectDefault && Settings.aspectDefault !== 'last' && !this._forceStartAt) this._aspect = Settings.aspectDefault;
    _streamLoadStart = Date.now();
    if (this._lastPlayedId !== (stream.stream_id || stream.series_id)) {
       this._retriedLive = false; 
       this._lastPlayedId = stream.stream_id || stream.series_id; this._vodRetryAt = -1; this._mpRetries = 0;
    }
    S._bingeCancelled = false;
    
    // Zapping Historie: Verlassenen Sender speichern, wenn zu neuem Live-Sender gewechselt wird
    if(type==='live' && !ZapHistory._goBackInProgress){
      var prevStream = S.currentStream;
      if(prevStream && prevStream.stream_id && (!stream || prevStream.stream_id !== stream.stream_id)){
        ZapHistory.add(prevStream);
      }
    }
    if (type === 'catchup' && !url) {
       // Die Adresse kennt nur volle Minuten: Position darauf setzen, damit Anzeige und Bild übereinstimmen
       stream.cu_offsetSec = Math.max(0, Math.min(_catchupMaxSec(stream), stream.cu_offsetSec || 0));
       var newStartMs = Math.floor((stream.cu_startMs + stream.cu_offsetSec * 1000) / 60000) * 60000;
       stream.cu_offsetSec = Math.max(0, Math.round((newStartMs - stream.cu_startMs) / 1000));
       var newDurMin = Math.max(1, stream.cu_durationMin - Math.floor(stream.cu_offsetSec / 60));
       url = API.catchupUrl({stream_id: stream.cu_original_id}, API.catchupStart(newStartMs), newDurMin);
    }
    this.destroy();
    S._bingeTriggered = false;
    S._watchedMarked = false;
    this._autoDone = false; this._autoA = false; this._autoS = false; this._introSkipped = false; this._introSecs = 0;
    this._showIntroBar(false);
    S.currentStream=stream; S.playerType=type||S.tab;
    this.applyAspect();
    if(type==='live') buildVariants(stream);
    closeVariantBar();
    this._bitrate = 0; // Bitrate für neuen Stream zurücksetzen
    S.playerVisible=true;
    S._mediaErrorRetries = 0; // Fehler-Counter zurücksetzen
    if(!this._keepPanels) S.epgOpen=false;
    if(!S._keepChList && !this._keepPanels) S.chListOpen=false;   // "Senderliste offen lassen": Liste bleibt beim Umschalten stehen
    if(typeof _updateNavbarVisibility === 'function') _updateNavbarVisibility();
    this._closeSubPanel(); this._activeSubIdx=-1; $('sub-indicator').classList.add('hidden');
    this._closeAudioPanel();
    _seek.count=0; _seek.lastT=0;
    
    if(!this._keepPanels){
      clearFocus(); // Fokus vom VOD/Catchup-Menü entfernen, damit im Live-TV "OK" wieder richtig funktioniert
      S.focusArea = 'player';
    }

    var name=stream.name||stream.title||'', isLive=type==='live';
    $('p-vod-topname').textContent=isLive?'':name;
    $('btn-restart-vod').classList.toggle('hidden', isLive);
    $('btn-next-ep').classList.toggle('hidden', type !== 'series' || S.currentEpIdx + 1 >= S.currentEpsArray.length);
    if($('p-back-btn')) $('p-back-btn').classList.toggle('hidden', isLive);

    $('live-osd').classList.toggle('hidden',!isLive);
    $('live-osd').classList.toggle('compact-osd', Settings.compactOsd);
    $('live-osd').classList.toggle('hide-hints', !Settings.compactOsdHints || document.documentElement.classList.contains('xc-phone'));
    $('ctrl-vod').classList.toggle('hidden',isLive);
    $('vod-info-bar').innerHTML='';

    if(isLive){
      var icon=getStreamLogoWithEpgFallback(stream);
      $('osd-logo').src=icon||''; $('osd-logo').style.display=icon?'block':'none';
      $('osd-logo-ph').style.display=icon?'none':'flex';
      $('osd-ch-name').textContent=name;
      $('osd-show-title').innerHTML=''; $('osd-epg-time').textContent='';
      $('osd-prog-fill').style.width='0%'; $('osd-elapsed').textContent='';
      $('osd-remaining').textContent=''; $('osd-duration').textContent='';
      $('osd-next-row').innerHTML='';
      $('osd-badges').innerHTML='<span class="badge badge-buf">Buffering</span>';
      this.loadEpg(stream);
      this._startOsdClock();
    } else {
      $('seek-fill').style.width='0%'; $('seek-thumb').style.left='-12px';
      $('pc-cur-t').textContent='0:00'; $('pc-tot-t').textContent='0:00';
      setTimeout(function(){ SpatialNav.focusBySelector('#btn-pp-vod'); }, 50);
    }

    var startAt=0;
    if(!isLive){
      var rid=type==='series'?(stream.episode_id||stream.series_id):stream.stream_id;
      if(S.resume[rid] && !this._startFresh) startAt=S.resume[rid];
      if(this._forceStartAt) startAt=this._forceStartAt;
    }
    this._forceStartAt=0; this._vodPos=startAt; this._pausedAt=0;
    this._src={ url:url, stream:stream, type:type };

    var self=this;
    // Zuerst natives HLS versuchen (webOS WebKit unterstützt es)
    var isHlsUrl=(url.indexOf('.m3u8')!==-1||url.indexOf('/live/')!==-1)&&!/\.ts(\?|$)/.test(url);   // .ts (Anbieter ohne m3u8) spielt der Geräteplayer

    var bufF = { short:0.5, normal:1, long:2 }[Settings.buffer] || 1;
    if(isLive&&!isHlsUrl&&this._useMpegts()){
      this._playMpegts(url);
    } else if(isHlsUrl&&window.Hls&&Hls.isSupported()&&!Settings.nativePlayer&&!Settings.liveHls){
      this.hls=new Hls({
        maxBufferLength:Math.round((isLive?10:30)*bufF),
        maxMaxBufferLength:Math.round((isLive?20:60)*bufF),
        liveSyncDurationCount:2,
        liveMaxLatencyDurationCount:5,
        // Worker entlastet den Main-Thread auf älteren webOS-TVs deutlich.
        // Bei Problemen mit alten Geräten kann dies in Settings deaktiviert werden.
        enableWorker:true,
        // Demuxer im Worker läuft, weniger Stalls beim VOD-Scrollen
        lowLatencyMode:false,
        fragLoadingMaxRetry: 3, // Maximal 3 Chunk-Ladeversuche pro Fragment
        backBufferLength:isLive?15:30,
        startLevel:-1,
        abrEwmaDefaultEstimate:500000
      });
      this.hls.loadSource(url); this.hls.attachMedia(this.vid);
      this.hls.on(Hls.Events.MANIFEST_PARSED,function(){
        if(startAt>0) self.vid.currentTime=startAt;
        self.vid.play().catch(function(){});
        if(isLive){ self._updateBadges(); }
      });
      this.hls.on(Hls.Events.FRAG_BUFFERED,function(){
        $('buf-overlay').classList.add('hidden');
        if(isLive) self._updateBadges();
      });
      this.hls.on(Hls.Events.ERROR,function(_,d){
        if(d.fatal){
          if(d.type===Hls.ErrorTypes.NETWORK_ERROR){
            // Netzwerkfehler: Ladevorgang neu starten, aber nicht unendlich oft
            if (typeof self._hlsRetries === 'undefined') self._hlsRetries = 0;
            self._hlsRetries++;
            if(self._hlsRetries <= 3) {
               self.hls.startLoad();
            } else {
               showToast('Netzwerkfehler: Stream nicht erreichbar.', 3000);
            }
        } else if(d.type === Hls.ErrorTypes.MEDIA_ERROR) {
          // IPTV-Streams haben oft defekte Chunks. Hier versuchen wir eine stille Rettung!
          if(typeof S._mediaErrorRetries === 'undefined') S._mediaErrorRetries = 0;
          S._mediaErrorRetries++;
          
          if(S._mediaErrorRetries <= 5) {
             Logger.info('[Player] Media Error: Versuche automatische Recovery (' + S._mediaErrorRetries + '/5)...');
             self.hls.recoverMediaError();
             return;
          } else {
             showToast('Stream fehlerhaft. Kann nicht automatisch repariert werden.', 3000);
          }
          } else {
            // Anderer schwerwiegender Fehler: Toast zeigen, aber Player offen lassen
            // Schließen des Players verursacht hier den "OK funktioniert nach Scrollrad nicht"-Bug
            showToast('Stream-Fehler — UP/DOWN für anderen Sender',3000);
          }
        }
      });
      // Retry-Zähler bei erfolgreichem Laden zurücksetzen
      this.hls.on(Hls.Events.FRAG_LOADED, function() {
        self._hlsRetries = 0;
        S._mediaErrorRetries = 0;
      });
    } else {
      // Nativer Player (webOS, Safari) oder Nicht-HLS
      this.vid.src=url;
      if(startAt>0) this.vid.currentTime=startAt;
      this.vid.play().catch(function(){});
    }
    // Filme/Serien starten ohne Bedienleiste (erscheint beim ersten Tastendruck/Antippen)
    if(type==='vod'||type==='series') this.hideControls();
    else this.showControls();
    StateEvents.emit('streamStarted', stream);
  },

  _startOsdClock:function(){
    clearInterval(this._osdTimer);
    this._osdTimer=setInterval(function(){
      var s=S.currentStream; if(!s||S.playerType!=='live') return;
      // Zuerst XMLTV EPG versuchen
      if(EpgData.loaded){
        var epgId = EpgData.findId(s);
        if(epgId){
          Player._renderOsdFromEpgData(s); return;
        }
      }
      // Fallback: XC API Per-Stream-Cache
      var now=Date.now()/1000;
      var cur=findCurrentEpg(s.stream_id,now);
      if(cur){
        var st=getTs(cur,'start'),sp=getTs(cur,'stop');
        if(st&&sp){
          var titleStr = b64dec(cur.title||'');
          var remMs = (sp - now) * 1000;
          var remStr = remMs > 0 ? ' <span class="osd-rem-time">+' + Math.ceil(remMs/60000) + 'm</span>' : '';
          $('osd-show-title').innerHTML = esc(titleStr) + remStr;
          var total=sp-st, elapsed=now-st;
          $('osd-prog-fill').style.width=Math.min(100,elapsed/total*100).toFixed(1)+'%';
          $('osd-elapsed').textContent=fmtDur(elapsed)+' verstr.';
          $('osd-remaining').textContent=fmtDur(Math.max(0,sp-now))+' verbl.';
          $('osd-duration').textContent=fmtDur(total);
        }
      }
    },CONFIG.OSD_INTERVAL);
  },

  loadEpg: async function(stream){
    if(!stream) return;
    var self=this;
    var streamId=stream.stream_id; if(!streamId) return;

    // Zuerst XMLTV EPG versuchen
    if(EpgData.loaded){
      var epgId = EpgData.findId(stream);
      if(epgId && EpgData.programmes[epgId] && EpgData.programmes[epgId].length > 0){
        this._renderOsdFromEpgData(stream);
        if(S.epgOpen) this.renderEpgPanel(streamId);
        return;
      }
    }

    // 1. Aus der TV-Datenbank (IndexedDB) laden
    var cached = await EPGStore.get(streamId);
    if(cached && cached.length > 0){
      epgCachePut(streamId, cached);
      self._renderOsdFromCache(streamId);
      if(S.epgOpen) self.renderEpgPanel(streamId);
    }
  },

  _renderOsdFromEpgData: function(stream){
    var cur=EpgData.getNow(stream), nxt=EpgData.getNext(stream);
    if(cur){
      var remMs = cur.stop.getTime() - Date.now();
      var remStr = remMs > 0 ? ' <span class="osd-rem-time">+' + Math.ceil(remMs/60000) + 'm</span>' : '';
      $('osd-show-title').innerHTML = esc(cur.title) + remStr;
      $('osd-epg-time').textContent=fmtTimeMs(cur.start)+' – '+fmtTimeMs(cur.stop);
      var total=cur.stop.getTime()-cur.start.getTime();
      var elapsed=Date.now()-cur.start.getTime();
      $('osd-prog-fill').style.width=Math.min(100,elapsed/total*100).toFixed(1)+'%';
      $('osd-elapsed').textContent=fmtDur(elapsed/1000)+' verstr.';
      $('osd-remaining').textContent=fmtDur(Math.max(0,(cur.stop.getTime()-Date.now())/1000))+' verbl.';
      $('osd-duration').textContent=fmtDur(total/1000);
    }
    if(nxt){
      $('osd-next-row').innerHTML='&#9654; Danach: <strong>'+esc(nxt.title)+'</strong> '+fmtTimeMs(nxt.start)+'–'+fmtTimeMs(nxt.stop);
    }
  },

  _renderOsdFromCache: function(streamId){
    var now=Date.now()/1000, items=S.epgCache[streamId]||[], cur=null, nxt=null;
    for(var i=0;i<items.length;i++){
      var st=getTs(items[i],'start'), sp=getTs(items[i],'stop');
      if(!cur&&st&&sp&&st<=now&&sp>now) cur=items[i];
      if(!nxt&&st&&st>now) nxt=items[i];
    }
    if(cur){
      var cst=getTs(cur,'start'),csp=getTs(cur,'stop');
      var remMs = (csp - now) * 1000;
      var remStr = remMs > 0 ? ' <span class="osd-rem-time">+' + Math.ceil(remMs/60000) + 'm</span>' : '';
      $('osd-show-title').innerHTML = esc(b64dec(cur.title||'')) + remStr;
      $('osd-epg-time').textContent=fmtTime(cst)+' – '+fmtTime(csp);
      if(cst&&csp){
        var total=csp-cst, elapsed=now-cst;
        $('osd-prog-fill').style.width=Math.min(100,elapsed/total*100).toFixed(1)+'%';
        $('osd-elapsed').textContent=fmtDur(elapsed)+' verstr.';
        $('osd-remaining').textContent=fmtDur(Math.max(0,csp-now))+' verbl.';
        $('osd-duration').textContent=fmtDur(total);
      }
    }
    if(nxt){
      $('osd-next-row').innerHTML='&#9654; Danach: <strong>'+esc(b64dec(nxt.title||''))+'</strong> '+fmtTime(getTs(nxt,'start'))+'–'+fmtTime(getTs(nxt,'stop'));
    }
  },

  renderEpgPanel:function(streamId){
    var body=$('epg-body'), html='';
    $('epg-ch-name').textContent=(S.currentStream&&S.currentStream.name)||'';
    
    var archiveDays = 0;
    var cuStream = S.currentStream;
    if(S.currentStream){
      if(S.currentStream.tv_archive == 1){
        archiveDays = parseInt(S.currentStream.tv_archive_duration||0);
      } else {
        var base = _baseName(S.currentStream.name);
        for(var k=0; k<S.streams.length; k++){
          if(S.streams[k].tv_archive == 1 && _baseName(S.streams[k].name) === base){
            archiveDays = parseInt(S.streams[k].tv_archive_duration||0);
            cuStream = S.streams[k];
            break;
          }
        }
      }
    }
    var shiftMs = (Settings.epgShift || 0) * 3600000;
    var nowSec=Date.now()/1000;

    // 1. Priorität: Eigene XMLTV EPG-Daten nutzen (inkl. Replay)
    if(EpgData.loaded && S.currentStream){
      var epgId = EpgData.findId(S.currentStream);
      var progs = epgId ? EpgData.programmes[epgId] : null;
      if(progs && progs.length > 0){
        for(var i=0; i<progs.length; i++){
          var p = progs[i];
          var st = p.start.getTime()/1000;
          var sp = p.stop.getTime()/1000;
          var isNow = st <= nowSec && sp > nowSec;
          var isPast = sp && sp <= nowSec;
          var canCatchup = archiveDays > 0 && isPast && (nowSec - sp <= archiveDays * 86400);
          var cls = 'epg-item' + (isNow?' now':'') + (canCatchup?' catchup-item':'');
          var badge = isNow ? '<span class="now-badge">JETZT</span>' : (canCatchup ? '<span class="now-badge" style="background:#8b5cf6">REPLAY</span>' : '');
          var attrs = canCatchup ? ' data-cu-start="'+(st*1000)+'" data-cu-stop="'+(sp*1000)+'" data-cu-id="'+cuStream.stream_id+'"' : '';
          html+='<div class="'+cls+'" data-focusable'+attrs+'><div class="epg-time">'+fmtTime(st)+'\u2013'+fmtTime(sp)+badge+'</div>'
            +'<div class="epg-title">'+esc(p.title)+'</div>'
            +(p.description?'<div class="epg-desc">'+esc(p.description)+'</div>':'')+'</div>';
        }
        body.innerHTML=html;
        _centerEpgNow(body);
        return;
      }
    }

    // Fallback: XC API Cache
    var items=S.epgCache[streamId]||[];
    if(!items.length){ body.innerHTML='<div style="padding:22px;color:var(--lo)">Keine EPG-Daten</div>'; return; }
    var nowSec=Date.now()/1000;
    var shiftSec = (Settings.epgShift || 0) * 3600;
    for(var j=0;j<items.length;j++){
      var e=items[j];
      var st=getTs(e,'start'),sp=getTs(e,'stop');
      var isNow2=st&&sp&&st<=nowSec&&sp>nowSec;
      var isPast2 = sp && sp <= nowSec;
      var canCatchup2 = archiveDays > 0 && isPast2 && (nowSec - sp <= archiveDays * 86400);
      var cls2 = 'epg-item' + (isNow2?' now':'') + (canCatchup2?' catchup-item':'');
      var badge2 = isNow2 ? '<span class="now-badge">JETZT</span>' : (canCatchup2 ? '<span class="now-badge" style="background:#8b5cf6">REPLAY</span>' : '');
      var attrs2 = canCatchup2 ? ' data-cu-start="'+(st*1000)+'" data-cu-stop="'+(sp*1000)+'" data-cu-id="'+cuStream.stream_id+'"' : '';
      var title=b64dec(e.title||''), desc=b64dec(e.description||'');
      html+='<div class="'+cls2+'" data-focusable'+attrs2+'><div class="epg-time">'+fmtTime(st)+'\u2013'+fmtTime(sp)+badge2+'</div>'
        +'<div class="epg-title">'+esc(title)+'</div>'
        +(desc?'<div class="epg-desc">'+esc(desc)+'</div>':'')+'</div>';
    }
    body.innerHTML=html;
    _centerEpgNow(body);
  },

  toggleEpg:function(){
    // Bei Aktivierung zum erweiterten EPG-Grid weiterleiten
    if(Settings.extendedEpg && EpgData.loaded){
      if(EpgGrid.open){ EpgGrid.close(); }
      else { EpgGrid.toggle(); }
      return;
    }
    // Standard Seiten-Panel
    S.epgOpen=!S.epgOpen;
    if(S.epgOpen&&S.currentStream) {
      S.focusArea = 'epg';
      if(typeof FocusTrap !== 'undefined') FocusTrap.trap('epg-panel');
      this.renderEpgPanel(S.currentStream.stream_id);
      if(typeof _resetAutoClose === 'function') _resetAutoClose();
      setTimeout(function(){ SpatialNav.focusBySelector('.epg-item.now') || SpatialNav.focusBySelector('.epg-item'); }, 150);
    } else {
      if(typeof FocusTrap !== 'undefined') FocusTrap.release('epg-panel');
      clearFocus();
    }
    this.showControls();
  },

  toggleChList:function(){
    if(S.playerType!=='live') return;
    S.chListOpen=!S.chListOpen;
    S.chListFocusArea = 'streams';
    S.chListCatView = false; // Kategorie-Ansicht beim Umschalten immer zurücksetzen
    S.chListCatGrid = false;
    $('ch-list-overlay').classList.remove('cat-view', 'cat-grid');
        $('ch-list-overlay').classList.remove('focus-cats');
    $('ch-list-overlay').classList.toggle('compact', Settings.compactList);
    $('ch-list-overlay').classList.toggle('split-mode', Settings.splitList);
    if(S.chListOpen){
      // Kategorie, aus der der Sender gewählt wurde (z.B. Favoriten) - sonst seine eigene
      var foundIdx = zapCatIdx();
      if(S.chListCatIdx !== foundIdx) {
         S.chListCatIdx = foundIdx;
         initChListOverlay();
         chListCatChange(0);
      } else {
         S.chListCursor = 0;
         if(S.currentStream){
          var baseCur = _baseName(S.currentStream.name);
          for(var j=0; j<S.filteredStreams.length; j++){
            if(S.filteredStreams[j].stream_id === S.currentStream.stream_id){ S.chListCursor = j; break; }
            if(Settings.groupVariants && _baseName(S.filteredStreams[j].name)===baseCur) { S.chListCursor=j; break; }
           }
         }
         S_CLO_OFFSET = Math.max(0, S.chListCursor - Math.floor(VLIST_ROWS/2));
         initChListOverlay();
         renderChListOverlay();
      }
      S.chListSplitCatCursor = S.chListCatIdx;
      if (Settings.splitList) renderChListSplitCats();
    } else {
      // Ohne Auswahl geschlossen — filteredStreams auf Kontext des aktuellen Streams zurücksetzen
      this.syncZapList(true);
      this.showControls();
    }
  },

  // Zapp-Liste (filteredStreams + currentStreamIdx) zum laufenden Sender passend machen,
  // z.B. nach Wahl aus "Letzte Sender": sonst zappt hoch/runter in der alten Kategorie
  // weiter. force=false: steht der Sender in der aktuellen Liste, bleibt diese (z.B. Favoriten).
  syncZapList:function(force){
    if(!S.currentStream || S.playerType!=='live') return;
    if(!force && S.filteredStreams){
      for(var k=0; k<S.filteredStreams.length; k++){
        if(S.filteredStreams[k].stream_id === S.currentStream.stream_id){
          S.currentStreamIdx=k;
          setZapCat(S.chListCatIdx);
          return;
        }
      }
    }
    if(S.streams && S.streams.length > 0) {
      var opts = buildCatOpts();
      var foundIdx = zapCatIdx();   // gewählte Kategorie (z.B. Favoriten) bleibt, solange der Sender darin ist
      S.chListCatIdx = foundIdx;
      setZapCat(foundIdx);
      var restoreArr = S.streams;
      var opt = opts[foundIdx];
      if(opt && opt.id === 'fav') {
        restoreArr = restoreArr.filter(function(s){ return S.favs.live.indexOf(s.stream_id)!==-1; });
      } else if(opt && opt.id !== null) {
        restoreArr = restoreArr.filter(function(s){ return String(s.category_id) === String(opt.id); });
      }
      S.filteredStreams = applyVariantGrouping(restoreArr);
      // currentStreamIdx neu berechnen
      S.currentStreamIdx = 0;
      var baseCur = _baseName(S.currentStream.name);
      for(var ri=0; ri<S.filteredStreams.length; ri++){
        if(S.filteredStreams[ri].stream_id === S.currentStream.stream_id){ S.currentStreamIdx=ri; break; }
        if(Settings.groupVariants && _baseName(S.filteredStreams[ri].name)===baseCur){ S.currentStreamIdx=ri; break; }
      }
    }
  },

  nextCh:function(){
    if(S.playerType!=='live') return;
    var n=S.filteredStreams.length;
    if(S.currentStreamIdx<n-1 || (Settings.zapWrap && n>1)){
      S.currentStreamIdx = S.currentStreamIdx<n-1 ? S.currentStreamIdx+1 : 0;   // Endlos zappen: nach dem letzten der erste
      var s=S.filteredStreams[S.currentStreamIdx];
      saveLastStream(s); this.play(API.liveUrl(s),s,'live');
    } else showToast('Letzter Sender');
  },
  prevCh:function(){
    if(S.playerType!=='live') return;
    var n=S.filteredStreams.length;
    if(S.currentStreamIdx>0 || (Settings.zapWrap && n>1)){
      S.currentStreamIdx = S.currentStreamIdx>0 ? S.currentStreamIdx-1 : n-1;
      var s=S.filteredStreams[S.currentStreamIdx];
      saveLastStream(s); this.play(API.liveUrl(s),s,'live');
    } else showToast('Erster Sender');
  },
  nextEp:function(){
    if(S.currentEpIdx+1<S.currentEpsArray.length) playEpisode(S.currentEpIdx+1);
    else showToast('Letzte Episode',1500);
  },

  _updateBadges:function(){
    var v=this.vid, w=v.videoWidth, h=v.videoHeight, badges='';
    if(S.playerType==='live'&&$('buf-overlay').classList.contains('hidden')){
      // Streaming-Infos anzeigen
    }
    if(w&&h){
      // Kinobreitbild ohne Balken (z.B. 1920x800) zählt nach der Breite: so hoch wäre es in 16:9
      var eh=Math.max(h, w*9/16);
      var res=eh>=2160?'4K':eh>=1080?'1080p':eh>=720?'720p':eh>=576?'576p':'SD';
      badges+='<span class="badge badge-res">'+res+'</span>';
    } else {
      badges+='<span class="badge badge-buf">Buffering</span>';
    }
    if(w&&h){
      var gf=function(a,b){ return b?gf(b,a%b):a; }, g=gf(w,h), rw=w/g, rh=h/g;
      var ar=Math.abs(rw/rh-16/9)<0.05?'16:9':Math.abs(rw/rh-4/3)<0.05?'4:3':Math.abs(rw/rh-21/9)<0.05?'21:9':rw+':'+rh;
      badges+='<span class="badge badge-ar">'+ar+'</span>';
    }
    if(this.hls&&this.hls.levels&&this.hls.levels.length){
      var lvl=this.hls.levels[Math.max(0,this.hls.currentLevel)];
      var vc=(lvl&&lvl.videoCodec)||'';
      var codec=vc.indexOf('hvc1')!==-1||vc.indexOf('hev1')!==-1?'H.265':vc.indexOf('avc')!==-1?'H.264':vc.indexOf('av01')!==-1?'AV1':'';
      if(codec) badges+='<span class="badge badge-codec">'+codec+'</span>';

      var ac=(lvl&&lvl.audioCodec)||'';
      var audio=ac.indexOf('ec-3')!==-1?'EAC3':ac.indexOf('ac-3')!==-1?'AC3':ac.indexOf('mp4a')!==-1?'AAC':ac.indexOf('opus')!==-1?'Opus':'';
      if(audio) badges+='<span class="badge badge-audio">'+audio+'</span>';

      if(lvl.frameRate) badges+='<span class="badge badge-ar">'+Math.round(lvl.frameRate)+' FPS</span>';
    }

    var br = (this.hls && this.hls.levels && this.hls.levels[Math.max(0, this.hls.currentLevel||0)] && this.hls.levels[Math.max(0, this.hls.currentLevel||0)].bitrate) || this._bitrate;
    if(br) {
      var kbps=Math.round(br/1000);
      var mbps=kbps>=1000?(kbps/1000).toFixed(1)+' Mbps':kbps+' Kbps';
      badges+='<span class="badge badge-br">'+mbps+'</span>';
    }

    // Bei VOD: Auch in der Info-Leiste anzeigen
    if(S.playerType!=='live'){
      $('vod-info-bar').innerHTML=badges;
    } else {
      $('osd-badges').innerHTML=badges;
    }
  },

  // Wird aufgerufen, wenn die App in den Hintergrund geht (Home-Taste)
  // ── WIEDERGABE IM HINTERGRUND (Handy, Einstellung) ────────────
  // Die App (Android/iOS) fragt beim Verlassen nicht nach - sie bekommt den
  // Zustand bei jeder Änderung mitgeteilt und hält den Player dann nicht an.
  keepInBackground: function(){
    var app = window.AndroidBridge || (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.xcp);
    return !!(app && Settings.bgPlay && S.playerVisible && this.vid && !this.vid.paused);
  },
  syncBackground: function(){
    var on = this.keepInBackground();
    try { if(window.AndroidBridge && AndroidBridge.setBackgroundPlay) AndroidBridge.setBackgroundPlay(on); } catch(e){}
    // Android: Bild-im-Bild beim Verlassen (Einstellung), solange etwas läuft
    try { if(window.AndroidBridge && AndroidBridge.setPip) AndroidBridge.setPip(!!(Settings.pip && S.playerVisible && this.vid && !this.vid.paused)); } catch(e){}
    try { if(window.webkit && webkit.messageHandlers && webkit.messageHandlers.xcp) webkit.messageHandlers.xcp.postMessage({ cmd:'bgPlay', on:on }); } catch(e){}
  },
  suspend:function(){
    if(!S.playerVisible||this._suspended) return;
    if(this.keepInBackground()) return;   // Einstellung "Im Hintergrund weiterspielen"
    this._suspended=true;
    this._resumeStream=S.currentStream;
    this._resumeType=S.playerType;
    if(this.hls){ this.hls.destroy(); this.hls=null; }
    this._stopMpegts();
    // Video-Element komplett zerstören und neu erstellen — webOS Media Pipeline
    // läuft in einem separaten Prozess; removeAttribute('src') allein reicht nicht aus
    var old=this.vid;
    old.pause(); old.removeAttribute('src'); old.innerHTML=''; old.load();
    var fresh=document.createElement('video');
    fresh.id=old.id; fresh.autoplay=true; fresh.setAttribute('playsinline','');
    old.parentNode.replaceChild(fresh,old);
    this.vid=fresh;
    // Events über gemeinsame Methode neu binden
    this._bindVideoEvents();
    $('buf-overlay').classList.add('hidden');
  },
  // Live-.ts selbst entpacken (mpegts.js über MSE) statt den TV-Player zu nutzen: ab webOS 25
  // (Chrome 120) und nach einem Fehlschlag des TV-Players, ältere TVs bleiben beim TV-Decoder
  _mpegtsOk:function(){
    return !!(window.mpegts && mpegts.getFeatureList && mpegts.getFeatureList().mseLivePlayback);
  },
  _useMpegts:function(){
    if(!this._mpegtsOk()) return false;
    try { if(localStorage.getItem('xcp_ts_mse') === '1') return true; } catch(e) {}
    var m = /Chrome\/(\d+)/.exec(navigator.userAgent);
    return !!(window.PalmSystem && m && +m[1] >= 120);
  },
  _playMpegts:function(url){
    var self=this, mp=mpegts.createPlayer({ type:'mpegts', isLive:true, url:url },
      // ohne Startpuffer: Live-Daten gleich verarbeiten statt erst ~384 KB zu sammeln
      { enableWorker:true, enableStashBuffer:false, liveBufferLatencyChasing:false, autoCleanupSourceBuffer:true, lazyLoad:false });
    this.mpegts=mp;
    mp.on(mpegts.Events.ERROR, function(type, detail){
      if(self.mpegts!==mp) return;
      Logger.info('[Player] mpegts.js Fehler: ' + type + ' ' + detail);
      // Abbruch: bis zu drei Neuversuche mit wachsendem Abstand, dann Fehlermeldung
      self._mpRetries = (self._mpRetries||0) + 1;
      if(self._mpRetries <= 3 && S.currentStream && S.playerVisible && S.playerType==='live'){
        $('buf-overlay').classList.remove('hidden');
        $('buf-info').textContent = 'Verbindung wird wiederhergestellt …';
        setTimeout(function(){
          if(self.mpegts!==mp || !S.playerVisible) return;
          self._keepPanels = true;
          try { self.play(API.liveUrl(S.currentStream), S.currentStream, 'live'); } finally { self._keepPanels = false; }
        }, 1500 * self._mpRetries);
      } else {
        showStreamError(type===mpegts.ErrorTypes.NETWORK_ERROR ? 'Netzwerkfehler' : 'Stream-Fehler', String(detail||''));
      }
    });
    // läuft das Bild wieder, zählen die Neuversuche von vorn
    mp.on(mpegts.Events.STATISTICS_INFO, function(){ if(self.mpegts===mp && self.vid.currentTime>0) self._mpRetries=0; });
    mp.attachMediaElement(this.vid);
    mp.load();
    var pr=mp.play(); if(pr && pr.catch) pr.catch(function(){});
  },
  _stopMpegts:function(){
    var mp=this.mpegts; if(!mp) return;
    this.mpegts=null;
    try { mp.pause(); mp.unload(); mp.detachMediaElement(); mp.destroy(); } catch(e) {}
  },
  resume:function(){
    if(!this._suspended) return;
    this._suspended=false;
    if(this._resumeStream&&S.playerVisible){
      var url;
      if(this._resumeType==='live') url=API.liveUrl(this._resumeStream);
      else if(this._resumeType==='series') url=API.epUrl(this._resumeStream);
      else url=API.vodUrl(this._resumeStream);
      this.play(url,this._resumeStream,this._resumeType);
    }
  },
  destroy:function(){
    clearInterval(this._osdTimer);
    if(this.hls){ this.hls.destroy(); this.hls=null; }
    this._stopMpegts();
    this.vid.pause(); this.vid.removeAttribute('src'); this.vid.load();
    $('buf-overlay').classList.add('hidden');
  },
  close:function(){
    BingeMode.stop();
    this._showIntroBar(false);
    if(typeof FocusTrap !== 'undefined') FocusTrap.clearAll();
    if(S.playerType === 'catchup') {
      _catchupJustStarted = 0; // Zurücksetzen, damit OK im Live-Modus die Senderliste öffnet
      var last = loadLastStream();
      if(last) {
        this.play(API.liveUrl(last), last, 'live');
        return;
      }
    }
    this.destroy();
    var wasMedia = S.playerType==='vod' || S.playerType==='series';
    S.playerVisible=false; S.epgOpen=false; S.chListOpen=false;
    this.syncBackground();
    if(typeof _updateNavbarVisibility === 'function') _updateNavbarVisibility();
    
    if(S.screen==='continue' && S.playerType==='series' && !S.seriesDetailOpen && S.currentSeriesStream) {
      // Aus Weiterschauen: Zurück führt in die Folgenübersicht der Serie
      openSeries(S.currentSeriesStream, { season: S.cursors.season, ep: S.currentEpIdx });
    } else if(S.seriesDetailOpen) {
      $('series-detail').classList.remove('hidden');
      S.focusArea='series_ep';
      updateFocus();
    } else if(S.screen==='main') {
      var ca=$('content-area');
      if(ca && ca.classList.contains('nf-mode')){
        S.focusArea='netflix';
        if(typeof NF !== 'undefined' && NF._updateFocusDOM) NF._updateFocusDOM();
      } else {
        S.focusArea='grid';
        updateFocus();
      }
    } else if(S.screen==='continue') {
      S.focusArea='continue';
      renderContinueScreen();   // neuer Stand (Fortschritt, nächste Folge)
    } else {
      // Fallback für Live/Unbekannt — Systemmenü öffnen
      openSysSidebar();
    }
    // Fortschritt/Gesehen auf den Postern dahinter aktualisieren
    if(wasMedia && typeof refreshMediaStates === 'function') refreshMediaStates();
  },
  // ── SEITENVERHÄLTNIS (Filme/Serien) ───────────────────────────
  // Über Größe/Lage des Video-Elements statt object-fit: die Videoebene der
  // TVs folgt dem Element-Rechteck zuverlässig
  ASPECTS: [
    { id:'orig',    label:'Original' },
    { id:'16:9',    label:'16:9',  r:16/9 },
    { id:'4:3',     label:'4:3',   r:4/3 },
    { id:'16:10',   label:'16:10', r:16/10 },
    { id:'21:9',    label:'21:9',  r:21/9 },
    { id:'fill',    label:'Füllen' },
    { id:'stretch', label:'Strecken' }
  ],
  _aspect: null,
  _aspectMode: function(){
    if(this._aspect === null){
      var id = 'orig';
      try { id = localStorage.getItem('xcp_vod_aspect') || 'orig'; } catch(e){}
      this._aspect = 'orig';
      for(var i = 0; i < this.ASPECTS.length; i++) if(this.ASPECTS[i].id === id) this._aspect = id;
    }
    for(var j = 0; j < this.ASPECTS.length; j++) if(this.ASPECTS[j].id === this._aspect) return this.ASPECTS[j];
    return this.ASPECTS[0];
  },
  cycleAspect: function(){
    var cur = this._aspectMode(), idx = this.ASPECTS.indexOf(cur);
    var next = this.ASPECTS[(idx + 1) % this.ASPECTS.length];
    this._aspect = next.id;
    try { localStorage.setItem('xcp_vod_aspect', next.id); } catch(e){}
    this.applyAspect();
    showToast('Bildformat: ' + next.label, 1500);
    this.showControls();
  },
  applyAspect: function(){
    var v = this.vid; if(!v) return;
    var mode = this._aspectMode();
    var lbl = $('btn-aspect-lbl'); if(lbl) lbl.textContent = 'Bild: ' + mode.label;
    // iOS: Video läuft nativ (VLC) und hat kein Element-Rechteck - Format dorthin weiterreichen
    if(typeof v.setAspect === 'function'){ v.setAspect(S.playerType === 'live' ? 'orig' : mode.id); return; }
    if(!v.style) return;
    // Live bleibt wie bisher bildschirmfüllend
    if(S.playerType === 'live' || mode.id === 'stretch'){
      v.style.width = v.style.height = v.style.left = v.style.top = '';
      return;
    }
    var ps = $('player-screen'), W = ps.clientWidth || 1920, H = ps.clientHeight || 1080;
    var src = (v.videoWidth && v.videoHeight) ? v.videoWidth / v.videoHeight : W / H;
    var r = mode.r || src, w, h;
    // Füllen: Fläche ganz bedecken (Ränder abgeschnitten), sonst einpassen
    if(mode.id === 'fill' ? r < W / H : r > W / H){ w = W; h = W / r; }
    else { h = H; w = H * r; }
    v.style.width = Math.round(w) + 'px'; v.style.height = Math.round(h) + 'px';
    v.style.left = Math.round((W - w) / 2) + 'px'; v.style.top = Math.round((H - h) / 2) + 'px';
  },
  // ── Intro überspringen (Einstellung, Serien) ──────────────────
  // Kasten unten links wie "Nächste Episode": sichtbar vom Start der Folge bis
  // 30 s nach der eingestellten Intro-Länge, der Balken zeigt die verbleibende Zeit
  // Die Dauer lässt sich im Kasten wählen (Rolle: hoch/runter, blass darüber/darunter
  // die Nachbarwerte) und wird je Serie gemerkt - Intros sind verschieden lang.
  _INTRO_VALS: [30, 45, 60, 75, 90, 105, 120, 150, 180],
  _introMem: function(){ try { return JSON.parse(localStorage.getItem('xcp_intro_len') || '{}') || {}; } catch(e){ return {}; } },
  _introSid: function(){ var cs = S.currentSeriesStream; return cs && cs.series_id ? 's' + cs.series_id : ''; },
  _updateIntroBtn: function(){
    var on = +Settings.introSkip > 0;
    if(on && !this._introSecs){ var mem = this._introMem()[this._introSid()]; this._introSecs = +mem || +Settings.introSkip; this._renderIntroPick(); }
    var secs = this._introSecs, t = this.vid.currentTime || 0, end = secs + 30;
    var show = S.playerType === 'series' && on && !this._introSkipped && t > 2 && t < end &&
               !(typeof BingeMode !== 'undefined' && BingeMode._active);
    if(show){
      $('intro-prog-fill').style.width = Math.max(0, Math.min(100, (end - t) / (end - 2) * 100)).toFixed(1) + '%';
    }
    this._showIntroBar(show);
  },
  _showIntroBar: function(show){
    var bar = $('intro-bar'); if(!bar || bar.classList.contains('show') === !!show) return;
    bar.classList.toggle('show', !!show);
    var foc = typeof SpatialNav !== 'undefined' && SpatialNav.focused;
    if(show){
      // Fokus nur holen, wenn gerade nicht in der Player-Bedienung navigiert wird
      if($('ctrl-vod').classList.contains('fade') || !foc || !foc.closest('#ctrl-vod, #player-topbar'))
        SpatialNav.focusBySelector('#intro-skip');
    } else if(foc && foc.closest && foc.closest('#intro-bar') && S.playerVisible) {
      SpatialNav.focusBySelector('#btn-pp-vod');
    }
  },
  _renderIntroPick: function(){
    var v = this._INTRO_VALS, i = v.indexOf(this._introSecs), phone = document.documentElement.classList.contains('xc-phone');
    $('intro-skip').innerHTML = '&#x00BB; +' + this._introSecs + ' s überspringen';
    $('intro-prev').textContent = i > 0 ? '+' + v[i-1] + ' s' : '';
    $('intro-next').textContent = i >= 0 && i < v.length - 1 ? '+' + v[i+1] + ' s' : '';
    $('intro-bar-lbl').textContent = phone ? 'Dauer: wischen oder antippen' : '▲▼ Dauer  ·  OK überspringen';
  },
  introStep: function(d){
    var v = this._INTRO_VALS, i = v.indexOf(this._introSecs);
    if(i < 0){ i = 0; while(i < v.length - 1 && v[i] < this._introSecs) i++; }   // freier Wert aus älteren Einstellungen
    else i += d;
    if(i < 0 || i >= v.length){ Motion.bump($('intro-skip'), d < 0 ? 'u' : 'd'); return; }
    this._introSecs = v[i];
    this._renderIntroPick();
    var b = $('intro-skip'); b.classList.remove('ip-roll-u', 'ip-roll-d'); void b.offsetWidth; b.classList.add(d < 0 ? 'ip-roll-u' : 'ip-roll-d');
    var sid = this._introSid();
    if(sid){ var m = this._introMem(); m[sid] = v[i]; var ks = Object.keys(m); if(ks.length > 500) delete m[ks[0]]; try { localStorage.setItem('xcp_intro_len', JSON.stringify(m)); } catch(e){} }
    this._updateIntroBtn();
  },
  skipIntro: function(){
    var secs = this._introSecs || +Settings.introSkip || 90;
    this._introSkipped = true;
    try { this.vid.currentTime = Math.min((this.vid.duration || 1e9) - 5, (this.vid.currentTime || 0) + secs); } catch(e){}
    this._showIntroBar(false);
    this.showControls();
  },
  dismissIntro: function(){
    this._introSkipped = true;
    this._showIntroBar(false);
  },

  // ── Bevorzugte Ton-/Untertitelsprache (Einstellungen) ─────────
  _LANG_SYN: { de:['de','deu','ger','deutsch','german'], en:['en','eng','english','englisch'], tr:['tr','tur','turk','türk','turkish','türkçe'],
              fr:['fr','fra','fre','french','français','franz'], es:['es','spa','spanish','español','spanisch'], it:['it','ita','italian','italiano','italienisch'] },
  _langMatch: function(lang, label, want){
    var syn = this._LANG_SYN[want] || [want], s = ' ' + ((lang||'') + ' ' + (label||'')).toLowerCase().replace(/[^a-zäöüçñ]+/g, ' ') + ' ';
    for(var i = 0; i < syn.length; i++) if(s.indexOf(' ' + syn[i] + ' ') !== -1 || (syn[i].length > 3 && s.indexOf(syn[i]) !== -1)) return true;
    return false;
  },
  _autoTracks: function(){
    if(this._autoDone || !S.playerVisible) return;
    var al = Settings.audioLang, sl = Settings.subLang, v = this.vid, i;
    if(!al) this._autoA = true;
    if(!sl) this._autoS = true;
    if(!this._autoA){
      if(this.hls && this.hls.audioTracks && this.hls.audioTracks.length){
        this._autoA = true;
        for(i = 0; i < this.hls.audioTracks.length; i++){ var ht = this.hls.audioTracks[i];
          if(this._langMatch(ht.lang, ht.name, al)){ if(this.hls.audioTrack !== i) this.hls.audioTrack = i; break; } }
      } else if(v.audioTracks && v.audioTracks.length){
        this._autoA = true;
        for(i = 0; i < v.audioTracks.length; i++){ var at = v.audioTracks[i];
          if(this._langMatch(at.language, at.label, al)){ if(!at.enabled){ for(var j = 0; j < v.audioTracks.length; j++) v.audioTracks[j].enabled = (j === i); } break; } }
      }
    }
    if(!this._autoS){
      var tracks = this._getSubTracks();
      if(tracks.length){
        this._autoS = true;
        for(i = 0; i < tracks.length; i++){ var tt = tracks[i];
          if(!this._langMatch(tt.lang, tt.label, sl)) continue;
          if(tt.source === 'hls' && this.hls){ this.hls.subtitleTrack = tt.idx; this.hls.subtitleDisplay = true; }
          else if(v.textTracks && v.textTracks[tt.idx]){ for(var k = 0; k < v.textTracks.length; k++) if(k !== tt.idx) v.textTracks[k].mode = 'disabled'; v.textTracks[tt.idx].mode = 'showing'; }
          this._activeSubIdx = tt.idx;
          if($('sub-indicator')) $('sub-indicator').classList.remove('hidden');
          break;
        }
      }
    }
    this._autoDone = this._autoA && this._autoS;
  },

  // Fortsetzen-Speicher für (fast) zu Ende gesehene Inhalte leeren und als gesehen merken
  _clearResume: function(){
    if(S.playerType==='live' || !S.currentStream) return;
    var rid = S.playerType==='series' ? (S.currentStream.episode_id||S.currentStream.series_id) : S.currentStream.stream_id;
    if(S.resume[rid]){ delete S.resume[rid]; saveResume(); }
    if(typeof Watched !== 'undefined' && rid) Watched.set((S.playerType==='series' ? 'e' : 'v') + rid, true);
    if(S.playerType==='series'){
      var cs2 = S.currentSeriesStream || {};
      var sid2 = String(cs2.series_id || S.currentStream.series_id || '');
      if(!sid2) return;
      // Nächste Folge (auch über die Staffelgrenze): Weiterschauen zeigt dann sie statt der fertigen
      var si = S.cursors.season, ei = S.currentEpIdx + 1, seasons = S.seriesSeasonsArr || [], eps = S.currentEpsArray || [];
      var next = eps[ei];
      if(!next && si + 1 < seasons.length){ si++; ei = 0; next = ((S.seriesEpisodes || {})[seasons[si]] || [])[0]; }
      S.resumeSeries = S.resumeSeries || {};
      if(next){
        var old = S.resumeSeries[sid2] || {};
        S.resumeSeries[sid2] = {
          series_id: sid2, episode_id: next.id || '', episode_num: next.episode_num || (ei+1),
          season_num: seasons[si] || '', ep_idx: ei, season_idx: si,
          name: old.name || cs2.name || '', cover: old.cover || cs2.cover || cs2.stream_icon || '',
          ep_title: next.title || '', dur: (typeof ContinueDur !== 'undefined' && ContinueDur.get(next.id)) || (typeof _csParseDur === 'function' ? _csParseDur(next.info) : 0),
          pos: 0, next: true, ts: Date.now()
        };
      } else {
        delete S.resumeSeries[sid2];
        if(typeof Watched !== 'undefined') Watched.set('s' + sid2, true);   // letzte Folge der Serie gesehen
      }
      if(typeof saveResumeSeries === 'function') saveResumeSeries();
    }
  },
  togglePP:function(){
    // Nach langer Pause hat der Anbieter die Verbindung meist getrennt - gleich neu öffnen
    if(this.vid.paused && this._pausedAt && Date.now() - this._pausedAt > CONFIG.VOD_REOPEN_MS &&
       (S.playerType==='vod'||S.playerType==='series') && this._reopenAt(this.vid.currentTime || this._vodPos)) return;
    this.vid.paused?this.vid.play().catch(function(){}):this.vid.pause();
  },

  // Film/Folge an Position pos (s) neu öffnen - ohne Weiterschauen-Frage
  _reopenAt:function(pos){
    var src=this._src;
    if(!src || !src.url || (src.type!=='vod'&&src.type!=='series') || S.currentStream!==src.stream) return false;
    this._forceStartAt=Math.max(1, Math.floor(pos||0));
    this.play(src.url, src.stream, src.type);
    return true;
  },

  // ── SUBTITLES ──────────────────────────────────────────────
  _activeSubIdx: -1,   // -1 = off

  toggleSubtitles: function(){
    if(S.subPanelOpen){ this._closeSubPanel(true); return; }
    if(S.audioPanelOpen) this._closeAudioPanel();
    var tracks = this._getSubTracks();
    if(tracks.length === 0){
      showToast('Keine Untertitel verfügbar', 2000);
      return;
    }
    S.subPanelOpen = true;
    this._renderSubPanel(tracks);
    if(typeof FocusTrap !== 'undefined') FocusTrap.trap('sub-panel');
    this.showControls();
  },

  _closeSubPanel: function(restoreFocus){
    S.subPanelOpen = false;
    if(typeof FocusTrap !== 'undefined') FocusTrap.release('sub-panel');
    if(restoreFocus){
      setTimeout(function(){ SpatialNav.focusBySelector('#btn-pp-vod'); }, 50);
      Player.showControls();
    }
  },

  _getSubTracks: function(){
    var tracks = [];
    // 1. HLS.js Untertitel-Spuren
    if(this.hls && this.hls.subtitleTracks && this.hls.subtitleTracks.length > 0){
      for(var i = 0; i < this.hls.subtitleTracks.length; i++){
        var t = this.hls.subtitleTracks[i];
        tracks.push({
          idx: i,
          label: t.name || t.lang || ('Spur ' + (i+1)),
          lang: t.lang || '',
          source: 'hls'
        });
      }
    }
    // 2. Native Video-Textspuren
    var vt = this.vid.textTracks;
    if(vt && vt.length > 0){
      for(var j = 0; j < vt.length; j++){
        if(vt[j].kind === 'subtitles' || vt[j].kind === 'captions'){
          tracks.push({
            idx: j,
            label: vt[j].label || vt[j].language || ('Spur ' + (j+1)),
            lang: vt[j].language || '',
            source: 'native'
          });
        }
      }
    }
    return tracks;
  },

  _renderSubPanel: function(tracks){
    var html = '<div class="sub-item' + (this._activeSubIdx === -1 ? ' sub-active' : '') + '" data-focusable data-sub-idx="-1">'
      + '<div class="sub-dot"></div>Aus</div>';
    for(var i = 0; i < tracks.length; i++){
      var t = tracks[i];
      var isActive = (t.source === 'hls' && this.hls && this.hls.subtitleTrack === t.idx)
        || (t.source === 'native' && this._activeSubIdx === t.idx);
      html += '<div class="sub-item' + (isActive ? ' sub-active' : '') + '" data-focusable data-sub-idx="' + t.idx + '" data-sub-src="' + t.source + '">'
        + '<div class="sub-dot"></div>' + esc(t.label)
        + (t.lang ? ' <span style="color:var(--lo)">(' + esc(t.lang) + ')</span>' : '')
        + '</div>';
    }
    $('sub-list').innerHTML = html;

    // Klick-Handler
    $('sub-list').querySelectorAll('.sub-item').forEach(function(item){
      item.addEventListener('click', function(){
        var idx = parseInt(item.getAttribute('data-sub-idx'));
        var src = item.getAttribute('data-sub-src') || '';
        Player._selectSubTrack(idx, src);
      });
    });
    setTimeout(function(){ SpatialNav.focusBySelector('#sub-list .sub-active') || SpatialNav.focusBySelector('#sub-list .sub-item'); }, 50);
  },

  _selectSubTrack: function(idx, source){
    // Zuerst alle deaktivieren
    var vt = this.vid.textTracks;
    for(var i = 0; i < vt.length; i++){
      vt[i].mode = 'disabled';
    }
    if(this.hls && this.hls.subtitleTracks && this.hls.subtitleTracks.length > 0){
      this.hls.subtitleTrack = -1;
      this.hls.subtitleDisplay = false;
    }

    if(idx === -1){
      // Aus
      this._activeSubIdx = -1;
      $('sub-indicator').classList.add('hidden');
      showToast('Untertitel aus', 1500);
    } else if(source === 'hls' && this.hls){
      this.hls.subtitleTrack = idx;
      this.hls.subtitleDisplay = true;
      this._activeSubIdx = idx;
      $('sub-indicator').classList.remove('hidden');
      var label = this.hls.subtitleTracks[idx] ? (this.hls.subtitleTracks[idx].name || 'CC') : 'CC';
      showToast('Untertitel: ' + label, 1500);
    } else {
      // Nativ
      if(vt[idx]){
        vt[idx].mode = 'showing';
        this._activeSubIdx = idx;
        $('sub-indicator').classList.remove('hidden');
        showToast('Untertitel: ' + (vt[idx].label || vt[idx].language || 'CC'), 1500);
      }
    }
    this._closeSubPanel(true);
  },

  toggleAudio: function(){
    if(S.audioPanelOpen){ this._closeAudioPanel(true); return; }
    if(S.subPanelOpen) this._closeSubPanel();
    var tracks = this._getAudioTracks();
    if(tracks.length === 0){
      showToast('Keine weiteren Audiospuren verfügbar', 2000);
      return;
    }
    S.audioPanelOpen = true;
    this._renderAudioPanel(tracks);
    if(typeof FocusTrap !== 'undefined') FocusTrap.trap('audio-panel');
    this.showControls();
  },

  _closeAudioPanel: function(restoreFocus){
    S.audioPanelOpen = false;
    if(typeof FocusTrap !== 'undefined') FocusTrap.release('audio-panel');
    if(restoreFocus){
      setTimeout(function(){ SpatialNav.focusBySelector('#btn-pp-vod'); }, 50);
      Player.showControls();
    }
  },

  _getAudioTracks: function(){
    var tracks = [];
    if(this.hls && this.hls.audioTracks && this.hls.audioTracks.length > 0){
      for(var i = 0; i < this.hls.audioTracks.length; i++){
        var t = this.hls.audioTracks[i];
        tracks.push({ idx: i, label: t.name || t.lang || ('Spur ' + (i+1)), source: 'hls' });
      }
    } else if(this.vid.audioTracks && this.vid.audioTracks.length > 0){
      for(var j = 0; j < this.vid.audioTracks.length; j++){
        var at = this.vid.audioTracks[j];
        tracks.push({ idx: j, label: at.label || at.language || ('Spur ' + (j+1)), source: 'native' });
      }
    }
    return tracks;
  },

  _renderAudioPanel: function(tracks){
    var html = '';
    var activeIdx = -1;
    if(this.hls) activeIdx = this.hls.audioTrack;
    else if(this.vid.audioTracks){
      for(var k=0; k<this.vid.audioTracks.length; k++) if(this.vid.audioTracks[k].enabled) activeIdx=k;
    }
    for(var i = 0; i < tracks.length; i++){
      var t = tracks[i];
      var isActive = (t.idx === activeIdx);
      html += '<div class="sub-item' + (isActive ? ' sub-active' : '') + '" data-focusable data-audio-idx="' + t.idx + '" data-audio-src="' + t.source + '">'
        + '<div class="sub-dot"></div>' + esc(t.label)
        + '</div>';
    }
    $('audio-list').innerHTML = html;

    $('audio-list').querySelectorAll('.sub-item').forEach(function(item){
      item.addEventListener('click', function(){
        Player._selectAudioTrack(parseInt(item.getAttribute('data-audio-idx')), item.getAttribute('data-audio-src'));
      });
    });
    setTimeout(function(){ SpatialNav.focusBySelector('#audio-list .sub-active') || SpatialNav.focusBySelector('#audio-list .sub-item'); }, 50);
  },

  _selectAudioTrack: function(idx, source){
    if(source === 'hls' && this.hls){
      this.hls.audioTrack = idx;
      showToast('Audiospur gewechselt', 1500);
    } else if(source === 'native' && this.vid.audioTracks){
      for(var i=0; i<this.vid.audioTracks.length; i++){
        this.vid.audioTracks[i].enabled = (i === idx);
      }
      showToast('Audiospur gewechselt', 1500);
    }
    this._closeAudioPanel(true);
  },

  // Von Anfang an abspielen, egal was "Angefangene Titel" sagt
  playFresh:function(fn){
    this._resumeDecided = true; this._resumeFresh = true;
    try { fn(); } finally { this._resumeDecided = false; this._resumeFresh = false; }
  },
  hideControls:function(){
    clearTimeout(S.controlsTimer);
    $('player-topbar').classList.add('fade');
    $('live-osd').classList.add('fade');
    $('ctrl-vod').classList.add('fade');
  },
  showControls:function(){
    $('player-topbar').classList.remove('fade');
    clearTimeout(S.controlsTimer);
    
    if(S.chListOpen || S.epgOpen){
      $('live-osd').classList.add('fade');
      $('ctrl-vod').classList.add('fade');
    } else {
      $('live-osd').classList.remove('fade');
      $('ctrl-vod').classList.remove('fade');
      if(!S.subPanelOpen && !S.audioPanelOpen){
        S.controlsTimer=setTimeout(function(){
          Player._closeSubPanel();
          Player._closeAudioPanel();
          $('player-topbar').classList.add('fade');
          $('live-osd').classList.add('fade');
          $('ctrl-vod').classList.add('fade');
        }, S.playerType === 'live' ? (+Settings.osdTime || 6) * 1000 : CONFIG.CONTROLS_FADE_MS);
      }
    }
  }
};

function seekClick(e){
  var t=$('seek-track'),rect=t.getBoundingClientRect();
  var pct=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));
  if (S.playerType === 'catchup' && S.currentStream) {
     S.currentStream.cu_offsetSec = Math.min(_catchupMaxSec(S.currentStream), Math.floor(pct * S.currentStream.cu_durationMin * 60));
     showToast('Lade Stream...', 1000);
     Player.play(null, S.currentStream, 'catchup');
     Player.showControls();
     return;
  }
  var v=Player.vid; if(v&&v.duration){ v.currentTime=pct*v.duration; Player.showControls(); }
}
