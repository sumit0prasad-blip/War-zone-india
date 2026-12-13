'use strict';
/* WAR ZONE INDIA social system (server side).
   Friends, requests, blocks, reports, teams/squads, invitations, notifications, chat, presence.
   Every action is authenticated by the server from the session token. Client-sent identities are never trusted:
   the only thing a client sends is the UID of the OTHER player it wants to act on. */
const crypto = require('crypto');

const MAXTEAM = 4, MAXFRIENDS = 100, MAXREQ = 30, INV_TTL = +process.env.WZI_INV_TTL || 120000, INV_GAP = +process.env.WZI_INV_GAP || 10000, MM_TTL = 90000;
const REASONS = ['cheating', 'abusive_chat', 'harassment', 'bad_name', 'other'];
const WNAMES = ['Kukri Pistol', 'Vajra AR', 'Chakra SMG', 'Toofan Shotgun', 'Garuda Sniper'];
const UID_RE = /^\d{8,12}$/;
class Err extends Error { constructor(m, c) { super(m); this.status = c || 400; } }
const lvlOf = xp => Math.floor(Math.sqrt((xp || 0) / 40)) + 1;
const lvlPct = xp => { const l = lvlOf(xp) - 1, a = l * l * 40, b = (l + 1) * (l + 1) * 40; return Math.max(0, Math.min(100, Math.round(((xp || 0) - a) / (b - a) * 100))); };

/* basic chat filter: lower-cased copy keeps the SAME length as the original so matches can be masked by position */
const BAD_LONG = ['fuck', 'shit', 'bitch', 'asshole', 'bastard', 'cunt', 'whore', 'nigger', 'faggot', 'madarchod', 'bhenchod', 'behenchod', 'chutiya', 'bhosdi', 'bhosdike', 'harami'];
const BAD_SHORT = ['dick', 'slut', 'nigga', 'retard', 'gandu', 'randi', 'lund', 'loda'];
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
const norm = s => s.toLowerCase().replace(/[01345@$!7]/g, c => LEET[c]);
const BAD_RE = new RegExp('(' + BAD_LONG.join('|') + ')|\\b(' + BAD_SHORT.join('|') + ')\\b', 'g');

