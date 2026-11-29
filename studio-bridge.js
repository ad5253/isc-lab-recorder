(function () {
  const params = new URLSearchParams(window.location.search);
  if (params.get('studio') !== '1') return;

  const speedParam = parseFloat(params.get('speed') || '0.5');
  const clampedSpeed = Math.min(1, Math.max(0.3, isNaN(speedParam) ? 0.5 : speedParam));

  // ── FIX 1: preserveDrawingBuffer shim ───────────────────────────────────────
  // Chemistry labs use multi-pass WebGL (SSAO, bloom, DOF) which loses the
  // last-rendered frame without this flag, giving captureStream() blank frames
  // and causing GPU context loss. Must patch BEFORE THREE.WebGLRenderer init.
  (function patchPreserveDrawingBuffer() {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (type === 'webgl' || type === 'webgl2') {
        attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
      }
      return origGetContext.call(this, type, attrs);
    };
  })();

  // ── Detect subject from URL ─────────────────────────────────────────────────
  const IS_CHEMISTRY = window.location.pathname.includes('/chemistry/');

  // Set speed in localStorage before lab scripts initialize
  try {
    localStorage.setItem('labAutoSpeed', String(clampedSpeed));
  } catch (e) {}

  // Inject No-UI CSS immediately
  const style = document.createElement('style');
  style.id = 'studio-noui-style';
  style.textContent = `
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: 100% !important;
      height: 100% !important;
      overflow: hidden !important;
      background: #1d1e20 !important;
    }
    body.studio-noui > *:not(#canvas-container) {
      display: none !important;
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
    body.studio-noui #canvas-container {
      display: block !important;
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      z-index: 1 !important;
      margin: 0 !important;
      padding: 0 !important;
    }
    body.studio-noui #canvas-container > *:not(#canvas3d) {
      display: none !important;
    }
    body.studio-noui #canvas3d {
      display: block !important;
      width: 100% !important;
      height: 100% !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);

  function applyNoUiClass() {
    if (document.body) {
      document.body.classList.add('studio-noui');
    }
  }
  if (document.body) applyNoUiClass();
  else document.addEventListener('DOMContentLoaded', applyNoUiClass);

  // Neutralize UI-inset camera shifts (when UI is hidden, getBoundingClientRect() returns 0,
  // which otherwise tricks screenInsets/updateViewOffset into shifting the camera downward by H/2).
  function patchCameraFraming() {
    if (typeof THREE !== 'undefined' && THREE.PerspectiveCamera && THREE.PerspectiveCamera.prototype) {
      THREE.PerspectiveCamera.prototype.setViewOffset = function () {
        this.view = null;
        this.updateProjectionMatrix();
      };
    }
    if (typeof window.screenInsets === 'function') {
      window.screenInsets = function () {
        return { W: window.innerWidth, Hh: window.innerHeight, top: 0, bottom: 0, left: 0 };
      };
    }
    if (typeof window.updateViewOffset === 'function') {
      window.updateViewOffset = function () {
        if (typeof camera !== 'undefined' && camera && camera.clearViewOffset) {
          camera.clearViewOffset();
          camera.updateProjectionMatrix();
        }
      };
    }
    if (typeof camera !== 'undefined' && camera && camera.clearViewOffset) {
      camera.clearViewOffset();
      camera.updateProjectionMatrix();
    }
  }
  patchCameraFraming();

  // Studio Recorder State
  let recorder = null;
  let chunks = [];
  let events = [];
  let t0 = 0;
  let recording = false;
  let finished = false;
  let lastCapKey = '';
  let physicsStarted = false;
  let pollTimer = null;

  function elapsed() {
    return t0 ? Number(((performance.now() - t0) / 1000).toFixed(3)) : 0;
  }

  function post(msg) {
    try {
      window.parent.postMessage(Object.assign({ source: 'isc-studio-bridge' }, msg), '*');
    } catch (e) {}
  }

  function logEvent(kind, title, text, extra) {
    if (!recording) return;
    const key = kind + '|' + (title || '') + '|' + (text || '');
    if (key === lastCapKey) return;
    lastCapKey = key;
    const ev = Object.assign(
      {
        t: elapsed(),
        kind: kind,
        title: String(title || '').replace(/<[^>]+>/g, '').trim(),
        text: String(text || '').replace(/<[^>]+>/g, '').trim(),
      },
      extra || {}
    );
    events.push(ev);
    post({ type: 'event', event: ev });
  }

  function pickMimeType() {
    const candidates = [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    if (typeof MediaRecorder === 'undefined') return '';
    for (const m of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(m)) return m;
      } catch (e) {}
    }
    return '';
  }

  function hookLabEvents() {
    // Chemistry: hook autoCaption if present
    if (typeof window.autoCaption === 'function' && !window.autoCaption.__studioHooked) {
      const origAutoCap = window.autoCaption;
      window.autoCaption = function (title, body) {
        logEvent('caption', title, body, {
          testId: typeof curTest === 'function' && curTest() ? curTest().id : undefined,
          stepKey: typeof currentStep === 'function' && currentStep() ? currentStep().key : undefined,
        });
        const cleanTitle = String(title || '');
        if (/Done\s*[✓✔]/i.test(cleanTitle) && recording && !finished) {
          finished = true;
          setTimeout(() => stopRecording('auto_done'), 1800);
        }
        return origAutoCap.apply(this, arguments);
      };
      window.autoCaption.__studioHooked = true;
    }

    // Observe DOM caption elements as fallback (works for both Chemistry & Physics)
    const capTitleEl = document.getElementById('auto-cap-title');
    const capBodyEl = document.getElementById('auto-cap-body') || document.getElementById('auto-cap-text');
    if (capTitleEl && !capTitleEl.__studioObserved) {
      capTitleEl.__studioObserved = true;
      const obs = new MutationObserver(() => {
        const t = capTitleEl.textContent || '';
        const b = capBodyEl ? capBodyEl.textContent || '' : '';
        if (t.trim()) {
          logEvent('caption', t, b);
          if (/Done\s*[✓✔]/i.test(t) && recording && !finished) {
            finished = true;
            setTimeout(() => stopRecording('auto_done'), 1800);
          }
        }
      });
      obs.observe(capTitleEl, { childList: true, characterData: true, subtree: true });
    }

    // Physics: observe #kit-say and #kb-auto button state
    const kitSay = document.getElementById('kit-say');
    if (kitSay && !kitSay.__studioObserved) {
      kitSay.__studioObserved = true;
      const obsSay = new MutationObserver(() => {
        const txt = kitSay.textContent || '';
        if (txt.trim()) logEvent('say', 'Step', txt);
      });
      obsSay.observe(kitSay, { childList: true, characterData: true, subtree: true });
    }
  }

  function startRecording(opts) {
    if (recording) return;
    const fps = (opts && opts.fps) || parseInt(params.get('fps') || '30', 10) || 30;
    const speed = (opts && opts.speed) || clampedSpeed;

    try {
      localStorage.setItem('labAutoSpeed', String(speed));
      if (typeof window.setAutoSpeed === 'function') window.setAutoSpeed(speed);
    } catch (e) {}

    const canvas = document.getElementById('canvas3d') || document.querySelector('canvas');
    if (!canvas || typeof canvas.captureStream !== 'function') {
      post({ type: 'error', message: 'Canvas captureStream() is not supported on this browser.' });
      return;
    }

    hookLabEvents();

    // ── FIX 2: Lower pixel-ratio for Chemistry to prevent GPU OOM ────────────
    // Chemistry has SSAO + bloom + DOF — full DPR recording exhausts VRAM fast
    if (IS_CHEMISTRY) {
      try {
        // Try global `renderer` first, then THREE.WebGLRenderer instances
        if (typeof renderer !== 'undefined' && renderer && renderer.setPixelRatio) {
          renderer.setPixelRatio(1.0);
          if (typeof window.resizeTargets === 'function') window.resizeTargets();
        }
      } catch (e) {}
      // Also noop resize dispatch that chemistry labs fire on load
      try {
        if (typeof renderer !== 'undefined' && renderer && typeof renderer.setSize === 'function') {
          const origSetSize = renderer.setSize.bind(renderer);
          renderer.setSize = function (w, h, updateStyle) {
            // Cap at 1280×720 during recording to avoid VRAM OOM
            origSetSize(Math.min(w, 1280), Math.min(h, 720), updateStyle);
          };
        }
      } catch (e) {}
    }

    chunks = [];
    events = [];
    lastCapKey = '';
    finished = false;
    physicsStarted = false;

    const stream = canvas.captureStream(fps);
    const mimeType = pickMimeType();
    const recOpts = { videoBitsPerSecond: 8000000 };
    if (mimeType) recOpts.mimeType = mimeType;

    try {
      recorder = new MediaRecorder(stream, recOpts);
    } catch (e) {
      recorder = new MediaRecorder(stream);
    }

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    recorder.onstop = () => {
      recording = false;
      clearInterval(pollTimer);
      const finalMime = recorder.mimeType || mimeType || 'video/webm';
      const blob = new Blob(chunks, { type: finalMime });
      post({
        type: 'finished',
        mimeType: finalMime,
        blob: blob,
        events: events,
        durationSec: elapsed(),
      });
    };

    t0 = performance.now();
    recording = true;
    recorder.start(1000);
    logEvent('start', 'Recording started', `speed=${speed}, fps=${fps}`);
    post({ type: 'started', mimeType: recorder.mimeType || mimeType, speed: speed, fps: fps });

    // ── FIX 3: Delay startAuto() — Chemistry needs longer init time ──────────
    // Physics: 400ms is fine.  Chemistry: SSAO/bloom/DOF need ~1800ms to settle.
    const autoDelay = IS_CHEMISTRY ? 1800 : 400;
    setTimeout(() => {
      try {
        if (typeof window.startAuto === 'function') {
          window.startAuto();
        } else {
          const kbAuto = document.getElementById('kb-auto');
          if (kbAuto) {
            physicsStarted = true;
            kbAuto.click();
          }
        }
      } catch (e) {
        post({ type: 'error', message: 'Failed to trigger Auto mode: ' + e.message });
      }
    }, autoDelay);

    // Poll physics completion (#kb-auto goes from "Stop" back to "Auto")
    pollTimer = setInterval(() => {
      if (!recording || finished) return;
      const kbAuto = document.getElementById('kb-auto');
      if (kbAuto) {
        const txt = (kbAuto.textContent || '').toLowerCase();
        if (txt.includes('stop')) {
          physicsStarted = true;
        } else if (physicsStarted && txt.includes('auto')) {
          finished = true;
          logEvent('done', 'Physics Auto complete', '');
          setTimeout(() => stopRecording('physics_done'), 1800);
        }
      }
    }, 500);
  }

  function stopRecording(reason) {
    if (!recording || !recorder) return;
    logEvent('stop', 'Recording stopped', reason || 'manual');
    try {
      if (typeof window.stopAuto === 'function') window.stopAuto();
    } catch (e) {}
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch (e) {}
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.cmd === 'start') startRecording(d);
    if (d.cmd === 'stop') stopRecording('manual');
  });

  // ── FIX 5: DO NOT use window.addEventListener('load') ──────────────────
  // studio-bridge.js is always the LAST <script> in the HTML file (line ~10052
  // in chemistry, ~8236 in physics). By the time this IIFE runs:
  //   • Three.js is loaded, renderer exists, canvas is rendering
  //   • The lab's init() and animate() have already been called
  //   • The DOM is fully parsed (we're at the end of <body>)
  //
  // The window 'load' event waits for ALL sub-resources (Google Fonts, images)
  // to finish. Google Fonts loads 3 families × 5 weights = 15+ font files from
  // fonts.gstatic.com.  On a slow or flaky connection this blocks for 5-10 MINUTES,
  // keeping the recorder stuck on "Loading lab…".  We don't need any of those
  // resources — just the WebGL canvas — so we proceed immediately.

  function studioInit() {
    applyNoUiClass();
    patchCameraFraming();
    try {
      if (typeof window.setAutoSpeed === 'function') window.setAutoSpeed(clampedSpeed);
    } catch (e) {}

    // ── Force low tier for Chemistry to disable post-processing ──────────
    // Chemistry's multi-pass pipeline (SSAO + bloom + DOF = 12+ GPU passes/frame)
    // overwhelms the GPU when combined with captureStream(). setTier('low') switches
    // to a single renderer.render() call, identical to how Physics labs work.
    if (IS_CHEMISTRY) {
      try {
        if (typeof setTier === 'function') setTier('low');
        if (typeof renderer !== 'undefined' && renderer) {
          renderer.setPixelRatio(1.0);
          renderer.setSize(Math.min(window.innerWidth, 1280), Math.min(window.innerHeight, 720));
        }
      } catch (e) {}
    }

    // Short stabilisation delay, then signal "ready" to the recorder
    const readyDelay = IS_CHEMISTRY ? 1500 : 500;
    setTimeout(() => {
      patchCameraFraming();
      if (!IS_CHEMISTRY) window.dispatchEvent(new Event('resize'));
      try {
        if (typeof window.actionCam === 'function') window.actionCam('bench');
      } catch (e) {}
      post({ type: 'ready' });
    }, readyDelay);
  }

  // Run immediately: the lab is already initialised (animate() was called earlier
  // in this same HTML file, thousands of lines above this <script>).
  // If by some chance the DOM body isn't there yet, fall back to DOMContentLoaded
  // (but NEVER window.load — that blocks on fonts).
  if (document.body) {
    studioInit();
  } else {
    document.addEventListener('DOMContentLoaded', studioInit);
  }
})();
