
export const TAB_CAPTURE_SCRIPT = String.raw`
(() => {
  if (window !== window.top) return;
  if (window.__morikoRtc) return;
  const signal = (msg) => {
    try {
      if (typeof window.__morikoRtcSignal === 'function') {
        window.__morikoRtcSignal(JSON.stringify(msg));
      }
    } catch {}
  };
  const log = (text) => signal({ type: 'log', text: String(text) });
  let pc = null;
  let stream = null;
  let iceQueue = [];
  let desiredWidth = 0;
  let desiredHeight = 0;
  let startSeq = 0;

  function setTargetSize(w, h) {
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 200 || typeof h !== 'number' || !Number.isFinite(h) || h < 200) {
      throw new Error('Invalid tab capture resolution: ' + String(w) + 'x' + String(h) + ' (must come from host display resolution >= 200px).');
    }
    desiredWidth = Math.round(w) & ~1;
    desiredHeight = Math.round(h) & ~1;
  }

  function currentTargetSize() {
    if (!(desiredWidth >= 200) || !(desiredHeight >= 200)) {
      throw new Error('Tab capture target resolution is uninitialized; refusing to fall back to hardcoded dimensions.');
    }
    return { targetW: desiredWidth, targetH: desiredHeight };
  }

  async function applyTrackConstraints(track) {
    if (!track || track.readyState !== 'live') return null;
    track.contentHint = 'detail';
    const { targetW, targetH } = currentTargetSize();
    try {
      await track.applyConstraints({
        width: { ideal: targetW },
        height: { ideal: targetH },
        frameRate: { ideal: 30, max: 30 },
      });
    } catch (error) {
      log('applyConstraints warning for ' + targetW + 'x' + targetH + ': ' + String(error && error.message || error));
    }
    return typeof track.getSettings === 'function' ? track.getSettings() : null;
  }

  function getSettings() {
    const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
    if (!track || track.readyState !== 'live' || typeof track.getSettings !== 'function') {
      return { active: false, width: 0, height: 0 };
    }
    const s = track.getSettings();
    return { active: true, width: Number(s.width) || 0, height: Number(s.height) || 0 };
  }

  async function acquire(seq) {
    if (!navigator.mediaDevices) {
      throw new Error('navigator.mediaDevices is unavailable in this page context.');
    }
    const { targetW, targetH } = currentTargetSize();
    const cap = (promise, ms) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('acquisition timeout (' + ms + 'ms)')), ms)),
    ]);

    // ONLY use preferCurrentTab: true (or an explicit streamId) because calling
    // getDisplayMedia without preferCurrentTab opens an unanswerable headless
    // Desktop Media Picker dialog that permanently wedges capture on the tab.
    const requestStream = window.__morikoRtcStreamId
      ? () => navigator.mediaDevices.getUserMedia({
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: window.__morikoRtcStreamId,
              maxWidth: targetW,
              maxHeight: targetH,
              maxFrameRate: 30,
            },
          },
          audio: false,
        })
      : () => navigator.mediaDevices.getDisplayMedia({
          video: { width: { ideal: targetW }, height: { ideal: targetH }, frameRate: { ideal: 30, max: 30 } },
          preferCurrentTab: true,
          selfBrowserSurface: 'include',
          audio: false,
        });

    log('acquiring tab capture (' + targetW + 'x' + targetH + ')');
    const p = requestStream();
    try {
      const s = await cap(p, 6000);
      const track = s.getVideoTracks()[0];
      const settings = track ? track.getSettings() : {};
      const surface = settings.displaySurface || 'unknown';
      log('acquired: ' + (settings.width || '?') + 'x' + (settings.height || '?') + ' surface=' + surface);
      if (surface === 'monitor') {
        for (const t of s.getTracks()) { try { t.stop(); } catch {} }
        throw new Error('surface=monitor rejected by privacy guard');
      }
      log('acquire OK surface=' + surface);
      return s;
    } catch (error) {
      p.then(st => { for (const t of st.getTracks()) { try { t.stop(); } catch {} } }).catch(() => {});
      if (seq === startSeq) {
        const errText = ((error && error.name) || 'Error') + ': ' + ((error && error.message) || error);
        log('acquire FAILED: ' + errText);
        signal({ type: 'acquire-attempt-failed', error: String(error && error.message || error) });
      }
      throw error;
    }
  }

  function cleanupMedia() {
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch {}
      pc = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) { try { track.stop(); } catch {} }
      stream = null;
    }
    iceQueue = [];
  }

  async function start(w, h) {
    setTargetSize(w, h);
    const seq = ++startSeq;
    log('start() requested at ' + desiredWidth + 'x' + desiredHeight);
    cleanupMedia();
    if (seq !== startSeq) return;
    signal({ type: 'acquiring' });
    const s = await acquire(seq);
    if (seq !== startSeq) {
      for (const t of s.getTracks()) { try { t.stop(); } catch {} }
      return;
    }
    stream = s;
    for (const track of stream.getVideoTracks()) {
      await applyTrackConstraints(track);
      track.addEventListener('ended', () => {
        if (seq === startSeq) signal({ type: 'rtc-ended' });
      });
    }
    if (seq !== startSeq) return;
    const localPc = new RTCPeerConnection({ iceServers: [] });
    pc = localPc;
    localPc.onicecandidate = (event) => {
      if (seq === startSeq && event.candidate) signal({ type: 'ice', candidate: event.candidate.toJSON() });
    };
    localPc.onconnectionstatechange = () => {
      if (seq === startSeq) signal({ type: 'state', state: localPc ? localPc.connectionState : 'closed' });
    };
    for (const track of stream.getTracks()) {
      const sender = localPc.addTrack(track, stream);
      try {
        if (sender && typeof sender.getParameters === 'function' && typeof sender.setParameters === 'function') {
          const params = sender.getParameters();
          params.degradationPreference = 'maintain-resolution';
          void sender.setParameters(params).catch((err) => {
            log('setParameters warning: ' + String(err && err.message || err));
          });
        }
      } catch (err) {
        log('setParameters warning: ' + String(err && err.message || err));
      }
    }
    const offer = await localPc.createOffer();
    if (seq !== startSeq) return;
    await localPc.setLocalDescription(offer);
    if (seq !== startSeq) return;
    log('offer created (' + localPc.localDescription.sdp.length + ' bytes sdp) — sending to panel');
    signal({ type: 'offer', sdp: localPc.localDescription.sdp });
  }

  async function accept(sdp) {
    if (!pc) return;
    await pc.setRemoteDescription({ type: 'answer', sdp });
    for (const candidate of iceQueue.splice(0)) {
      try { await pc.addIceCandidate(candidate); } catch (err) {
        log('addIceCandidate warning: ' + String(err && err.message || err));
      }
    }
  }

  async function addIce(candidate) {
    if (!pc) return;
    if (!pc.remoteDescription) { iceQueue.push(candidate); return; }
    try { await pc.addIceCandidate(candidate); } catch (err) {
      log('addIceCandidate warning: ' + String(err && err.message || err));
    }
  }

  async function stop() {
    ++startSeq;
    cleanupMedia();
  }

  async function resize(w, h) {
    setTargetSize(w, h);
    if (!stream) return { active: false, width: 0, height: 0 };
    let lastSettings = null;
    for (const track of stream.getVideoTracks()) {
      const s = await applyTrackConstraints(track);
      if (s) lastSettings = s;
    }
    const settings = lastSettings || getSettings();
    const width = Number(settings && settings.width) || 0;
    const height = Number(settings && settings.height) || 0;
    log('resize applied: requested=' + desiredWidth + 'x' + desiredHeight + ' track=' + width + 'x' + height);
    return { active: Boolean(stream), width, height };
  }

  window.__morikoRtc = { start, accept, addIce, stop, resize, getSettings, setStreamId: (id) => { window.__morikoRtcStreamId = id; } };
})();
`;
