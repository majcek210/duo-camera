// A plain call between two people. It knows nothing about the extension.
(() => {
  'use strict';
  const { PEER_OPTIONS, RELAY_URL } = window.DUO_WEB;
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $('say').textContent = text; };
  const room = new URLSearchParams(location.search).get('room');
  const joining = /^room-[a-z0-9]{12}$/.test(room ?? '');
  let local, peer, call, timer = 0, tries = 0, over = false;
  let iceServers = [{ urls: 'stun:stun.cloudflare.com:3478' }];

  // A chat belongs to the first person who joins. Their browser keeps this key, so they
  // can come back after a drop, and nobody else with the link can take their place.
  let owner = null;
  function myKey() {
    try { return localStorage['duoRoomKey:' + room] ??= crypto.randomUUID(); } // one per chat, so a host can't use it elsewhere
    catch { return myKey.once ??= crypto.randomUUID(); }
  }

  function card(title, text, button) {
    $('card').hidden = !title;
    $('title').textContent = title ?? '';
    $('text').textContent = text ?? '';
    $('go').hidden = !button;
    $('go').disabled = false;
    $('go').textContent = button ?? '';
  }
  if (room && !joining) return card('This link is not valid', 'Ask for a new one.');
  if (joining) card('Join the video chat', 'The other side can have up to 4 friends with them. Everyone there sees and hears you.', 'Turn on camera and join');

  function show(stream) {
    $('main').srcObject = stream ?? local;
    $('main').muted = !stream;
    $('self').hidden = !stream;
    $('self').srcObject = stream ? local : null;
    $('bar').hidden = false;
  }

  function attach(next) {
    call?.close();
    const mine = call = next;
    let seen = false;
    const ended = () => {
      if (call !== mine) return;
      call = null;
      show(null);
      if (over) return;
      if (joining) return retry('Reconnecting…');
      say('They left. The same link still works.');
      $('card').hidden = false;
    };
    mine.on('close', ended);
    mine.on('error', ended);
    mine.on('stream', (stream) => {
      if (call !== mine || seen) return;
      seen = true;
      tries = 0;
      show(stream);
      card();
      say('');
    });
    // PeerJS can miss a dead line, so look for one.
    let lost = 0;
    const watch = setInterval(() => {
      const state = mine.peerConnection?.connectionState;
      if (call !== mine) return clearInterval(watch);
      lost = state === 'connected' ? 0 : lost + 1;
      if (state === 'failed' || lost > 20) { clearInterval(watch); mine.close(); ended(); }
    }, 1000);
  }

  function retry(text) {
    if (over) return;
    clearTimeout(timer);
    if (tries > 8) {
      peer?.destroy();
      return card('Can’t connect', 'The chat may be over, or one of your networks blocks video calls. Try phone data or other Wi-Fi, or turn off a VPN.', 'Try again');
    }
    say(text);
    timer = setTimeout(connect, Math.min(1500 * 2 ** tries++, 10000));
  }

  const roomId = room ?? 'room-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');
  function connect() {
    peer?.destroy();
    const mine = peer = new Peer(joining ? crypto.randomUUID() : roomId, { ...PEER_OPTIONS, config: { iceServers, bundlePolicy: 'max-bundle' } });
    mine.on('open', () => {
      if (peer !== mine) return;
      if (joining) { say('Calling…'); return attach(mine.call(room, local, { metadata: { type: 'room', key: myKey() } })); }
      if ($('link').value) return;
      $('link').value = location.origin + location.pathname + '?room=' + roomId;
      card('Send this link', 'The chat starts when they open it. Keep this page open.');
      $('share').hidden = false;
    });
    mine.on('call', (incoming) => {
      const { type, key } = incoming.metadata ?? {};
      if (joining || type !== 'room' || typeof key !== 'string' || key.length < 32) return incoming.close();
      if (owner !== null && key !== owner) {
        mine.connect(incoming.peer, { metadata: { type: 'taken' } });
        return incoming.close();
      }
      owner = key;
      incoming.answer(local);
      attach(incoming);
    });
    mine.on('connection', (note) => {
      if (!joining || peer !== mine || note.peer !== room || note.metadata?.type !== 'taken') return note.close();
      over = true;
      call = null;
      mine.destroy();
      say('');
      card('Someone else is in this chat', 'Ask for a new link.');
    });
    mine.on('error', (err) => {
      if (peer !== mine) return;
      if (err.type === 'peer-unavailable') {
        if (!joining) return; // someone who was turned away has left, which is no reason to stop
        call = null;
        return retry('They aren’t there yet. Trying again…');
      }
      if (!call) retry('Can’t reach the calling service. Trying again…');
    });
    mine.on('disconnected', () => setTimeout(() => { if (peer === mine && mine.disconnected && !mine.destroyed) mine.reconnect(); }, 3000));
  }

  $('go').onclick = async () => {
    $('go').disabled = true;
    tries = 0; over = false;
    if (!local) {
      try { local = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); }
      catch (err) {
        return card('No camera', err.name === 'NotAllowedError' ? 'Allow the camera and microphone in the address bar, then try again.' : 'Connect a camera and microphone, or close other apps that use them.', 'Try again');
      }
      const pass = RELAY_URL && await fetch(RELAY_URL, { method: 'POST', signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
      iceServers = pass?.iceServers ?? iceServers;
    }
    show(null);
    if (joining) card();
    connect();
  };
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText($('link').value).catch(() => $('link').select());
    $('copy').textContent = 'Copied';
    setTimeout(() => { $('copy').textContent = 'Copy'; }, 2000);
  };
  const flip = (tracks) => { tracks.forEach((t) => { t.enabled = !t.enabled; }); return tracks[0]?.enabled; };
  $('mic').onclick = () => { $('mic').textContent = flip(local.getAudioTracks()) ? 'Mute' : 'Unmute'; };
  $('cam').onclick = () => { $('cam').textContent = flip(local.getVideoTracks()) ? 'Camera off' : 'Camera on'; };
  $('leave').onclick = () => { over = true; location.href = location.pathname; };
  addEventListener('pagehide', () => { over = true; peer?.destroy(); });
})();