module.exports = function createSocial(ctx) {
  const { db, save, byUid, users, inMatch } = ctx;
  const S = db.soc = db.soc || {};
  ['friends', 'blocks', 'notifs', 'recent', 'dm', 'teams', 'tmap'].forEach(k => { S[k] = S[k] || {}; });
  ['freqs', 'invites', 'reports'].forEach(k => { S[k] = S[k] || []; });
  S.nid = S.nid || 1;
  const nid = () => S.nid++;
  const now = () => Date.now();
  const conns = new Map();            // uid -> Set(Conn)   (runtime only)
  const teamChat = new Map();         // teamId -> [{f,n,txt,t}]  (runtime only)
  const rate = new Map(), rateR = new Map(), WLIM = +process.env.WZI_RATE || 40, chatRate = new Map(), muted = new Map(), viol = new Map(), lastMsg = new Map(), invRate = new Map();

  /* ---------- helpers ---------- */
  const okUid = v => typeof v === 'string' && UID_RE.test(v);
  const arr = (o, k) => o[k] || (o[k] = []);
  const isFriend = (a, b) => (S.friends[a] || []).includes(b);
  const hasBlocked = (a, b) => (S.blocks[a] || []).includes(b);
  const blockedEither = (a, b) => hasBlocked(a, b) || hasBlocked(b, a);
  const status = uid => { const c = conns.get(uid); return c && c.size ? (inMatch(uid) ? 'inmatch' : 'online') : 'offline'; };
  const priv = u => Object.assign({ dm: 'friends', req: true }, u.priv || {});
  const teamOf = uid => { const id = S.tmap[uid]; return id ? S.teams[id] || null : null; };
  const limit = (map, uid, n, ms) => { const t = now(), a = (map.get(uid) || []).filter(x => t - x < ms); a.push(t); map.set(uid, a); return a.length > n; };
  function push(uid, o) { const c = conns.get(uid); if (c) for (const k of c) k.send(o); }
  function sync(uids, why) { for (const id of new Set(uids)) push(id, { t: 'sync', why: why || '' }); }
  function need(uid) { const u = byUid(uid); if (!u) throw new Err('Player Not Found', 404); return u; }
  function target(me, uid) {                      // a player I may act on; blockers look "not found"
    if (!okUid(uid)) throw new Err('Player Not Found', 404);
    const t = byUid(uid); if (!t || hasBlocked(uid, me.uid)) throw new Err('Player Not Found', 404);
    return t;
  }
  function badges(u) {
    const st = u.stats || {}, l = lvlOf(u.xp), f = (S.friends[u.uid] || []).length, out = [];
    const add = (id, name, ok) => { if (ok) out.push({ id, name }); };
    add('first_blood', 'First Blood', st.kills >= 1); add('booyah', 'Booyah!', st.wins >= 1); add('veteran', 'Veteran (10 matches)', st.matches >= 10);
    add('sharpshooter', 'Sharpshooter (50 kills)', st.kills >= 50); add('champion', 'Champion (10 wins)', st.wins >= 10);
    add('social', 'Social (5 friends)', f >= 5); add('lvl10', 'Level 10', l >= 10);
    return out;
  }
  function favWeapon(u) { const wk = (u.stats && u.stats.wk) || {}; let b = -1, n = 0; for (const k of Object.keys(wk)) if (wk[k] > n) { n = wk[k]; b = +k; } return b >= 0 ? WNAMES[b] : ''; }
  const brief = u => ({ uid: u.uid, username: u.username, level: lvlOf(u.xp), ch: u.ch || 0 });
  const relation = (me, uid) => me.uid === uid ? 'self' : isFriend(me.uid, uid) ? 'friend' : hasBlocked(me.uid, uid) ? 'blocked'
    : S.freqs.some(r => r.from === me.uid && r.to === uid) ? 'outgoing' : S.freqs.some(r => r.from === uid && r.to === me.uid) ? 'incoming' : 'none';
  function notif(uid, type, from, text) {
    const a = arr(S.notifs, uid), n = { id: nid(), type, from: from || '', text, t: now(), read: false };
    a.unshift(n); if (a.length > 50) a.length = 50; save(); push(uid, { t: 'notif', n }); return n;
  }

  /* ---------- profile ---------- */
  const RANKS=[['Bronze I',0],['Bronze II',100],['Bronze III',200],['Silver I',300],['Silver II',450],['Silver III',600],['Gold I',800],['Gold II',1000],['Gold III',1250],['Platinum I',1500],['Platinum II',1800],['Platinum III',2150],['Diamond I',2500],['Diamond II',2900],['Diamond III',3350],['Heroic',3800],['Master',4500]];
  function rankInfo(rp){rp=Math.max(0,+rp||0);let i=0;for(let n=0;n<RANKS.length;n++)if(rp>=RANKS[n][1])i=n;const next=RANKS[i+1]?RANKS[i+1][1]:RANKS[i][1]+500;return {rank:RANKS[i][0],rp,nextRp:next,rankPct:Math.min(100,Math.round((rp-RANKS[i][1])/Math.max(1,next-RANKS[i][1])*100))};}
  function fullProfile(u) {
    const st = u.stats || {}, rank=rankInfo(u.rp);
    return { uid: u.uid, username: u.username, ch: u.ch || 0, xp: u.xp || 0, level: lvlOf(u.xp), levelPct: lvlPct(u.xp), rank:rank.rank, rp:rank.rp, rankPct:rank.rankPct, nextRp:rank.nextRp, created: u.created || 0,
      matches: st.matches || 0, wins: st.wins || 0, kills: st.kills || 0, history: (u.hist || []).slice(0, 20), badges: badges(u), favWeapon: favWeapon(u),
      friends: (S.friends[u.uid] || []).length, privacy: priv(u), country: 'IN' };
  }
  function publicProfile(me, t) {
    const st = t.stats || {}, rel = relation(me, t.uid), fr = rel === 'friend' || rel === 'self';
    return { uid: t.uid, username: t.username, level: lvlOf(t.xp), ch: t.ch || 0, matches: st.matches || 0, wins: st.wins || 0, badges: badges(t), relation: rel, status: fr ? status(t.uid) : 'hidden', country: 'IN' };
  }

  /* ---------- friends ---------- */
  function friendRequest(me, uid) {
    if (!okUid(uid)) throw new Err('Player Not Found', 404);
    if (uid === me.uid) throw new Err('You cannot add yourself');
    const t = target(me, uid);
    if (hasBlocked(me.uid, uid)) throw new Err('Unblock this player first');
    if (isFriend(me.uid, uid)) throw new Err('Already friends');
    if (S.freqs.some(r => r.from === me.uid && r.to === uid)) throw new Err('Request already sent');
    if (S.freqs.some(r => r.from === uid && r.to === me.uid)) return friendAccept(me, uid);   // both want it: accept
    if (priv(t).req === false) throw new Err('This player is not accepting friend requests');
    if ((S.friends[me.uid] || []).length >= MAXFRIENDS) throw new Err('Your friend list is full');
    if (S.freqs.filter(r => r.from === me.uid).length >= MAXREQ) throw new Err('Too many pending requests');
    S.freqs.push({ id: nid(), from: me.uid, to: uid, t: now() });
    notif(uid, 'friend_request', me.uid, me.username + ' sent you a friend request');
    sync([uid, me.uid], 'freq'); save(); return { ok: true, message: 'Friend request sent' };
  }
  function friendAccept(me, uid) {
    const i = S.freqs.findIndex(r => r.from === uid && r.to === me.uid); if (i < 0) throw new Err('Request not found', 404);
    const t = need(uid); S.freqs.splice(i, 1);
    if (!isFriend(me.uid, uid)) {
      if ((S.friends[me.uid] || []).length >= MAXFRIENDS || (S.friends[uid] || []).length >= MAXFRIENDS) throw new Err('A friend list is full');
      arr(S.friends, me.uid).push(uid); arr(S.friends, uid).push(me.uid);
    }
    notif(uid, 'friend_accept', me.uid, me.username + ' accepted your friend request');
    sync([uid, me.uid], 'friends'); save(); return { ok: true, message: 'You are now friends with ' + t.username };
  }
  function dropReq(from, to) { const n = S.freqs.length; S.freqs = S.freqs.filter(r => !(r.from === from && r.to === to)); return S.freqs.length !== n; }
  function friendReject(me, uid) { if (!dropReq(uid, me.uid)) throw new Err('Request not found', 404); sync([uid, me.uid], 'freq'); save(); return { ok: true }; }
  function friendCancel(me, uid) {
    if (!dropReq(me.uid, uid)) throw new Err('Request not found', 404);
    S.notifs[uid] = (S.notifs[uid] || []).filter(n => !(n.type === 'friend_request' && n.from === me.uid));
    sync([uid, me.uid], 'freq'); save(); return { ok: true };
  }
  function unfriend(a, b) { S.friends[a] = (S.friends[a] || []).filter(x => x !== b); S.friends[b] = (S.friends[b] || []).filter(x => x !== a); }
  function friendRemove(me, uid) {
    if (!isFriend(me.uid, uid)) throw new Err('Not in your friend list', 404);
    unfriend(me.uid, uid); sync([uid, me.uid], 'friends'); save(); return { ok: true };
  }
  function block(me, uid) {
    if (!okUid(uid) || !byUid(uid)) throw new Err('Player Not Found', 404);
    if (uid === me.uid) throw new Err('You cannot block yourself');
    const a = arr(S.blocks, me.uid); if (!a.includes(uid)) a.push(uid);
    unfriend(me.uid, uid); dropReq(me.uid, uid); dropReq(uid, me.uid);
    S.invites.forEach(i => { if (i.st === 'pending' && ((i.from === me.uid && i.to === uid) || (i.from === uid && i.to === me.uid))) i.st = 'cancelled'; });
    sync([uid, me.uid], 'block'); save(); return { ok: true };
  }
  function unblock(me, uid) { S.blocks[me.uid] = (S.blocks[me.uid] || []).filter(x => x !== uid); sync([me.uid], 'block'); save(); return { ok: true }; }
  function report(me, uid, reason, note) {
    if (!okUid(uid) || !byUid(uid)) throw new Err('Player Not Found', 404);
    if (uid === me.uid) throw new Err('You cannot report yourself');
    if (!REASONS.includes(reason)) throw new Err('Choose a valid reason');
    const hr = 3600000, t = now();
    if (S.reports.some(r => r.by === me.uid && r.target === uid && t - r.t < hr)) throw new Err('You already reported this player recently');
    if (S.reports.filter(r => r.by === me.uid && t - r.t < hr).length >= 5) throw new Err('Too many reports. Try again later.', 429);
    const key = me.uid < uid ? me.uid + ':' + uid : uid + ':' + me.uid;
    S.reports.push({ id: nid(), by: me.uid, target: uid, reason, note: String(note || '').slice(0, 200), t, chat: (S.dm[key] || []).slice(-8) });
    if (S.reports.length > 500) S.reports.splice(0, S.reports.length - 500);
    save(); return { ok: true, message: 'Report sent. Thank you.' };
  }

  /* ---------- teams ---------- */
  function resetReady(team) { team.ready = {}; team.q = null; }
  function makeTeamCode() {
    const chars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code='';
    do { code=''; for(let i=0;i<6;i++) code+=chars[crypto.randomInt(chars.length)]; }
    while(Object.values(S.teams).some(t=>t&&t.code===code));
    return code;
  }
  function teamView(team) {
    if (!team) return null;
    const left = team.q ? Math.max(0, team.q.exp - now()) : 0;
    return { id: team.id, code: team.code || '', leader: team.leader, mode: team.mode, open: !!team.open, max: MAXTEAM, queue: team.q && left > 0 ? { mode: team.q.mode, left } : null,
      members: team.members.map(id => { const m = byUid(id); return { uid: id, username: m ? m.username : '?', level: m ? lvlOf(m.xp) : 1, ch: m ? m.ch || 0 : 0, status: status(id), ready: id === team.leader || !!team.ready[id], leader: id === team.leader }; }),
      chat: (teamChat.get(team.id) || []).slice(-30) };
  }
  function createTeam(me) {
    if (teamOf(me.uid)) throw new Err('You are already in a team');
    const team = { id: nid(), code: makeTeamCode(), leader: me.uid, members: [me.uid], mode: 'br', open: false, ready: {}, q: null, t: now() };
    S.teams[team.id] = team; S.tmap[me.uid] = team.id; sync([me.uid], 'team'); save(); return team;
  }
  const ensureTeam = me => teamOf(me.uid) || createTeam(me);
  function addMember(team, uid) {
    team.members.push(uid); S.tmap[uid] = team.id; resetReady(team);
    const names = team.members.map(id => byUid(id)).filter(Boolean);
    recent(team.members); teamSay(team, 'System', names.find(x => x.uid === uid).username + ' joined the team');
    sync(team.members, 'team'); save();
  }
  function recent(uids) {
    for (const a of uids) for (const b of uids) if (a !== b) {
      const l = arr(S.recent, a).filter(x => x.uid !== b); l.unshift({ uid: b, t: now() }); if (l.length > 20) l.length = 20; S.recent[a] = l;
    }
  }
  function removeMember(team, uid, why) {
    team.members = team.members.filter(x => x !== uid); delete S.tmap[uid]; resetReady(team);
    const u = byUid(uid);
    if (!team.members.length) { delete S.teams[team.id]; teamChat.delete(team.id); }
    else { if (team.leader === uid) team.leader = team.members[0]; teamSay(team, 'System', (u ? u.username : 'A player') + ' ' + why); }
    sync(team.members.concat(uid), 'team'); save();
  }
  function teamSay(team, name, txt) {
    const a = teamChat.get(team.id) || []; const m = { f: name === 'System' ? '' : name, n: name, txt, t: now() }; a.push(m); if (a.length > 40) a.shift(); teamChat.set(team.id, a);
    for (const id of team.members) push(id, { t: 'chat', scope: 'team', msg: m });
  }
  const myTeam = me => { const t = teamOf(me.uid); if (!t) throw new Err('You are not in a team'); return t; };
  const leaderOf = me => { const t = myTeam(me); if (t.leader !== me.uid) throw new Err('Only the team leader can do this', 403); return t; };
  function leave(me) { const t = myTeam(me); removeMember(t, me.uid, 'left the team'); return { ok: true }; }
  function kick(me, uid) {
    const t = leaderOf(me); if (uid === me.uid) throw new Err('Use Leave Team instead');
    if (!t.members.includes(uid)) throw new Err('That player is not in your team', 404);
    removeMember(t, uid, 'was removed from the team'); notif(uid, 'team', me.uid, 'You were removed from the team'); return { ok: true };
  }
  function promote(me, uid) {
    const t = leaderOf(me); if (uid === me.uid || !t.members.includes(uid)) throw new Err('Pick another team member');
    t.leader = uid; resetReady(t); teamSay(t, 'System', byUid(uid).username + ' is now the team leader'); sync(t.members, 'team'); save(); return { ok: true };
  }
  function setMode(me, mode) {
    const t = leaderOf(me); if (mode !== 'br' && mode !== 'cs') throw new Err('Invalid mode');
    if (queued(t)) throw new Err('Matchmaking is running. Cancel it first.');
    if (t.mode === mode) return { ok: true };            // pressing START on the same mode must not wipe everybody's Ready
    t.mode = mode; resetReady(t); sync(t.members, 'team'); save(); return { ok: true };
  }
  function setReady(me, ready) {
    const t = myTeam(me); if (queued(t)) throw new Err('Matchmaking is running');
    if (t.leader === me.uid) return { ok: true };
    if (ready) t.ready[me.uid] = true; else delete t.ready[me.uid];
    sync(t.members, 'team'); save(); return { ok: true };
  }
  function setOpen(me, open) { const t = leaderOf(me); t.open = !!open; sync(t.members, 'team'); save(); return { ok: true }; }
  const queued = t => !!(t.q && t.q.exp > now());
  function start(me) {
    const t = leaderOf(me); if (queued(t)) throw new Err('Matchmaking already running');
    for (const id of t.members) {
      if (status(id) === 'offline') throw new Err((byUid(id).username) + ' is offline');
      if (status(id) === 'inmatch') throw new Err((byUid(id).username) + ' is in a match');
      if (id !== t.leader && !t.ready[id]) throw new Err(byUid(id).username + ' is not ready');
    }
    t.q = { mode: t.mode, exp: now() + MM_TTL }; recent(t.members);
    for (const id of t.members) push(id, { t: 'mm_start', mode: t.mode, team: t.id });
    teamSay(t, 'System', 'Matchmaking started: ' + (t.mode === 'br' ? 'Battle Royale' : 'Clash Squad'));
    sync(t.members, 'team'); save(); return { ok: true };
  }
  function cancelQueue(me) { const t = leaderOf(me); resetReady(t); sync(t.members, 'team'); save(); return { ok: true }; }
  function joinByCode(me, rawCode) {
    const code=String(rawCode||'').trim().toUpperCase().replace(/[^A-Z0-9]/g,'');
    if(!/^[A-Z0-9]{6}$/.test(code)) throw new Err('Enter a valid 6-character team code');
    const team=Object.values(S.teams).find(t=>t&&t.code===code);
    if(!team) throw new Err('Team code not found');
    if(team.members.includes(me.uid)) return {ok:true};
    if(team.members.length>=MAXTEAM) throw new Err('That team is full');
    if(queued(team)) throw new Err('That team is already matchmaking');
    leaveSoloTeam(me);addMember(team,me.uid);
    return {ok:true,message:'Joined squad successfully'};
  }
  function joinFriend(me, uid) {
    if (!isFriend(me.uid, uid)) throw new Err('You can only join a friend');
    const ft = teamOf(uid); if (!ft) throw new Err('Your friend is not in a team');
    if (!ft.open) throw new Err('Your friend does not allow joining. Ask for an invitation.');
    if (ft.members.length >= MAXTEAM) throw new Err('That team is full');
    if (queued(ft)) throw new Err('That team is in matchmaking');
    leaveSoloTeam(me); addMember(ft, me.uid); return { ok: true };
  }
  function leaveSoloTeam(me) {
    const mine = teamOf(me.uid);
    if (!mine) return; if (mine.members.length > 1) throw new Err('Leave your current team first');
    removeMember(mine, me.uid, 'left');
  }
  /* used by the match server: is this player in a team that started matchmaking for this mode? */
  function squadFor(uid, mode) { const t = teamOf(uid); return t && queued(t) && t.q.mode === mode ? { id: t.id, size: t.members.length, members: t.members.slice() } : null; }

  /* ---------- invitations ---------- */
  function sendInvite(me, uid) {
    if (!okUid(uid)) throw new Err('Player Not Found', 404);
    if (uid === me.uid) throw new Err('You cannot invite yourself');
    const t = target(me, uid);
    if (!isFriend(me.uid, uid)) throw new Err('You can only invite friends');
    if (status(uid) === 'offline') throw new Err(t.username + ' is offline');
    if (limit(invRate, me.uid, 10, 60000)) throw new Err('Too many invitations. Slow down.', 429);
    const team = ensureTeam(me);
    if (team.members.includes(uid)) throw new Err('Already in your team');
    if (team.members.length >= MAXTEAM) throw new Err('Your team is full');
    if (queued(team)) throw new Err('Matchmaking is running');
    const tt = teamOf(uid); if (tt && tt.members.length > 1) throw new Err(t.username + ' is already in a team');
    const n = now();
    if (S.invites.some(i => i.from === me.uid && i.to === uid && i.st === 'pending' && i.exp > n)) throw new Err('Invitation already sent');
    if (S.invites.some(i => i.from === me.uid && i.to === uid && n - i.t < INV_GAP)) throw new Err('Wait a few seconds before inviting again');
    const inv = { id: nid(), from: me.uid, to: uid, team: team.id, mode: team.mode, t: n, exp: n + INV_TTL, st: 'pending' };
    S.invites.push(inv); if (S.invites.length > 300) S.invites.splice(0, S.invites.length - 300);
    notif(uid, 'invite', me.uid, me.username + ' invited you to a ' + (inv.mode === 'br' ? 'Battle Royale' : 'Clash Squad') + ' squad');
    push(uid, { t: 'invite', invite: inviteView(inv) }); sync([uid, me.uid], 'invite'); save(); return { ok: true, message: 'Invitation sent to ' + t.username };
  }
  function inviteView(i) { const f = byUid(i.from); return { id: i.id, from: f ? brief(f) : { uid: i.from, username: '?' }, mode: i.mode, left: Math.max(0, i.exp - now()) }; }
  function acceptInvite(me, id) {
    const inv = S.invites.find(i => i.id === id && i.to === me.uid); if (!inv) throw new Err('Invitation not found', 404);
    if (inv.st !== 'pending' || inv.exp <= now()) { if (inv.st === 'pending') inv.st = 'expired'; throw new Err('This invitation has expired'); }
    const team = S.teams[inv.team];
    if (!team) { inv.st = 'expired'; throw new Err('That team no longer exists'); }
    if (blockedEither(me.uid, inv.from)) { inv.st = 'cancelled'; throw new Err('Invitation is not available'); }
    if (team.members.length >= MAXTEAM) throw new Err('That team is full');
    if (queued(team)) throw new Err('That team is in matchmaking');
    if (!team.members.includes(me.uid)) { leaveSoloTeam(me); addMember(team, me.uid); }
    inv.st = 'accepted'; notif(inv.from, 'invite_accepted', me.uid, me.username + ' joined your team'); sync([inv.from, me.uid], 'invite'); save(); return { ok: true };
  }
  function declineInvite(me, id) {
    const inv = S.invites.find(i => i.id === id && i.to === me.uid && i.st === 'pending'); if (!inv) throw new Err('Invitation not found', 404);
    inv.st = 'declined'; sync([inv.from, me.uid], 'invite'); save(); return { ok: true };
  }
  function tick() {   // expire invitations and old queues
    const n = now(); let ch = false;
    for (const i of S.invites) if (i.st === 'pending' && i.exp <= n) { i.st = 'expired'; ch = true; sync([i.to, i.from], 'invite'); }
    S.invites = S.invites.filter(i => n - i.t < 600000);
    for (const t of Object.values(S.teams)) if (t.q && t.q.exp <= n) { resetReady(t); ch = true; sync(t.members, 'team'); }
    S.freqs = S.freqs.filter(r => n - r.t < 30 * 86400000);
    if (ch) save();
  }
  setInterval(tick, 5000).unref();

  /* ---------- chat ---------- */
  function clean(me, raw) {
    if (typeof raw !== 'string') throw new Err('Message is empty');
    let s = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) throw new Err('Message is empty'); if (s.length > 200) throw new Err('Message is too long (max 200)');
    const mu = muted.get(me.uid); if (mu && mu > now()) throw new Err('You are muted for ' + Math.ceil((mu - now()) / 1000) + ' seconds', 429);
    if (limit(chatRate, me.uid, 6, 10000)) throw new Err('You are sending messages too fast', 429);
    if (lastMsg.get(me.uid) && lastMsg.get(me.uid).s === s && now() - lastMsg.get(me.uid).t < 10000) throw new Err('Do not repeat the same message');
    lastMsg.set(me.uid, { s, t: now() });
    s = s.replace(/(https?:\/\/|www\.)\S+/gi, '[link removed]');
    const n = norm(s); let hit = false; const ch = s.split('');
    n.replace(BAD_RE, (m, a, b, off) => { hit = true; for (let i = 0; i < m.length; i++) ch[off + i] = '*'; return m; });
    if (hit) { s = ch.join(''); if (limit(viol, me.uid, 2, 300000)) { muted.set(me.uid, now() + 300000); } }
    return s;
  }
  function dmKey(a, b) { return a < b ? a + ':' + b : b + ':' + a; }
  function chatFriend(me, uid, raw) {
    if (!okUid(uid)) throw new Err('Player Not Found', 404);
    const t = target(me, uid);
    if (!isFriend(me.uid, uid)) throw new Err('You can only chat with friends');
    if (hasBlocked(me.uid, uid)) throw new Err('Unblock this player first');
    if (priv(t).dm === 'nobody') throw new Err('This player has turned off private messages');
    const txt = clean(me, raw), k = dmKey(me.uid, uid), a = arr(S.dm, k), m = { f: me.uid, n: me.username, txt, t: now() };
    a.push(m); if (a.length > 40) a.shift(); save();
    push(uid, { t: 'chat', scope: 'friend', with: me.uid, msg: m }); push(me.uid, { t: 'chat', scope: 'friend', with: uid, msg: m, mine: true });
    return { ok: true, msg: m };
  }
  function chatTeamSend(me, raw) { const t = myTeam(me), txt = clean(me, raw); teamSay(t, me.username, txt); return { ok: true }; }
  function history(me, q) {
    if (q.get('team')) { const t = myTeam(me); return { messages: (teamChat.get(t.id) || []).slice(-30) }; }
    const uid = q.get('with'); if (!okUid(uid) || !isFriend(me.uid, uid)) throw new Err('Player Not Found', 404);
    return { messages: (S.dm[dmKey(me.uid, uid)] || []).slice(-30) };
  }

  /* ---------- state ---------- */
  function state(me) {
    const u = me.uid, rich = id => { const p = byUid(id); return p ? brief(p) : null; };
    const friends = (S.friends[u] || []).map(id => { const p = byUid(id); if (!p) return null; const ft = teamOf(id);
      return Object.assign(brief(p), { status: status(id), joinable: !!(ft && ft.open && ft.members.length < MAXTEAM && !queued(ft) && !ft.members.includes(u)), inTeam: !!ft }); }).filter(Boolean);
    const ord = { online: 0, inmatch: 1, offline: 2 };
    friends.sort((a, b) => ord[a.status] - ord[b.status] || a.username.localeCompare(b.username));   // online friends first
    const n = now();
    return { me: fullProfile(byUid(u)), friends,
      incoming: S.freqs.filter(r => r.to === u).map(r => Object.assign(rich(r.from) || {}, { t: r.t })).filter(x => x.uid),
      outgoing: S.freqs.filter(r => r.from === u).map(r => Object.assign(rich(r.to) || {}, { t: r.t })).filter(x => x.uid),
      blocked: (S.blocks[u] || []).map(rich).filter(Boolean),
      recent: (S.recent[u] || []).map(r => { const b = rich(r.uid); return b && !blockedEither(u, r.uid) ? Object.assign(b, { t: r.t, relation: relation(byUid(u), r.uid) }) : null; }).filter(Boolean),
      team: teamView(teamOf(u)),
      invites: S.invites.filter(i => i.to === u && i.st === 'pending' && i.exp > n).map(inviteView),
      notifs: (S.notifs[u] || []).slice(0, 30), unread: (S.notifs[u] || []).filter(x => !x.read).length };
  }

  /* ---------- sockets (presence + realtime pushes) ---------- */
  function relatedTo(uid) { const t = teamOf(uid); return (S.friends[uid] || []).concat(t ? t.members : []).concat(uid); }
  function onOpen(c) { const u = c.u.uid; if (!conns.has(u)) conns.set(u, new Set()); conns.get(u).add(c); c.send({ t: 'hello' }); sync(relatedTo(u), 'presence'); }
  function onClose(c) { const u = c.u.uid, s = conns.get(u); if (!s) return; s.delete(c); if (!s.size) { conns.delete(u); sync(relatedTo(u), 'presence'); } }
  function onMsg(c, m) { if (m && m.t === 'ping') c.send({ t: 'pong' }); }
  const presence = uid => sync(relatedTo(uid), 'presence');

  /* ---------- HTTP routes ---------- */
  function handle(req, res, p, body, u, J, E) {
    const route = p.replace(/^\/api\//, ''), q = new URL(req.url, 'http://x').searchParams, post = req.method === 'POST';
    const mine = /^(social|player|search|profile\/me|chat|friend|block|unblock|report|team|invite|notifs|privacy)(\/|$)/.test(route);
    if (!mine) return false;
    try {
      if (post ? limit(rate, u.uid, WLIM, 10000) : limit(rateR, u.uid, 150, 10000)) return E(429, 'Too many actions. Slow down.'), true;
      const uid = String(body.uid || ''), id = +body.id || 0;
      if (route === 'social/state') return J(200, state(u)), true;
      if (route === 'profile/me') return J(200, { profile: fullProfile(u) }), true;
      if (route.startsWith('player/')) { const x = target(u, route.slice(7)); return J(200, { player: publicProfile(u, x) }), true; }
      if (route === 'search') {
        const s = String(q.get('q') || '').trim().slice(0, 16); if (s.length < 3) throw new Err('Type at least 3 characters');
        let list = okUid(s) ? [byUid(s)] : users().filter(x => x.username.toLowerCase().startsWith(s.toLowerCase())).slice(0, 8);
        list = list.filter(x => x && x.uid !== u.uid && !hasBlocked(x.uid, u.uid));
        return J(200, { results: list.map(x => publicProfile(u, x)) }), true;
      }
      if (route === 'chat' && req.method === 'GET') return J(200, history(u, q)), true;
      if (route === 'privacy' && req.method === 'PUT') {
        u.priv = { dm: body.dm === 'nobody' ? 'nobody' : 'friends', req: body.req !== false }; save(); return J(200, { privacy: priv(u) }), true;
      }
      if (!post) return E(405, 'Use POST'), true;
      const R = {
        'friend/request': () => friendRequest(u, uid), 'friend/accept': () => friendAccept(u, uid), 'friend/reject': () => friendReject(u, uid),
        'friend/cancel': () => friendCancel(u, uid), 'friend/remove': () => friendRemove(u, uid),
        'block': () => block(u, uid), 'unblock': () => unblock(u, uid), 'report': () => report(u, uid, body.reason, body.note),
        'team/create': () => { createTeam(u); return { ok: true }; }, 'team/leave': () => leave(u), 'team/kick': () => kick(u, uid), 'team/promote': () => promote(u, uid),
        'team/mode': () => setMode(u, body.mode), 'team/ready': () => setReady(u, !!body.ready), 'team/open': () => setOpen(u, !!body.open),
        'team/start': () => start(u), 'team/cancel': () => cancelQueue(u), 'team/join': () => joinFriend(u, uid), 'team/join-code': () => joinByCode(u, body.code),
        'invite/send': () => sendInvite(u, uid), 'invite/accept': () => acceptInvite(u, id), 'invite/decline': () => declineInvite(u, id),
        'chat': () => body.team ? chatTeamSend(u, body.text) : chatFriend(u, uid, body.text),
        'notifs/read': () => { (S.notifs[u.uid] || []).forEach(n => { n.read = true; }); save(); return { ok: true }; },
        'notifs/clear': () => { S.notifs[u.uid] = []; save(); return { ok: true }; } };
      if (!R[route]) return E(404, 'Not found'), true;
      return J(200, R[route]()), true;
    } catch (e) { if (e instanceof Err) return E(e.status, e.message), true; throw e; }
  }
  function admin(req, J, E) {
    const k = process.env.ADMIN_KEY || '', h = String(req.headers['x-admin-key'] || '');
    if (!k || k.length < 12 || h.length !== k.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(k))) return E(404, 'Not found');
    return J(200, { reports: S.reports.slice(-100).reverse().map(r => Object.assign({}, r, { byName: (byUid(r.by) || {}).username, targetName: (byUid(r.target) || {}).username })) });
  }
  /* join-time helpers for the match server */
  return { handle, admin, onOpen, onClose, onMsg, presence, squadFor, recent, status, isFriend, UID_RE, lvlOf };
};
