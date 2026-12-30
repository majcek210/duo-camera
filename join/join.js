// The page a friend opens. Calls the host, and receives the chat in a second call.
(() => {
  'use strict';
  const { PEER_OPTIONS, RELAY_URL } = window.DUO_WEB;
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $('say').textContent = text; };
  function card(title, text, button) {
    $('card').hidden = !title;
    $('title').textContent = title ?? '';
    $('text').textContent = text ?? '';
    $('go').hidden = !button;
    $('go').textContent = button ?? '';
  }
  const hostId = new URLSearchParams(location.search).get('peer') ?? '';
  if (!/^duo-[a-z0-9]{12}$/.test(hostId)) return card('This link is not valid', 'Ask your friend for a new one.');

  const mobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  const wanted = {
    video: {
      width: { ideal: mobile ? 480 : 640 }, height: { ideal: mobile ? 360 : 480 },
      frameRate: { ideal: mobile ? 20 : 24 }, aspectRatio: { ideal: 4 / 3 }, facingMode: 'user'
    },
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  };
  let local, peer, call, hostStream, chatStream, chatCall;
  let iceServers = [{ urls: 'stun:stun.cloudflare.com:3478' }];
  let relayed = !RELAY_URL; // true once there is a pass, or none is meant to be used
  let passedAt = 0;
  async function askRelay() {
    if (!RELAY_URL || (relayed && Date.now() - passedAt < 3_600_000)) return; // passes expire
    try {
      const answer = await fetch(RELAY_URL, { method: 'POST', signal: AbortSignal.timeout(4000) });
      if (!answer.ok) throw Error(`${answer.status} ${await answer.text()}`);
      iceServers = (await answer.json()).iceServers;
      relayed = true;
      passedAt = Date.now();
    } catch (err) { console.warn('Duo: no relay,', err.message); }
  }
  let running = false, tries = 0, waits = 0, turns = 0, retryTimer = 0, blocker = '';

  // ---------- this tab's place ----------
  // The host knows a friend by id. After a reload the same id takes the place back. A
  // duplicated tab copies the id, so each tab locks its own while it is open.
  let seat;
  const lockSeat = (id) => new Promise((ok, no) => {
    navigator.locks.request('duo-seat:' + id, { signal: AbortSignal.timeout(1000) }, () => { ok(); return new Promise(() => {}); }).catch(no);
  });
  async function takeSeat() {
    const key = 'duo-seat:' + hostId;
    try {
      seat = JSON.parse(sessionStorage.getItem(key));
      await lockSeat(seat.id);
    } catch {
      seat = { id: crypto.randomUUID(), token: crypto.randomUUID() };
      try { await lockSeat(seat.id); sessionStorage.setItem(key, JSON.stringify(seat)); } catch { /* a reload will look like someone new */ }
    }
  }
  const seated = takeSeat();
  // Stays the same in a new tab, so the host can free the place an old tab left behind.
  let who = crypto.randomUUID();
  try {
    const kept = JSON.parse(localStorage.getItem('duo-who'));
    if (kept?.hostId === hostId) who = kept.who;
    else localStorage.setItem('duo-who', JSON.stringify({ hostId, who }));
  } catch { /* storage is off */ }
  // The same link opened again takes the call over, since there may be no second place.
  const tabs = new BroadcastChannel('duo-link:' + hostId);
  tabs.onmessage = () => { if (running) finish('Open in another tab', 'You opened this link again, so the call moved there.', 'Bring it back here'); };

  // ---------- picture and sound ----------
  function render() {
    const main = chatStream ?? hostStream ?? null, corner = chatStream ? hostStream ?? null : null;
    if ($('main').srcObject !== main) $('main').srcObject = main;
    if ($('host').srcObject !== corner) $('host').srcObject = corner;
    $('host').hidden = !corner;
    if (hostStream || chatStream) card();
  }
  // Phones pause videos for calls and other apps, and some browsers refuse sound until a tap.
  setInterval(() => {
    if (document.hidden) return;
    for (const video of [$('main'), $('host')]) {
      if (!video.srcObject?.active || !video.paused) continue;
      video.play().catch((err) => {
        if (err.name !== 'NotAllowedError' || video.muted) return;
        video.muted = true;
        $('sound').hidden = false;
        video.play().catch(() => {});
      });
    }
  }, 1000);
  $('sound').onclick = () => {
    $('sound').hidden = true;
    for (const video of [$('main'), $('host')]) { video.muted = false; video.play().catch(() => {}); }
  };

  // ---------- devices ----------
  const videoSender = () => call?.peerConnection?.getSenders().find((s) => s === call.camera || s.track?.kind === 'video');
  // A phone sends black while its owner looks at another app. Send nothing instead, and
  // the host's picture closes the gap.
  function sendPicture() {
    const track = local?.getVideoTracks()[0], sender = videoSender();
    if (!track || !sender) return;
    call.camera = sender;
    sender.replaceTrack(track.muted ? null : track).catch(() => {});
  }
  function watchDevice(track) {
    if (track.kind === 'video') { track.onmute = track.onunmute = sendPicture; track.device = track.getSettings().deviceId; }
    track.onended = () => replaceDevice(track);
  }
  async function replaceDevice(old) {
    if (!running || !local?.getTracks().includes(old)) return;
    say(old.kind === 'audio' ? 'Your microphone has stopped.' : 'Your camera has stopped.');
    // Someone may pull a camera out on purpose, so only that same one comes back.
    const ask = old.kind === 'audio' ? { audio: wanted.audio } : { video: { ...wanted.video, deviceId: { exact: old.device } } };
    const found = await navigator.mediaDevices.getUserMedia(ask).catch(() => null);
    const track = found?.getTracks()[0];
    if (!track) return; // 'devicechange' tries again
    if (!running) return track.stop();
    if (!local.getTracks().includes(old)) return track.stop();
    track.device = old.device;
    local.removeTrack(old);
    local.addTrack(track);
    watchDevice(track);
    if (track.kind === 'video') sendPicture();
    else call?.peerConnection?.getSenders().find((s) => s.track === old)?.replaceTrack(track).catch(() => {});
    say('');
  }
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    local?.getTracks().filter((t) => t.readyState === 'ended').forEach(replaceDevice);
  });

  let awake = null;
  const stayAwake = async () => { if (running && !document.hidden) awake = await navigator.wakeLock?.request('screen').catch(() => null); };

  // ---------- what may be in the way ----------
  // Both browsers list the addresses they can be reached at. A VPN or privacy extension
  // hides them, which shows whose side the problem is on. Nothing is reported to anyone.
  const offers = (description, types) => new RegExp(` udp .* typ (${types})`, 'i').test(description?.sdp ?? '');
  const tips = {
    mine: 'A VPN or privacy extension in this browser seems to block the call. Turn it off, or open the link in another browser.',
    theirs: 'A VPN or privacy extension in your friend’s browser seems to block the call. Ask them to turn it off for this call.',
    myNetwork: 'Your network seems to block video calls. Try phone data or other Wi-Fi.',
    theirNetwork: 'Your friend’s network seems to block video calls. Ask them to try phone data or other Wi-Fi.',
    noRelay: 'There is no direct way between your networks, and the relay isn’t available right now. Try phone data or other Wi-Fi, or turn off a VPN.',
    either: 'One of your networks seems to block video calls. Try phone data or other Wi-Fi, or turn off a VPN.'
  };
  function lookForBlocker(pc) {
    if (!relayed) return 'noRelay';
    const mine = pc.localDescription, theirs = pc.remoteDescription;
    if (!offers(mine, 'host|srflx')) return 'mine';
    if (!offers(theirs, 'host|srflx')) return 'theirs';
    const a = offers(mine, 'srflx'), b = offers(theirs, 'srflx');
    return a === b ? 'either' : a ? 'theirNetwork' : 'myNetwork';
  }

  // ---------- calls ----------
  const limitVideo = (kbps) => (sdp) => sdp.replace(/(m=video[^\r\n]*\r\n(?:c=[^\r\n]*\r\n)?)/, `$1b=AS:${kbps}\r\n`);

  // 'stream' fires before media flows, so wait for decoded frames.
  function watch(target, isCurrent, onPicture, onLost) {
    let frames = 0, seen = false, still = false;
    const begun = Date.now();
    let moved = begun, linked = begun;
    const timer = setInterval(async () => {
      const pc = target.peerConnection;
      if (!isCurrent() || !pc) return clearInterval(timer);
      let decoded = 0;
      (await pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') decoded += s.framesDecoded || 0; });
      if (!isCurrent()) return;
      const now = Date.now();
      if (document.hidden) moved = Math.max(moved, now - 4000); // browsers skip unseen pictures
      if (pc.connectionState === 'connected') linked = now;
      if (decoded > frames) {
        moved = now;
        if (!seen) { seen = true; onPicture(); }
      }
      frames = decoded;
      const paused = seen && now - moved > 8000;
      if (target === call && paused !== still) { still = paused; say(still ? 'The picture has stopped.' : ''); }
      if (!seen && target === call && now - begun > 7000) { blocker = lookForBlocker(pc); say(tips[blocker]); }
      if (pc.connectionState === 'failed' || now - linked > (seen ? 30000 : 12000)) { clearInterval(timer); onLost(); }
      else if (!seen && now - begun > 12000) say('Connected, but your friend’s camera isn’t sending a picture.');
    }, 500);
  }

  function hangUp() {
    clearTimeout(retryTimer);
    const old = peer;
    peer = call = chatCall = null;
    hostStream = chatStream = undefined;
    old?.destroy();
    render();
  }
  function finish(title, text, button) {
    running = false;
    hangUp();
    local?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    local = null;
    $('self').hidden = true;
    awake?.release().catch(() => {});
    say('');
    card(title, text, button);
  }
  function retry(text, wait) {
    if (!running) return;
    hangUp();
    if (wait ? ++waits > 40 : ++tries > 6) {
      return finish('Can’t connect', tips[blocker] ?? 'Your friend may have ended the call. Ask them for a new link.', 'Try again');
    }
    say(text);
    retryTimer = setTimeout(connect, wait ? 5000 : 1500 * 2 ** (tries - 1));
  }

  async function connect() {
    hangUp();
    const turn = ++turns;
    await askRelay(); // a pass that was refused before may be there now
    if (!running || turn !== turns) return;
    const mine = peer = new Peer(seat.id, { ...PEER_OPTIONS, token: seat.token, config: { iceServers, bundlePolicy: 'max-bundle' } });
    mine.on('open', () => { if (peer === mine && !call) dial(); });
    mine.on('error', (err) => {
      if (peer !== mine || hostStream) return; // a running call survives signaling trouble
      if (err.type === 'unavailable-id') { seat = { id: crypto.randomUUID(), token: crypto.randomUUID() }; return retry('Reconnecting…'); }
      retry(err.type === 'peer-unavailable' ? 'Your friend isn’t there right now. Trying again…' : 'Can’t reach the calling service. Trying again…');
    });
    mine.on('disconnected', () => setTimeout(() => { if (peer === mine && mine.disconnected && !mine.destroyed) mine.reconnect(); }, 3000));
    mine.on('connection', (note) => {
      if (peer !== mine || note.peer !== hostId) return note.close();
      if (note.metadata?.type === 'ended') finish('Your friend ended the call', 'Ask them for a new link to join again.');
      else if (note.metadata?.type === 'full' && !hostStream) retry('This call is full. Waiting for a place…', true);
    });
    mine.on('call', (incoming) => {
      if (peer !== mine || incoming.peer !== hostId || incoming.metadata?.type !== 'match-relay' || !call) return incoming.close();
      const old = chatCall;
      chatCall = incoming;
      old?.close();
      const end = () => { if (chatCall === incoming) { chatCall = null; chatStream = undefined; render(); } };
      incoming.on('close', end);
      incoming.on('error', end);
      incoming.on('stream', (stream) => watch(incoming, () => chatCall === incoming, () => { chatStream = stream; render(); }, () => { incoming.close(); end(); }));
      incoming.answer(undefined, { sdpTransform: limitVideo(800) }); // receive only
    });
  }

  function dial() {
    const waiting = 'Waiting for your friend to turn on their camera. The call starts by itself.';
    say(waits ? waiting : 'Calling your friend…');
    // The host answers at once when their camera is on.
    const unanswered = setTimeout(() => { if (call === mine) say(waiting); }, 5000);
    const mine = call = peer.call(hostId, local, { metadata: { type: 'guest-camera', who }, sdpTransform: limitVideo(1000) });
    const lost = () => { if (call === mine) retry('Reconnecting…'); };
    const patience = setTimeout(() => { if (call === mine) retry(waiting, true); }, 20000);
    // When the host ends the session, the call closes just before the message that says so.
    const closed = () => { clearTimeout(patience); clearTimeout(unanswered); if (call === mine) { say('Reconnecting…'); setTimeout(lost, 2500); } };
    mine.on('close', closed);
    mine.on('error', closed);
    mine.on('stream', (stream) => {
      clearTimeout(patience);
      clearTimeout(unanswered);
      if (call !== mine || mine.answered) return;
      mine.answered = true;
      say('Your friend answered. Connecting…');
      watch(mine, () => call === mine, () => {
        tries = waits = 0;
        blocker = '';
        hostStream = stream;
        say('');
        render();
        const sender = videoSender(), params = sender?.getParameters();
        if (!params?.encodings?.length) return;
        params.encodings[0].maxBitrate = mobile ? 400_000 : 900_000;
        sender.setParameters(params).catch(() => {});
        sendPicture();
      }, lost);
    });
  }

  // Don't sit out a pause once the network or the person is back.
  const hurry = () => { if (running && !call && !document.hidden) { clearTimeout(retryTimer); connect(); } };
  addEventListener('online', hurry);
  document.addEventListener('visibilitychange', () => { stayAwake(); if (retryTimer && !peer) hurry(); });

  $('go').onclick = async () => {
    card();
    say('Allow your camera and microphone.');
    const asked = askRelay();
    try { local = await navigator.mediaDevices.getUserMedia(wanted); }
    catch (err) {
      say('');
      return card('No camera', {
        NotAllowedError: 'Allow the camera and microphone in the browser’s settings, then try again. If the link opened inside another app, open it in Chrome or Safari.',
        NotFoundError: 'Connect a camera and microphone, then try again.',
        NotReadableError: 'Close other apps that use your camera, then try again.'
      }[err.name] ?? err.message, 'Try again');
    }
    local.getTracks().forEach(watchDevice);
    $('self').srcObject = local;
    $('self').hidden = false;
    await asked;
    await seated;
    tabs.postMessage('here');
    running = true;
    tries = waits = 0;
    stayAwake();
    connect();
  };
  addEventListener('pagehide', () => { running = false; peer?.destroy(); });
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); }); // came back with the Back button, call gone
})();
