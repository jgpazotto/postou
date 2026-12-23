// =====================================================================
// POSTOU · Robô de publicação automática (Instagram + Facebook)
// Roda no GitHub Actions a cada 15 minutos (ver .github/workflows/publicar.yml)
// Segredos necessários no GitHub (Settings → Secrets → Actions):
//   SUPABASE_URL          ex.: https://qzdursjwvlzwahemrkmv.supabase.co
//   SUPABASE_SERVICE_KEY  chave "secret"/service_role do Supabase
//   META_APP_ID           1741842040494859
//   META_APP_SECRET       "Chave secreta do app" (Meta for Developers → Configurações → Básico)
// =====================================================================

const GRAPH = 'https://graph.facebook.com/' + (process.env.META_GRAPH_VERSION || 'v23.0');
const GRAPH_IG = 'https://graph.instagram.com/' + (process.env.META_GRAPH_VERSION || 'v23.0');
const REDIRECT_IG = 'https://postou.app.br/';
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const APP_ID = process.env.META_APP_ID || '';
const APP_SECRET = process.env.META_APP_SECRET || '';
const IG_APP_ID = process.env.IG_APP_ID || '1039348538855189';
const IG_APP_SECRET = process.env.IG_APP_SECRET || '';  // "Chave secreta do app do Instagram" (Meta → Instagram → Login da empresa)
const JANELA_HORAS = 12;           // publica posts cujo horário passou há no máximo 12h (o GitHub às vezes atrasa o agendamento)
const FUSO_PADRAO = 'America/Sao_Paulo';
const REDES_AUTO = ['instagram', 'facebook', 'threads', 'youtube', 'tiktok'];
// 🎵 TikTok (app "Postou" da JG Pazotto LLC no developers.tiktok.com — modo Sandbox por enquanto)
const TT_KEY = (process.env.TIKTOK_CLIENT_KEY || '').trim();   // trim: colar no GitHub às vezes leva espaço/enter junto
const TT_SECRET = (process.env.TIKTOK_CLIENT_SECRET || '').trim();
// ▶️ YouTube (Google Cloud projeto "postou-robo", conta jgpazotto@gmail.com)
const YT_CLIENT_ID = process.env.YT_CLIENT_ID || '99506954223-d7ucttpdj5n86bk2d6jlifi7vj79g7d8.apps.googleusercontent.com';
const YT_CLIENT_SECRET = process.env.YT_CLIENT_SECRET || '';
// 🧵 Threads (caso de uso "Acessar a API do Threads" no app Postou)
const GRAPH_TH = 'https://graph.threads.net/v1.0';
const TH_APP_ID = process.env.THREADS_APP_ID || '2093294924680102';
const TH_APP_SECRET = process.env.THREADS_APP_SECRET || '';
const SECO = process.argv.includes('--seco'); // modo teste: não publica nada, só mostra

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- Supabase
function sbHeaders(extra = {}) {
  const h = { apikey: SB_KEY, 'Content-Type': 'application/json', ...extra };
  if (SB_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SB_KEY; // chave antiga (JWT)
  return h;
}
async function sb(path, opts = {}) {
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...opts, headers: sbHeaders(opts.headers) });
  const txt = await r.text();
  let body = null; try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
  return { ok: r.ok, status: r.status, body };
}

// ---------------------------------------------------------------- Graph API
async function graph(method, path, params = {}) {
  const url = new URL(path.startsWith('http') ? path : GRAPH + path);
  let init = { method };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  } else {
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    init.body = new URLSearchParams(params).toString();
  }
  const r = await fetch(url, init);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = new Error((j.error && j.error.message) || ('HTTP ' + r.status));
    e.meta = j.error; throw e;
  }
  return j;
}

// ---------------------------------------------------------------- Horário
// Converte "2026-10-22" + "19:00" no fuso do usuário para um Date (UTC)
function horarioDoPost(data, hora, fuso) {
  if (!data) return null;
  const [Y, M, D] = data.split('-').map(Number);
  const [h, m] = (hora || '09:00').split(':').map(Number);
  const palpite = Date.UTC(Y, M - 1, D, h, m);
  // descobre o deslocamento do fuso naquele instante
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: fuso, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const partes = Object.fromEntries(fmt.formatToParts(new Date(palpite)).map(p => [p.type, p.value]));
  const comoLocal = Date.UTC(+partes.year, +partes.month - 1, +partes.day, +partes.hour, +partes.minute);
  return new Date(palpite - (comoLocal - palpite));
}

// ---------------------------------------------------------------- Tokens
async function renovarConexoes() {
  const r = await sb('conexoes_meta?select=*');
  if (!r.ok) { log('⚠️ não consegui ler conexoes_meta', r.status, r.body); return new Map(); }
  const mapa = new Map();
  for (const c of r.body || []) {
    try {
      const expirando = c.expira_em && (new Date(c.expira_em) - Date.now()) < 7 * 864e5;
      if (c.user_token && (!c.token_longo || expirando)) {
        const t = await graph('GET', '/oauth/access_token', {
          grant_type: 'fb_exchange_token', client_id: APP_ID, client_secret: APP_SECRET,
          fb_exchange_token: c.user_token });
        const contas = await graph('GET', '/me/accounts', { access_token: t.access_token, limit: '100',
          fields: 'id,name,access_token,instagram_business_account{id,username}' });
        const paginas = (contas.data || []).map(p => ({ id: p.id, name: p.name, token: p.access_token,
          ig_id: p.instagram_business_account && p.instagram_business_account.id,
          ig_user: p.instagram_business_account && p.instagram_business_account.username }));
        const expira = t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null;
        const upd = { user_token: t.access_token, token_longo: true, expira_em: expira, paginas, erro: null, atualizado: new Date().toISOString() };
        if (!SECO) await sb('conexoes_meta?user_id=eq.' + c.user_id, { method: 'PATCH', body: JSON.stringify(upd) });
        Object.assign(c, upd);
        log('🔑 conexão renovada', c.user_id, paginas.map(p => p.name + (p.ig_user ? ' / @' + p.ig_user : '')).join(', '));
      }
    } catch (e) {
      log('⚠️ erro renovando conexão', c.user_id, e.message);
      if (!SECO) await sb('conexoes_meta?user_id=eq.' + c.user_id, { method: 'PATCH',
        body: JSON.stringify({ erro: 'Reconecte o Facebook no Postou: ' + e.message, atualizado: new Date().toISOString() }) }).catch(() => {});
    }
    mapa.set(c.user_id, c);
  }
  return mapa;
}

// ---------------------------------------------------------------- 📸 Login do Instagram (sem Página)
async function descobrirContasIG(token) {
  const contas = [];
  // 1) token do Instagram (graph.instagram.com)
  try {
    const me = await graph('GET', GRAPH_IG + '/me', { fields: 'user_id,username', access_token: token });
    if (me.user_id || me.id) contas.push({ ig_id: String(me.user_id || me.id), username: me.username || null, api: 'ig' });
  } catch (e) { log('   (graph.instagram.com/me não aceitou:', e.message + ')'); }
  if (contas.length) return contas;
  // 2) token do Facebook para Empresas: as contas liberadas aparecem no debug_token
  const dbg = await graph('GET', '/debug_token', { input_token: token, access_token: APP_ID + '|' + APP_SECRET });
  const ids = new Set();
  for (const g of (dbg.data && dbg.data.granular_scopes) || [])
    if (/instagram/.test(g.scope)) (g.target_ids || []).forEach(id => ids.add(String(id)));
  for (const id of ids) {
    try {
      const j = await graph('GET', '/' + id, { fields: 'id,username', access_token: token });
      if (j.username) contas.push({ ig_id: id, username: j.username, api: 'fb' });
    } catch (e) { log('   conta', id, 'não abriu:', e.message); }
  }
  // 3) último recurso: Instagram ligado a páginas
  if (!contas.length) {
    try {
      const pg = await graph('GET', '/me/accounts', { access_token: token, fields: 'instagram_business_account{id,username}', limit: '100' });
      for (const p of pg.data || []) if (p.instagram_business_account)
        contas.push({ ig_id: p.instagram_business_account.id, username: p.instagram_business_account.username, api: 'fb' });
    } catch (e) {}
  }
  if (!contas.length) throw new Error('Não encontrei nenhuma conta do Instagram liberada nesse login. Conecte de novo e marque a conta.');
  return contas;
}
async function conexoesInstagram() {
  const r = await sb('conexoes_ig?select=*');
  if (!r.ok) { log('⚠️ não consegui ler conexoes_ig', r.status, r.body); return new Map(); }
  const agora = new Date().toISOString();
  for (const c of r.body || []) {
    if (!c.code || SECO) continue;
    if (String(c.code).startsWith('th:')) { await trocarCodigoThreads(c); continue; }
    if (String(c.code).startsWith('tt:')) { if (TT_SECRET) await trocarCodigoTikTok(c); else log('⏸ TikTok esperando os segredos TIKTOK_CLIENT_KEY/SECRET'); continue; }
    if (String(c.code).startsWith('yt:')) { if (YT_CLIENT_SECRET) await trocarCodigoYouTube(c); else log('⏸ YouTube esperando o segredo YT_CLIENT_SECRET'); continue; }
    try {
      log('📸 trocando o código do Instagram de', c.user_id);
      let t;
      if (IG_APP_SECRET) {
        // Login do Instagram (instagram.com/oauth/authorize): troca no api.instagram.com e pega a chave de 60 dias
        const curto = await graph('POST', 'https://api.instagram.com/oauth/access_token', { client_id: IG_APP_ID, client_secret: IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: REDIRECT_IG, code: c.code });
        t = await graph('GET', GRAPH_IG.replace(/\/v[\d.]+$/, '') + '/access_token', { grant_type: 'ig_exchange_token', client_secret: IG_APP_SECRET, access_token: curto.access_token });
      } else {
        t = await graph('GET', '/oauth/access_token', { client_id: APP_ID, client_secret: APP_SECRET, redirect_uri: REDIRECT_IG, code: c.code });
      }
      const contas = await descobrirContasIG(t.access_token);
      const expira = t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null;
      for (const [i, a] of contas.entries()) {
        // tira conexão antiga da mesma conta
        await sb(`conexoes_ig?user_id=eq.${c.user_id}&ig_id=eq.${a.ig_id}&id=neq.${c.id}`, { method: 'DELETE' });
        const linha = { token: t.access_token, ig_id: a.ig_id, username: a.username, api: a.api, expira_em: expira, code: null, erro: null, atualizado: agora };
        if (i === 0) { await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify(linha) }); Object.assign(c, linha); }
        else { await sb('conexoes_ig', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ ...linha, user_id: c.user_id }) }); r.body.push({ ...linha, user_id: c.user_id }); }
        log('   ✅ ligado @' + a.username + ' (' + a.api + ')');
      }
    } catch (e) {
      log('   ❌', e.message);
      await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ code: null, erro: 'Conecte de novo: ' + e.message, atualizado: agora }) });
      c.code = null; c.erro = e.message;
    }
  }
  const mapa = new Map();
  for (const c of r.body || []) {
    if (!c.token || !c.ig_id) continue;
    // 🧵 Threads: o site só enxerga ig_id, então o id do Threads fica como "th:..."
    if (c.api === 'threads' && !String(c.ig_id).startsWith('th:') && !SECO) {
      c.ig_id = 'th:' + c.ig_id;
      await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ ig_id: c.ig_id }) });
    }
    // token do Instagram dura 60 dias: renova quando faltar menos de 10
    if (!SECO && c.api === 'threads' && c.expira_em && (new Date(c.expira_em) - Date.now()) < 10 * 864e5) {
      try {
        const t = await graph('GET', 'https://graph.threads.net/refresh_access_token', { grant_type: 'th_refresh_token', access_token: c.token });
        c.token = t.access_token;
        await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ token: t.access_token, expira_em: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null, atualizado: agora }) });
        log('🔑 Threads renovado @' + c.username);
      } catch (e) { log('⚠️ não renovei Threads @' + c.username, e.message); }
    }
    if (!SECO && c.api === 'ig' && c.expira_em && (new Date(c.expira_em) - Date.now()) < 10 * 864e5) {
      try {
        const t = await graph('GET', GRAPH_IG.replace(/\/v[\d.]+$/, '') + '/refresh_access_token', { grant_type: 'ig_refresh_token', access_token: c.token });
        c.token = t.access_token;
        const upd = { token: t.access_token, expira_em: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null, atualizado: agora };
        await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify(upd) });
        log('🔑 Instagram renovado @' + c.username);
      } catch (e) { log('⚠️ não renovei @' + c.username, e.message); }
    }
    if (!mapa.has(c.user_id)) mapa.set(c.user_id, []);
    mapa.get(c.user_id).push(c);
  }
  return mapa;
}

// ---------------------------------------------------------------- 🎵 TikTok
// Login Kit (user.info.basic) + Content Posting API (video.upload): o vídeo vai pra CAIXA do TikTok da pessoa
// como rascunho; ela abre o app e toca em publicar. A chave de longo prazo (refresh, 1 ano) fica em conexoes_ig.token.
async function ttToken(params) {
  const r = await fetch('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ client_key: TT_KEY, client_secret: TT_SECRET, ...params }).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error || !j.access_token) throw new Error('TikTok: ' + (j.error_description || j.error || ('HTTP ' + r.status)));
  return j;
}
async function trocarCodigoTikTok(c) {
  const agora = new Date().toISOString();
  try {
    if (!TT_KEY || !TT_SECRET) throw new Error('faltam os segredos TIKTOK_CLIENT_KEY e TIKTOK_CLIENT_SECRET no GitHub');
    log('🎵 trocando o código do TikTok de', c.user_id, '· chave do app:', TT_KEY.slice(0, 5) + '… (' + TT_KEY.length + ' letras)');
    const t = await ttToken({ code: String(c.code).slice(3), grant_type: 'authorization_code', redirect_uri: REDIRECT_IG });
    let nome = '';
    try {
      const u = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', { headers: { Authorization: 'Bearer ' + t.access_token } });
      const uj = await u.json(); nome = (uj.data && uj.data.user && uj.data.user.display_name) || '';
    } catch {}
    await sb(`conexoes_ig?user_id=eq.${c.user_id}&ig_id=eq.tt:${t.open_id}&id=neq.${c.id}`, { method: 'DELETE' });
    const linha = { token: t.refresh_token, ig_id: 'tt:' + t.open_id, username: nome || 'TikTok', api: 'tiktok',
      expira_em: new Date(Date.now() + (t.refresh_expires_in || 31536000) * 1000).toISOString(), code: null, erro: null, atualizado: agora };
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify(linha) });
    Object.assign(c, linha);
    log('   ✅ TikTok ligado: ' + linha.username);
  } catch (e) {
    log('   ❌ TikTok', e.message);
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ code: null, api: 'tiktok', erro: 'Conecte o TikTok de novo: ' + e.message, atualizado: agora }) });
    c.code = null; c.erro = e.message; c.api = 'tiktok';
  }
}
async function publicarTikTok(p, conta) {
  if (!TT_KEY || !TT_SECRET) throw new Error('faltam os segredos do TikTok no GitHub');
  const video = midiasDoPost(p).find(m => m.tipo === 'video' || /\.(mp4|mov)(\?|$)/i.test(m.url));
  if (!video) throw new Error('TikTok só recebe vídeo por aqui — esse post não tem vídeo');
  const t = await ttToken({ grant_type: 'refresh_token', refresh_token: conta.token });
  if (t.refresh_token && t.refresh_token !== conta.token) { // o TikTok pode trocar a chave longa: guarda a nova
    await sb('conexoes_ig?id=eq.' + conta.id, { method: 'PATCH', body: JSON.stringify({ token: t.refresh_token, atualizado: new Date().toISOString() }) });
    conta.token = t.refresh_token;
  }
  const v = await fetch(video.url); if (!v.ok) throw new Error('não consegui baixar o vídeo (' + v.status + ')');
  const bytes = Buffer.from(await v.arrayBuffer()), tam = bytes.length;
  // pedaços: até 64 MB vai inteiro; acima, pedaços de 10 MB (o último leva o resto)
  const PED = tam <= 64 * 1048576 ? tam : 10 * 1048576, total = tam <= 64 * 1048576 ? 1 : Math.floor(tam / PED);
  const ini = await fetch('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', { method: 'POST',
    headers: { Authorization: 'Bearer ' + t.access_token, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ source_info: { source: 'FILE_UPLOAD', video_size: tam, chunk_size: PED, total_chunk_count: total } }) });
  const ij = await ini.json().catch(() => ({}));
  const err = ij.error && ij.error.code && ij.error.code !== 'ok' ? ij.error : null;
  if (!ini.ok || err || !ij.data || !ij.data.upload_url) throw new Error('TikTok: ' + ((err && (err.message || err.code)) || ('HTTP ' + ini.status)));
  for (let i = 0; i < total; i++) {
    const a = i * PED, b = i === total - 1 ? tam : a + PED;
    const up = await fetch(ij.data.upload_url, { method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(b - a), 'Content-Range': `bytes ${a}-${b - 1}/${tam}` }, body: bytes.subarray(a, b) });
    if (!up.ok) throw new Error('TikTok recusou o envio do vídeo (parte ' + (i + 1) + ', HTTP ' + up.status + ')');
  }
  return { id: ij.data.publish_id, aviso: 'chegou na caixa do TikTok — abra o app e toque em publicar' };
}

// ---------------------------------------------------------------- ▶️ YouTube
async function googleToken(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: YT_CLIENT_ID, client_secret: YT_CLIENT_SECRET, ...params }).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error('Google: ' + (j.error_description || j.error || ('HTTP ' + r.status)));
  return j;
}
async function trocarCodigoYouTube(c) {
  const agora = new Date().toISOString();
  try {
    if (!YT_CLIENT_SECRET) throw new Error('falta o segredo YT_CLIENT_SECRET no GitHub');
    log('▶️ trocando o código do YouTube de', c.user_id);
    const t = await googleToken({ grant_type: 'authorization_code', redirect_uri: REDIRECT_IG, code: String(c.code).slice(3) });
    if (!t.refresh_token) throw new Error('o Google não mandou a chave de longo prazo — conecte de novo');
    const r = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: 'Bearer ' + t.access_token } });
    const j = await r.json().catch(() => ({}));
    if (j.error) throw new Error('YouTube: ' + (j.error.message || j.error.status || 'erro'));
    const ch = (j.items || [])[0];
    if (!ch) throw new Error('essa conta Google não tem canal no YouTube (ou escolha a conta do canal)');
    await sb(`conexoes_ig?user_id=eq.${c.user_id}&ig_id=eq.yt:${ch.id}&id=neq.${c.id}`, { method: 'DELETE' });
    const linha = { token: t.refresh_token, ig_id: 'yt:' + ch.id, username: (ch.snippet && ch.snippet.title) || ch.id, api: 'youtube', expira_em: null, code: null, erro: null, atualizado: agora };
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify(linha) });
    Object.assign(c, linha);
    log('   ✅ YouTube ligado: ' + linha.username);
  } catch (e) {
    log('   ❌ YouTube', e.message);
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ code: null, api: 'youtube', erro: 'Conecte o YouTube de novo: ' + e.message, atualizado: agora }) });
    c.code = null; c.erro = e.message; c.api = 'youtube';
  }
}
async function publicarYouTube(p, conta) {
  if (!YT_CLIENT_SECRET) throw new Error('falta o segredo YT_CLIENT_SECRET no GitHub');
  const video = midiasDoPost(p).find(m => m.tipo === 'video' || /\.(mp4|mov)(\?|$)/i.test(m.url));
  if (!video) throw new Error('YouTube só aceita vídeo — esse post não tem vídeo');
  const { access_token } = await googleToken({ grant_type: 'refresh_token', refresh_token: conta.token });
  const v = await fetch(video.url);
  if (!v.ok) throw new Error('não consegui baixar o vídeo (' + v.status + ')');
  const bytes = Buffer.from(await v.arrayBuffer());
  const leg = legendaDe(p, 'youtube');
  let titulo = (p.tituloYT || p.titulo || leg.split('\n')[0] || 'Vídeo').replace(/[<>]/g, '').trim();
  if (titulo.length > 90) titulo = titulo.slice(0, 89) + '…';
  if (!/#shorts/i.test(titulo)) titulo += ' #Shorts';
  const meta = { snippet: { title: titulo, description: leg.replace(/[<>]/g, '').slice(0, 4900), categoryId: '22' },
    status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } };
  const ini = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { method: 'POST',
    headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/*', 'X-Upload-Content-Length': String(bytes.length) },
    body: JSON.stringify(meta) });
  if (!ini.ok) { const e = await ini.json().catch(() => ({})); throw new Error('YouTube: ' + ((e.error && e.error.message) || ('HTTP ' + ini.status))); }
  const up = await fetch(ini.headers.get('location'), { method: 'PUT', headers: { 'Content-Type': 'video/*' }, body: bytes });
  const j = await up.json().catch(() => ({}));
  if (!up.ok || !j.id) throw new Error('YouTube: ' + ((j.error && j.error.message) || ('HTTP ' + up.status)));
  const privado = j.status && j.status.privacyStatus !== 'public';
  return { id: j.id, link: 'https://youtube.com/shorts/' + j.id, ...(privado ? { aviso: 'saiu privado (app em verificação no Google)' } : {}) };
}

// ---------------------------------------------------------------- 🪞 Espelho
// Tudo que sair no Instagram de um perfil (mesmo postado pelo app do Instagram / Edits)
// vai sozinho pros stories dos perfis escolhidos em cliente.espelhoPara (desde cliente.espelhoDesde).
function contaDoPerfil(cli, con, igs) {
  const pg = (con.paginas || []).find(p => p.id === cli.metaPageId && p.ig_id);
  if (pg) return { ig_id: pg.ig_id, token: pg.token, base: '', username: pg.ig_user || null };
  const a = cli.igConta ? igs.find(x => x.api !== 'threads' && x.api !== 'youtube' && x.api !== 'tiktok' && x.ig_id === cli.igConta) : null;
  if (a) return { ig_id: a.ig_id, token: a.token, base: a.api === 'ig' ? GRAPH_IG : '', username: a.username || null };
  return null;
}
// 🔍 "impressão digital" da mídia (duração + desenho de um quadro): pega o MESMO vídeo/foto repostado em outro perfil
async function impressaoMidia(url, tipo) {
  try {
    const pasta = mkdtempSync(join(tmpdir(), 'fp-')), ent = join(pasta, 'm');
    const r = await fetch(url); if (!r.ok) return null;
    writeFileSync(ent, Buffer.from(await r.arrayBuffer()));
    try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); }
    catch { execFileSync('bash', ['-c', 'sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg'], { stdio: 'ignore' }); }
    let dur = 0;
    if (tipo === 'video') dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', ent]).toString()) || 0;
    const quadro = execFileSync('ffmpeg', ['-v', 'error', ...(tipo === 'video' ? ['-ss', String(Math.min(1, dur / 2 || 0))] : []), '-i', ent, '-frames:v', '1', '-vf', 'scale=9:8,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1e6 });
    if (quadro.length < 72) return null;
    let h = ''; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) h += quadro[y * 9 + x] > quadro[y * 9 + x + 1] ? '1' : '0';
    return { dur: Math.round(dur * 10) / 10, h };
  } catch (e) { log('   (sem impressão da mídia:', e.message + ')'); return null; }
}
function mesmaMidia(a, b) {
  if (!a || !b || !a.h || !b.h || a.h.length !== b.h.length) return false;
  let d = 0; for (let i = 0; i < a.h.length; i++) if (a.h[i] !== b.h[i]) d++;
  if (d > 12) return false;
  if ((a.dur || 0) > 0 || (b.dur || 0) > 0) return Math.abs((a.dur || 0) - (b.dur || 0)) <= 1.2;
  return true;
}
// 🏷️ marcou um perfil nosso na legenda (ex.: @pugsaventuras) → vai pro story dele. Só vale do deploy em diante.
const MARCA_DESDE = Date.parse('2026-11-25T02:30:00Z');
// 🔒 Espelho/marcação automática por organizador. Pedido da Joice (17/12, 12h26): ELA é a central — só o que o
// @joicepazotto (perfil 1) posta sai sozinho; vai pro @jgpazotto (9), @pazottoaventuras (6) e @pugsaventuras (3)
// pelo espelho escolhido ou quando ela marca o @ na legenda. Nada entra sozinho no @joicepazotto, e Pugs/PA/Postou
// não mandam nada sozinhos pra ninguém. (Também respeita cliente.recebeEspelho === false, pra virar opção no site.)
const ESPELHO_REGRAS = { '9fb4d7c0-7e3d-4d9f-942e-7476f76f02b0': { fontes: ['1'], destinos: ['9', '6', '3'] } };
function podeReceberEspelho(row, c) {
  if (!c || c.recebeEspelho === false) return false;
  const r = ESPELHO_REGRAS[String(row.user_id)];
  return !r || r.destinos.includes(String(c.id));
}
function podeMandarEspelho(row, c) {
  const r = ESPELHO_REGRAS[String(row.user_id)];
  return !r || r.fontes.includes(String(c.id));
}
async function espelhar(row, dados, con, igs, feito, doRobo) {
  let n = 0;
  const storiesDoAlvo = new Map(); // horários dos stories que o próprio perfil-alvo já postou
  const impressoesDoAlvo = new Map(); // rede → impressões do que já foi espelhado nas últimas 36h
  const clientes = dados.clientes || [];
  for (const cli of clientes) {
    if (!podeMandarEspelho(row, cli)) continue;
    const alvos = (cli.espelhoDesde && Array.isArray(cli.espelhoPara) ? cli.espelhoPara : []).map(String).filter(x => x !== String(cli.id))
      .filter(x => podeReceberEspelho(row, clientes.find(c => String(c.id) === x)));
    const fonte = contaDoPerfil(cli, con, igs);
    if (!fonte) continue;
    const marcaveis = clientes.filter(c => String(c.id) !== String(cli.id) && c.recebeMarcacao !== false && !c.arquivado && podeReceberEspelho(row, c))
      .map(c => ({ c, conta: contaDoPerfil(c, con, igs) })).filter(x => x.conta && x.conta.username && x.conta.ig_id !== fonte.ig_id);
    if (!alvos.length && !marcaveis.length) continue;
    const B = fonte.base || GRAPH;
    const desdeFixo = alvos.length ? Math.max(new Date(cli.espelhoDesde).getTime() || 0, Date.now() - 24 * 36e5) : Infinity;
    const desdeMarca = marcaveis.length ? Math.max(MARCA_DESDE, Date.now() - 24 * 36e5) : Infinity;
    const desde = Math.min(desdeFixo, desdeMarca);
    const alvosDe = (it) => {
      const t = new Date(it.timestamp).getTime(), s = new Set();
      if (t >= desdeFixo) alvos.forEach(a => s.add(a));
      if (!it.deStory && t >= desdeMarca) {
        const cap = String(it.caption || '').toLowerCase();
        for (const m of marcaveis) {
          const u = m.conta.username.toLowerCase().replace(/[.]/g, '\\.');
          if (new RegExp('@' + u + '(?![a-z0-9._])').test(cap)) { if (!s.has(String(m.c.id))) log(`   🏷️ ${cli.nome} marcou @${m.conta.username} na legenda → vai pro story de ${m.c.nome}`); s.add(String(m.c.id)); }
        }
      }
      return [...s];
    };
    let itens = [];
    try {
      // 🧪 is_shared_to_feed=false = reel de TESTE (só pra quem não segue) ou "só na aba Reels": esses NUNCA vão pro espelho (é segredo até liberar)
      let m;
      try { m = await graph('GET', B + '/' + fonte.ig_id + '/media', { fields: 'id,media_type,media_url,thumbnail_url,timestamp,caption,is_shared_to_feed', limit: 6, access_token: fonte.token }); }
      catch (e1) { m = await graph('GET', B + '/' + fonte.ig_id + '/media', { fields: 'id,media_type,media_url,thumbnail_url,timestamp,caption', limit: 6, access_token: fonte.token }); }
      for (const x of (m.data || [])) if (x.is_shared_to_feed === false) log(`   🧪 espelho: ${cli.nome} — reel ${x.id} é de TESTE / não está no feed — não espelho`);
      m.data = (m.data || []).filter(x => x.is_shared_to_feed !== false);
      itens = itens.concat((m.data || []).map(x => ({ ...x, deStory: false })));
    } catch (e) { log('⚠️ espelho: não li os posts de', cli.nome, e.message); }
    if (alvos.length) try {
      const st = await graph('GET', B + '/' + fonte.ig_id + '/stories', { fields: 'id,media_type,media_url,timestamp', access_token: fonte.token });
      itens = itens.concat((st.data || []).map(x => ({ ...x, deStory: true })));
    } catch (e) { log('⚠️ espelho: não li os stories de', cli.nome, '—', e.message); }
    if (alvos.length) log(`🪞 espelho: ${cli.nome} — ${itens.filter(x => !x.deStory).length} post(s) e ${itens.filter(x => x.deStory).length} story(s) lidos`);
    for (const x of itens.filter(x => x.deStory)) {
      const t = new Date(x.timestamp).getTime();
      log(`   🔎 story ${x.id} de ${x.timestamp} · tipo ${x.media_type} · ${x.media_url ? 'tem link' : 'SEM link (música/figurinha?)'} · ${t >= desde ? 'dentro do prazo' : 'antes do espelho ligar'} · ${doRobo.has(String(x.id)) ? 'foi o robô que postou' : 'postado pela pessoa'}`);
    }
    itens = itens.filter(x => x.id && x.timestamp && new Date(x.timestamp).getTime() >= desde && !doRobo.has(String(x.id)))
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    for (const it of itens) {
      const alvosDoItem = alvosDe(it);
      if (!alvosDoItem.length) continue;
      // 🚫 perfil pessoal não leva propaganda: post que fala do Postou não é espelhado
      if (/postou/i.test(it.caption || '')) { log(`   ⏭ espelho: post de ${cli.nome} fala do Postou — não vai pro story dos outros`); continue; }
      let url = it.media_url, tipo = it.media_type === 'VIDEO' ? 'video' : 'imagem';
      if (it.media_type === 'CAROUSEL_ALBUM') {
        try {
          const ch = await graph('GET', B + '/' + it.id + '/children', { fields: 'media_type,media_url', access_token: fonte.token });
          const f = (ch.data || [])[0]; if (f) { url = f.media_url; tipo = f.media_type === 'VIDEO' ? 'video' : 'imagem'; }
        } catch (e) { /* usa o que veio */ }
      }
      if (!url) { log(`   ⏭ espelho: ${it.deStory ? 'story' : 'post'} ${it.id} de ${cli.nome} veio sem link da mídia (o Instagram não entrega quando tem música/figurinha) — fica manual`); continue; }
      // 🎬 vídeo do Instagram às vezes volta recusado (erro 2207076) → regrava em MP4 H.264/AAC antes, igual ao Reels do Postou
      let mp4Pronto = false, impressao;
      for (const cid of alvosDoItem) {
        const rede = 'espelho:' + cid;
        if (feito.has(`${row.user_id}|${it.id}|${rede}`)) continue;
        const alvoCli = clientes.find(c => String(c.id) === cid);
        const alvo = alvoCli && contaDoPerfil(alvoCli, con, igs);
        if (!alvo || alvo.ig_id === fonte.ig_id) continue;
        // 🔁 se o perfil-alvo já postou um story na mesma hora (ex.: a pessoa repostou o mesmo post nos dois perfis), não espelha → evita story duplicado
        if (it.deStory) {
          if (!storiesDoAlvo.has(alvo.ig_id)) {
            let hs = [];
            try {
              const sa = await graph('GET', (alvo.base || GRAPH) + '/' + alvo.ig_id + '/stories', { fields: 'id,timestamp', access_token: alvo.token });
              hs = (sa.data || []).filter(z => !doRobo.has(String(z.id))).map(z => new Date(z.timestamp).getTime());
            } catch (e) { log('   ⚠️ espelho: não li os stories de', alvoCli.nome, '—', e.message); }
            storiesDoAlvo.set(alvo.ig_id, hs);
          }
          const tFonte = new Date(it.timestamp).getTime();
          if (storiesDoAlvo.get(alvo.ig_id).some(t => Math.abs(t - tFonte) < 45 * 60e3)) {
            log(`   ⏭ espelho: ${alvoCli.nome} já postou story perto desse horário — deve ser o mesmo, não repito`);
            if (!SECO) await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ user_id: row.user_id, post_id: String(it.id), rede, status: 'pulado', resultado: { repetido: true, de: cli.nome } }) });
            feito.add(`${row.user_id}|${it.id}|${rede}`);
            continue;
          }
        }
        // 🔁 o MESMO vídeo/foto já foi pro story desse perfil (ex.: a pessoa repostou o mesmo story em outro perfil nosso) → não repete
        if (!SECO) {
          const ja = await sb(`publicacoes?user_id=eq.${row.user_id}&post_id=eq.${encodeURIComponent(String(it.id))}&rede=eq.${encodeURIComponent(rede)}&select=status&limit=1`);
          if (Array.isArray(ja.body) && ja.body.length) { feito.add(`${row.user_id}|${it.id}|${rede}`); continue; }
          if (impressao === undefined) impressao = await impressaoMidia(url, tipo);
          if (impressao) {
            if (!impressoesDoAlvo.has(rede)) {
              const q = await sb(`publicacoes?user_id=eq.${row.user_id}&rede=eq.${encodeURIComponent(rede)}&status=eq.ok&criado_em=gte.${new Date(Date.now() - 36 * 36e5).toISOString()}&select=resultado`);
              impressoesDoAlvo.set(rede, (Array.isArray(q.body) ? q.body : []).map(x => x.resultado && x.resultado.fp).filter(Boolean));
            }
            if (impressoesDoAlvo.get(rede).some(f => mesmaMidia(f, impressao))) {
              log(`   ⏭ espelho: esse ${tipo} de ${cli.nome} já está no story de ${alvoCli.nome} (repost) — não repito`);
              await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
                body: JSON.stringify({ user_id: row.user_id, post_id: String(it.id), rede, status: 'pulado', resultado: { repetido: true, de: cli.nome, fp: impressao } }) });
              feito.add(`${row.user_id}|${it.id}|${rede}`);
              continue;
            }
          }
        }
        if (n >= 6) return n; // no máximo 6 por rodada
        log(`🪞 espelho: ${cli.nome} → story de ${alvoCli.nome} (${it.deStory ? 'story' : it.media_type})`);
        if (SECO) { n++; continue; }
        const trava = await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ user_id: row.user_id, post_id: String(it.id), rede, status: 'publicando' }) });
        feito.add(`${row.user_id}|${it.id}|${rede}`);
        if (!trava.ok) { log('   já feito/trava:', trava.status); continue; }
        let status = 'ok', resultado;
        try {
          if (tipo === 'video' && !mp4Pronto) {
            const tmp = { midias: [{ url, tipo: 'video', nome: 'postou-reels-espelho' }] };
            try { await prepararVideos(tmp, row.user_id); url = tmp.midias[0].url; } catch (e) { log('   ⚠️ não converti o vídeo do espelho (vai o original):', e.message); }
            mp4Pronto = true;
          }
          resultado = await publicarInstagram({ tipo: 'story', midias: [{ url, tipo }] }, alvo);
          resultado.de = cli.nome;
          if (impressao) { resultado.fp = impressao; if (impressoesDoAlvo.has(rede)) impressoesDoAlvo.get(rede).push(impressao); }
          log('   ✅ espelhado', resultado.id); if (resultado.id) doRobo.add(String(resultado.id));
        } catch (e) { status = 'erro'; resultado = { erro: e.message, de: cli.nome }; log('   ❌', e.message); }
        await sb(`publicacoes?user_id=eq.${row.user_id}&post_id=eq.${it.id}&rede=eq.${encodeURIComponent(rede)}`, {
          method: 'PATCH', body: JSON.stringify({ status, resultado }) });
        n++;
      }
    }
  }
  return n;
}

// ---------------------------------------------------------------- 🧵 Threads
async function trocarCodigoThreads(c) {
  const agora = new Date().toISOString();
  try {
    if (!TH_APP_SECRET) throw new Error('falta o segredo THREADS_APP_SECRET no GitHub');
    log('🧵 trocando o código do Threads de', c.user_id);
    const curto = await graph('POST', 'https://graph.threads.net/oauth/access_token', { client_id: TH_APP_ID, client_secret: TH_APP_SECRET, grant_type: 'authorization_code', redirect_uri: REDIRECT_IG, code: String(c.code).slice(3) });
    const t = await graph('GET', 'https://graph.threads.net/access_token', { grant_type: 'th_exchange_token', client_secret: TH_APP_SECRET, access_token: curto.access_token });
    const me = await graph('GET', GRAPH_TH + '/me', { fields: 'id,username', access_token: t.access_token });
    await sb(`conexoes_ig?user_id=eq.${c.user_id}&ig_id=eq.th:${me.id}&id=neq.${c.id}`, { method: 'DELETE' });
    const linha = { token: t.access_token, ig_id: 'th:' + me.id, username: me.username || null, api: 'threads',
      expira_em: t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null, code: null, erro: null, atualizado: agora };
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify(linha) });
    Object.assign(c, linha);
    log('   ✅ Threads ligado @' + me.username);
  } catch (e) {
    log('   ❌ Threads', e.message);
    await sb('conexoes_ig?id=eq.' + c.id, { method: 'PATCH', body: JSON.stringify({ code: null, api: 'threads', erro: 'Conecte o Threads de novo: ' + e.message, atualizado: agora }) });
    c.code = null; c.erro = e.message; c.api = 'threads';
  }
}
async function publicarThreads(p, conta) {
  const tk = conta.token, base = GRAPH_TH + '/' + String(conta.ig_id).replace(/^th:/, '');
  const texto = legendaDe(p, 'threads').slice(0, 500);
  const midias = midiasDoPost(p);
  const ehVideo = m => m.tipo === 'video' || /\.(mp4|mov)(\?|$)/i.test(m.url);
  let criacao;
  if (!midias.length) {
    criacao = await graph('POST', base + '/threads', { media_type: 'TEXT', text: texto, access_token: tk });
  } else if (midias.length === 1) {
    const m = midias[0];
    criacao = await graph('POST', base + '/threads', ehVideo(m)
      ? { media_type: 'VIDEO', video_url: m.url, text: texto, access_token: tk }
      : { media_type: 'IMAGE', image_url: m.url, text: texto, access_token: tk });
  } else {
    const filhos = [];
    for (const m of midias.slice(0, 20)) {
      const f = await graph('POST', base + '/threads', ehVideo(m)
        ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true', access_token: tk }
        : { media_type: 'IMAGE', image_url: m.url, is_carousel_item: 'true', access_token: tk });
      filhos.push(f.id);
    }
    await esperarThreads(filhos[filhos.length - 1], tk);
    criacao = await graph('POST', base + '/threads', { media_type: 'CAROUSEL', children: filhos.join(','), text: texto, access_token: tk });
  }
  await esperarThreads(criacao.id, tk);
  return { id: (await graph('POST', base + '/threads_publish', { creation_id: criacao.id, access_token: tk })).id };
}
async function esperarThreads(id, tk, maxSeg = 300) {
  // a Meta recomenda esperar ~30s; conferimos o status até ficar pronto
  for (let s = 0; s < maxSeg; s += 10) {
    await sleep(s === 0 ? 5000 : 10000);
    try {
      const j = await graph('GET', GRAPH_TH + '/' + id, { fields: 'status,error_message', access_token: tk });
      if (j.status === 'FINISHED' || j.status === 'PUBLISHED') return;
      if (j.status === 'ERROR' || j.status === 'EXPIRED') throw new Error('Threads recusou a mídia: ' + (j.error_message || j.status));
    } catch (e) { if (/recusou/.test(e.message)) throw e; if (s > 60) return; }
  }
}

// ---------------------------------------------------------------- Publicar
function midiasDoPost(p) {
  const lista = Array.isArray(p.midias) && p.midias.length ? p.midias
    : (p.midiaUrl ? [{ url: p.midiaUrl, tipo: p.midiaTipo || 'imagem' }] : []);
  // 🎬 vídeo grande que não conseguiu ser juntado: não publica só o 1º pedaço
  return lista.filter(m => m && m.url && !(Array.isArray(m.partes) && m.partes.length));
}
// 📱 story: usa a versão em pé (9:16) que o site montou, se for da mesma arte
function midiaDoStory(p) {
  const m = midiasDoPost(p).slice(0, 1);
  if (m.length && p.midiaStory && p.midiaStory.url && p.midiaStory.de === m[0].url) return [{ url: p.midiaStory.url, tipo: 'imagem' }];
  return m;
}

// 📱 story pela API aceita vídeo de no máximo 60s → corta em partes de até 59s (máx. 4), como o app do Instagram faz
const _partesStory = new Map();
async function partesDoStory(m, userId) {
  if (!m || m.tipo !== 'video' || !m.url) return [m];
  if (_partesStory.has(m.url)) return _partesStory.get(m.url);
  const pasta = mkdtempSync(join(tmpdir(), 'story-')), ent = join(pasta, 'entrada');
  const r = await fetch(m.url); if (!r.ok) throw new Error('não baixei o vídeo do story (' + r.status + ')');
  writeFileSync(ent, Buffer.from(await r.arrayBuffer()));
  try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); }
  catch { log('   📦 instalando o ffmpeg (só quando precisa)…'); execFileSync('bash', ['-c', 'sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg'], { stdio: 'ignore' }); }
  const dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', ent]).toString()) || 0;
  if (dur <= 59.5) { _partesStory.set(m.url, [m]); return [m]; }
  const PEDACO = 59, n = Math.min(4, Math.ceil(dur / PEDACO));
  if (dur > PEDACO * 4) log(`   ⚠️ vídeo de ${Math.round(dur)}s: no story vão só os primeiros ${PEDACO * 4}s (4 partes)`);
  log(`   ✂️ story com vídeo de ${Math.round(dur)}s → ${n} partes de até ${PEDACO}s`);
  const partes = [];
  for (let i = 0; i < n; i++) {
    const sai = join(pasta, 'parte' + i + '.mp4');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-ss', String(i * PEDACO), '-i', ent, '-t', String(PEDACO), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
      '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-movflags', '+faststart', sai]);
    const caminho = userId + '/story-parte-' + Date.now() + '-' + (i + 1) + '.mp4';
    const up = await fetch(SB_URL + '/storage/v1/object/midias/' + caminho, { method: 'POST',
      headers: { ...sbHeaders({ 'Content-Type': 'video/mp4', 'x-upsert': 'true' }) }, body: readFileSync(sai) });
    if (!up.ok) throw new Error('não consegui guardar a parte ' + (i + 1) + ' do story (' + up.status + ')');
    partes.push({ ...m, url: SB_URL + '/storage/v1/object/public/midias/' + caminho, nome: 'story-parte-' + (i + 1) + '.mp4' });
  }
  _partesStory.set(m.url, partes);
  return partes;
}
function legendaDe(p, rede) { return (p.legendas && p.legendas[rede]) || p.legenda || ''; }

async function esperarContainer(id, token, maxSeg = 300, base = '') {
  for (let s = 0; s < maxSeg; s += 5) {
    const j = await graph('GET', base + '/' + id, { fields: 'status_code,status', access_token: token });
    if (j.status_code === 'FINISHED') return;
    if (j.status_code === 'ERROR' || j.status_code === 'EXPIRED') throw new Error('Instagram recusou a mídia: ' + (j.status || j.status_code));
    await sleep(5000);
  }
  throw new Error('Instagram demorou demais para processar o vídeo');
}

// ⏳ o Instagram às vezes diz "Media ID is not available" logo depois de montar: espera e tenta de novo
async function publicarContainer(ig, creation, tk) {
  for (let t = 0; ; t++) {
    try { return await graph('POST', ig + '/media_publish', { creation_id: creation, access_token: tk }); }
    catch (e) {
      if (t >= 3 || !/not available|not ready|try again/i.test(e.message)) throw e;
      log(`   ⏳ Instagram ainda processando (${e.message}) — tento de novo em ${10 * (t + 1)}s`);
      await new Promise(r => setTimeout(r, 10000 * (t + 1)));
    }
  }
}

async function publicarInstagram(p, pagina) {
  if (!pagina.ig_id) throw new Error('Essa página não tem Instagram profissional ligado');
  const tk = pagina.token, B = pagina.base || '', ig = B + '/' + pagina.ig_id;
  const midias = midiasDoPost(p);
  if (!midias.length) throw new Error('O Instagram precisa de foto ou vídeo — suba a arte no post');
  // 📱 Story: cada foto/vídeo vira um story (a API não põe enquete, música, link nem figurinha)
  if (p.tipo === 'story') {
    let ultimo = null;
    // 🏷️ "marcar @ no story": a pessoa recebe o aviso e pode repostar (se o Instagram recusar a marcação, posta sem)
    const marca = Array.isArray(p.storyMarcar) ? p.storyMarcar.map(u => String(u).toLowerCase()).filter(u => /^[a-z0-9._]{1,30}$/.test(u)).slice(0, 5) : [];
    let comMarca = marca.length > 0;
    const criarStory = async (params) => {
      if (!comMarca) return graph('POST', ig + '/media', params);
      try { return await graph('POST', ig + '/media', { ...params, user_tags: JSON.stringify(marca.map(username => ({ username }))) }); }
      catch (e) { if (/Only photo or video/i.test(e.message)) throw e; comMarca = false; log('   ⚠️ marcação no story recusada (' + e.message + ') — posto sem marcar'); return graph('POST', ig + '/media', params); }
    };
    for (const [k, m] of midias.slice(0, 10).entries()) {
      const params = m.tipo === 'video'
        ? { media_type: 'STORIES', video_url: m.url, access_token: tk }
        : { media_type: 'STORIES', image_url: m.url, access_token: tk };
      let id;
      try { id = (await criarStory(params)).id; }
      catch (e) {
        // "Only photo or video can be accepted as media type" = o Instagram não conseguiu baixar a mídia naquele momento
        if (!/Only photo or video/i.test(e.message)) throw e;
        log('   ↻ o Instagram não conseguiu baixar a mídia do story — tento de novo em 10s');
        await sleep(10000);
        const alt = (k === 0 && Array.isArray(p._alt) && p._alt[0] && p._alt[0].url !== m.url) ? p._alt[0] : null;
        try { id = (await criarStory(params)).id; }
        catch (e2) {
          if (!alt || !/Only photo or video/i.test(e2.message)) throw e2;
          log('   ↻ usando a foto original do post no story');
          id = (await graph('POST', ig + '/media', alt.tipo === 'video'
            ? { media_type: 'STORIES', video_url: alt.url, access_token: tk }
            : { media_type: 'STORIES', image_url: alt.url, access_token: tk })).id;
        }
      }
      await esperarContainer(id, tk, 300, B);
      ultimo = (await publicarContainer(ig, id, tk)).id;
    }
    return { id: ultimo, story: true };
  }
  const caption = legendaDe(p, 'instagram');
  // collab: convida até 3 perfis (eles aceitam no Instagram deles)
  const collab = Array.isArray(p.collabIG) ? p.collabIG.filter(Boolean).slice(0, 3) : [];
  const comCollab = (params) => collab.length ? { ...params, collaborators: JSON.stringify(collab) } : params;
  // se o Instagram recusar o convite de collab, publica sem collab (não perde o post)
  const criarComCollab = async (params) => {
    if (!collab.length) return graph('POST', ig + '/media', params);
    try { return await graph('POST', ig + '/media', comCollab(params)); }
    catch (e) { log('   ⚠️ collab recusado (' + e.message + ') — publicando sem collab'); return graph('POST', ig + '/media', params); }
  };
  let creation;
  if (midias.length === 1) {
    const m = midias[0];
    const params = m.tipo === 'video'
      ? { media_type: 'REELS', video_url: m.url, caption, share_to_feed: 'true', access_token: tk }
      : { image_url: m.url, caption, access_token: tk };
    // 🧪 reel de teste: o Instagram mostra primeiro pra quem não segue (se recusar, publica normal)
    if (m.tipo === 'video' && (p.reelTeste === 'auto' || p.reelTeste === 'manual')) {
      try {
        creation = (await criarComCollab({ ...params, trial_params: JSON.stringify({ graduation_strategy: p.reelTeste === 'auto' ? 'SS_PERFORMANCE' : 'MANUAL' }) })).id;
        log('   🧪 reel de teste (primeiro pra quem não segue)');
      } catch (e) { log('   ⚠️ reel de teste recusado (' + e.message + ') — publicando normal'); creation = null; }
    }
    if (!creation) creation = (await criarComCollab(params)).id;
    await esperarContainer(creation, tk, 300, B);
  } else {
    const filhos = [];
    for (const m of midias.slice(0, 10)) {
      const params = m.tipo === 'video'
        ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true', access_token: tk }
        : { image_url: m.url, is_carousel_item: 'true', access_token: tk };
      const id = (await graph('POST', ig + '/media', params)).id;
      await esperarContainer(id, tk, 300, B);
      filhos.push(id);
    }
    creation = (await criarComCollab({ media_type: 'CAROUSEL', children: filhos.join(','), caption, access_token: tk })).id;
    await esperarContainer(creation, tk, 300, B);
  }
  const pub = await publicarContainer(ig, creation, tk);
  return { id: pub.id };
}

// 🔗 link do post publicado (se a API não der, segue sem link — não atrapalha)
async function pegarLink(path, campo, tk) {
  try { return (await graph('GET', path, { fields: campo, access_token: tk }))[campo] || null; } catch { return null; }
}

// 🎬 Story em VÍDEO na Página do Facebook (3 passos: start → upload por link → finish)
async function storyVideoFacebook(pg, tk, url) {
  const ini = await graph('POST', pg + '/video_stories', { upload_phase: 'start', access_token: tk });
  if (!ini.video_id) throw new Error('Facebook não abriu o envio do story em vídeo');
  const ver = process.env.META_GRAPH_VERSION || 'v23.0';
  const up = await fetch(ini.upload_url || ('https://rupload.facebook.com/video-upload/' + ver + '/' + ini.video_id), {
    method: 'POST', headers: { Authorization: 'OAuth ' + tk, file_url: url } });
  const uj = await up.json().catch(() => ({}));
  if (!up.ok || uj.error || uj.success === false)
    throw new Error('Facebook recusou o vídeo do story: ' + ((uj.error && (uj.error.message || uj.error.error_user_msg)) || ('HTTP ' + up.status)));
  const fim = await graph('POST', pg + '/video_stories', { upload_phase: 'finish', video_id: ini.video_id, access_token: tk });
  return fim.post_id || ini.video_id;
}

async function publicarFacebook(p, pagina) {
  const tk = pagina.token, pg = '/' + pagina.id;
  const midias = midiasDoPost(p);
  const message = legendaDe(p, 'facebook');
  // 📱 Story na Página: foto e vídeo (vídeo em pé, 3 a 60s)
  if (p.tipo === 'story') {
    if (!midias.length) throw new Error('Story precisa de foto ou vídeo');
    let ultimo = null;
    for (const m of midias.slice(0, 10)) {
      if (m.tipo === 'video') { ultimo = await storyVideoFacebook(pg, tk, m.url); continue; }
      const foto = await graph('POST', pg + '/photos', { url: m.url, published: 'false', access_token: tk });
      ultimo = (await graph('POST', pg + '/photo_stories', { photo_id: foto.id, access_token: tk })).post_id || foto.id;
    }
    return { id: ultimo, story: true };
  }
  if (!midias.length) return { id: (await graph('POST', pg + '/feed', { message, access_token: tk })).id };
  if (midias.length === 1 && midias[0].tipo === 'video')
    return { id: (await graph('POST', pg + '/videos', { file_url: midias[0].url, description: message, access_token: tk })).id };
  if (midias.length === 1)
    return { id: (await graph('POST', pg + '/photos', { url: midias[0].url, message, access_token: tk })).id };
  const fotos = [];
  for (const m of midias.filter(m => m.tipo !== 'video').slice(0, 10))
    fotos.push((await graph('POST', pg + '/photos', { url: m.url, published: 'false', access_token: tk })).id);
  const params = { message, access_token: tk };
  fotos.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
  return { id: (await graph('POST', pg + '/feed', params)).id };
}


// ---------------------------------------------------------------- 🎬 Reels feitos no Postou
// O "✨ Fotos → Reels" grava no navegador; alguns aparelhos geram WebM/VP9. O Instagram só aceita
// MP4 (H.264 + AAC) → aqui o robô confere e, se precisar, converte com o ffmpeg do GitHub.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
async function prepararVideos(p, userId) {
  if (!Array.isArray(p.midias)) return;
  for (const m of p.midias) {
    const cortes = (m && Array.isArray(m.cortes)) ? m.cortes.filter(c => Array.isArray(c) && c.length === 2 && isFinite(c[0]) && isFinite(c[1]) && c[1] > c[0]).slice(0, 200) : [];
    const moldura = (m && typeof m.moldura === 'string' && /^https:\/\//.test(m.moldura)) ? m.moldura : '';
    const partes = (m && Array.isArray(m.partes)) ? m.partes.filter(u => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 40) : [];
    const gancho = (m && typeof m.gancho === 'string' && /^https:\/\//.test(m.gancho)) ? m.gancho : '';
    if (!m || m.tipo !== 'video' || (!/^postou-reels-/.test(m.nome || '') && !cortes.length && !moldura && !partes.length && !gancho)) continue;
    const pasta = mkdtempSync(join(tmpdir(), 'reel-')), ent = join(pasta, 'entrada'), sai = join(pasta, 'saida.mp4');
    if (partes.length) {
      // 🎬 vídeo GRANDE: o site subiu em pedaços (limite de 48 MB por arquivo); aqui junta tudo de volta
      log('   🎬 vídeo grande: juntando ' + partes.length + ' pedaços');
      const bufs = [];
      for (const [i, u] of partes.entries()) {
        const rp = await fetch(u); if (!rp.ok) throw new Error('não baixei o pedaço ' + (i + 1) + ' do vídeo (' + rp.status + ')');
        bufs.push(Buffer.from(await rp.arrayBuffer()));
      }
      writeFileSync(ent, Buffer.concat(bufs));
    } else {
      const r = await fetch(m.url); if (!r.ok) throw new Error('não baixei o vídeo (' + r.status + ')');
      writeFileSync(ent, Buffer.from(await r.arrayBuffer()));
    }
    try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); }
    catch { log('   📦 instalando o ffmpeg (só quando precisa)…'); execFileSync('bash', ['-c', 'sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg'], { stdio: 'ignore' }); }
    const codecs = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', ent]).toString();
    // sempre regrava: o Safari/iPad gera MP4 sem duração e o Instagram pode recusar
    log('   🎬 convertendo o Reels do Postou pra MP4 (' + codecs.replace(/\s+/g, ' ').trim() + ')');
    // ✂️ "tirar as pausas": fica só com os trechos que a pessoa aprovou no site
    const sel = cortes.map(([a, b]) => `between(t,${(+a).toFixed(2)},${(+b).toFixed(2)})`).join('+');
    let filtros = cortes.length ? ['-vf', `select='${sel}',setpts=N/FRAME_RATE/TB`, '-af', `aselect='${sel}',asetpts=N/SR/TB`] : [];
    if (cortes.length) log('   ✂️ tirando as pausas (' + cortes.length + ' trechos)');
    const entradas = ['-i', ent];
    if (moldura || gancho) {
      // 🖼️ moldura do mês (vídeo inteiro) e 🧪 gancho do Laboratório (só nos 3 primeiros segundos): PNGs por cima do vídeo
      const vch = []; let atual = '[0:v]', idx = 1;
      if (cortes.length) { vch.push(`[0:v]select='${sel}',setpts=N/FRAME_RATE/TB[v0]`); atual = '[v0]'; }
      if (moldura) {
        const rm = await fetch(moldura); if (!rm.ok) throw new Error('não baixei a moldura (' + rm.status + ')');
        const png = join(pasta, 'moldura.png'); writeFileSync(png, Buffer.from(await rm.arrayBuffer()));
        entradas.push('-i', png);
        vch.push(`[${idx}:v]${atual}scale2ref[mo][vm]`, `[vm][mo]overlay=0:0:format=auto[vmo]`); atual = '[vmo]'; idx++;
        log('   🖼️ colocando a moldura do mês' + (m.molduraTema ? ' (' + m.molduraTema + ')' : ''));
      }
      if (gancho) {
        const rg = await fetch(gancho); if (!rg.ok) throw new Error('não baixei o gancho (' + rg.status + ')');
        const gp = join(pasta, 'gancho.png'); writeFileSync(gp, Buffer.from(await rg.arrayBuffer()));
        entradas.push('-i', gp);
        vch.push(`[${idx}:v]${atual}scale2ref[ga][vg]`, `[vg][ga]overlay=0:0:format=auto:enable='lte(t,3.2)'[vga]`); atual = '[vga]'; idx++;
        log('   🧪 escrevendo o gancho nos 3 primeiros segundos');
      }
      if (partes.length) { vch.push(`${atual}scale='if(lt(iw,ih),min(1080,iw),-2)':'if(lt(iw,ih),-2,min(1080,ih))'[vsc]`); atual = '[vsc]'; }
      filtros = ['-filter_complex', vch.join(';'), '-map', atual, '-map', '0:a?'];
      if (cortes.length) filtros.push('-af', `aselect='${sel}',asetpts=N/SR/TB`);
    }
    // 📏 vídeo grande: diminui pra no máx. 1080 no lado menor e calcula a qualidade pra caber em ~44 MB
    let qualidade = ['-crf', '21'];
    if (partes.length) {
      const escala = "scale='if(lt(iw,ih),min(1080,iw),-2)':'if(lt(iw,ih),-2,min(1080,ih))'";
      if (!moldura && !gancho) {
        const iv = filtros.indexOf('-vf');
        if (iv >= 0) filtros[iv + 1] += ',' + escala; else filtros.push('-vf', escala);
      }
      let dur = 0; try { dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', ent]).toString()) || 0; } catch {}
      if (cortes.length) dur = Math.min(dur || 1e9, cortes.reduce((s, [a, b]) => s + (b - a), 0));
      const kb = Math.max(700, Math.min(6000, Math.floor((44 * 8 * 1024) / Math.max(dur, 1)) - 170));
      qualidade = ['-b:v', kb + 'k', '-maxrate', kb + 'k', '-bufsize', (2 * kb) + 'k'];
      log('   📏 ' + Math.round(dur) + ' s → ' + kb + ' kbps pra caber no limite');
    }
    execFileSync('ffmpeg', ['-y', '-v', 'error', ...entradas, ...filtros, '-c:v', 'libx264', '-preset', 'veryfast', ...qualidade, '-pix_fmt', 'yuv420p', '-r', '30',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-movflags', '+faststart', sai]);
    const tam = readFileSync(sai).length;
    if (tam > 48 * 1024 * 1024) throw new Error('o vídeo ficou com ' + Math.round(tam / 1048576) + ' MB mesmo depois de diminuir (máx. 48 MB) — corte um pedaço');
    if (partes.length) { m.partesOriginais = partes; delete m.partes; }
    if (cortes.length) delete m.cortes;
    if (moldura) { m.semMolduraVideo = m.url; delete m.moldura; }
    if (gancho) { m.ganchoFeito = gancho; delete m.gancho; }
    const caminho = userId + '/reels-ig-' + Date.now() + '.mp4';
    const up = await fetch(SB_URL + '/storage/v1/object/midias/' + caminho, { method: 'POST',
      headers: { ...sbHeaders({ 'Content-Type': 'video/mp4', 'x-upsert': 'true' }) }, body: readFileSync(sai) });
    if (!up.ok) throw new Error('não consegui guardar o MP4 (' + up.status + ' ' + (await up.text()).slice(0, 120) + ')');
    m.url = SB_URL + '/storage/v1/object/public/midias/' + caminho;
    log('   ✅ MP4 pronto');
  }
}

// ---------------------------------------------------------------- Principal
// ---------------------------------------------------------------- 🔔 aviso de cadastro novo (e-mail pra dona + Divulgação)
// Precisa do segredo RESEND_API_KEY no GitHub. Sem ele, não faz nada.
const RESEND_KEY = process.env.RESEND_API_KEY || '';
const DONO_UID = process.env.DONO_UID || '9fb4d7c0-7e3d-4d9f-942e-7476f76f02b0';
const AVISO_PARA = (process.env.AVISO_EMAILS || 'jgpazotto@gmail.com,postouapp@gmail.com').split(',').map(s => s.trim()).filter(Boolean);
const idAviso = uid => parseInt(String(uid).replace(/-/g, '').slice(0, 13), 16); // publicacoes.post_id é número: vira número a partir do uid
const escH = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function avisarCadastros() {
  if (!RESEND_KEY) { log('🔔 aviso de cadastro: falta o segredo RESEND_API_KEY (pulando)'); return 0; }
  // contas do Supabase Auth (pega até quem ainda não confirmou o e-mail)
  const r = await fetch(SB_URL + '/auth/v1/admin/users?page=1&per_page=1000', { headers: sbHeaders() });
  if (!r.ok) { log('🔔 não consegui ler as contas:', r.status); return 0; }
  const j = await r.json().catch(() => ({}));
  const users = Array.isArray(j) ? j : (j.users || []);
  const ja = await sb(`publicacoes?select=post_id&user_id=eq.${DONO_UID}&rede=eq.aviso:cadastro`);
  if (!ja.ok) { log('🔔 não consegui ler os avisos já feitos:', ja.status); return 0; }
  const conhecidos = new Set((ja.body || []).map(x => String(x.post_id)));
  const primeiraVez = conhecidos.size === 0;
  const agora = Date.now();
  let n = 0;
  for (const u of users) {
    if (!u || !u.id || conhecidos.has(String(idAviso(u.id))) || u.id === DONO_UID) continue;
    const criado = new Date(u.created_at || 0).getTime();
    const antigo = agora - criado > 24 * 36e5;
    // 1ª vez: as contas antigas só ficam marcadas como conhecidas (sem e-mail)
    if (primeiraVez && antigo) {
      if (!SECO) { const k = await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ user_id: DONO_UID, post_id: idAviso(u.id), rede: 'aviso:cadastro', status: 'conhecida', resultado: { uid: u.id } }) });
        if (!k.ok) log('🔔 não consegui marcar conta conhecida:', k.status, JSON.stringify(k.body).slice(0, 160)); }
      continue;
    }
    if (antigo && agora - criado > 7 * 864e5) continue; // segurança: não avisa conta velha
    const m = u.user_metadata || {};
    const nome = m.nome || (u.email || '').split('@')[0];
    const dias = Math.max(0, 15 - Math.floor((agora - criado) / 864e5));
    const linhas = [
      ['👤 Nome', nome], ['📧 E-mail', u.email], ['📱 WhatsApp', m.zap], ['🎯 Nicho/interesse', m.interesse],
      ['🎁 Indicada por (código)', m.indicadoPor], ['🎂 Aniversário', m.niver],
      ['⏳ Teste', dias + ' dia(s) restantes de 15'],
      ['✉️ Confirmou o e-mail?', u.email_confirmed_at ? 'Sim ✅' : 'Ainda não ⏳'],
      ['🕐 Cadastro', new Date(criado).toLocaleString('pt-BR', { timeZone: 'America/Chicago' }) + ' (Texas)'],
    ].filter(([, v]) => v);
    const html = `<div style="font-family:Arial,sans-serif;max-width:520px"><h2 style="color:#7c3aed">🆕 Cadastro novo no Postou 💜</h2>`
      + `<table style="border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td style="padding:4px 10px 4px 0;color:#555">${escH(k)}</td><td style="padding:4px 0"><b>${escH(v)}</b></td></tr>`).join('')}</table>`
      + `<p style="margin-top:14px">👉 Dá as boas-vindas hoje e pergunta o aniversário! Painel: <a href="https://postou.app.br/">postou.app.br</a> → 👑 Dono</p></div>`;
    log(`🔔 cadastro novo: ${nome}`);
    if (SECO) { n++; continue; }
    const trava = await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ user_id: DONO_UID, post_id: idAviso(u.id), rede: 'aviso:cadastro', status: 'enviando', resultado: { uid: u.id } }) });
    if (!trava.ok) { log('🔔 trava do aviso não gravou (já avisado ou erro):', trava.status); continue; }
    let status = 'ok', resultado;
    try {
      const e = await fetch('https://api.resend.com/emails', { method: 'POST',
        headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'Postou <naoresponda@postou.app.br>', to: AVISO_PARA, subject: '🆕 Cadastro novo no Postou: ' + nome, html }) });
      resultado = await e.json().catch(() => ({}));
      if (!e.ok) throw new Error('Resend ' + e.status + ' ' + JSON.stringify(resultado).slice(0, 200));
      log('   ✅ e-mail enviado');
    } catch (e) { status = 'erro'; resultado = { erro: e.message }; log('   ❌', e.message); }
    await sb(`publicacoes?user_id=eq.${DONO_UID}&post_id=eq.${idAviso(u.id)}&rede=eq.aviso:cadastro`, { method: 'PATCH', body: JSON.stringify({ status, resultado: { uid: u.id, ...(resultado || {}) } }) });
    n++;
  }
  if (primeiraVez) log('🔔 aviso de cadastro: ' + users.length + ' conta(s) lidas; antigas marcadas como conhecidas');
  return n;
}

async function main() {
  if (!SB_URL || !SB_KEY || !APP_ID || !APP_SECRET) {
    console.log('⏸ Robô ainda não configurado (faltam os segredos SUPABASE_URL, SUPABASE_SERVICE_KEY, META_APP_ID, META_APP_SECRET). Nada a fazer.'); return;
  }
  log(SECO ? '🧪 modo seco (não publica)' : '🤖 robô do Postou acordou');
  try { await avisarCadastros(); } catch (e) { log('⚠️ aviso de cadastro', e.message); }
  const conexoes = await renovarConexoes();
  const contasIG = await conexoesInstagram();
  if (!conexoes.size && !contasIG.size) { log('Ninguém conectou o Facebook/Instagram ainda.'); return; }

  const ids = [...new Set([...conexoes.keys(), ...contasIG.keys()])].map(id => '"' + id + '"').join(',');
  const r = await sb(`organizador?select=user_id,conteudo&user_id=in.(${ids})`);
  if (!r.ok) throw new Error('não consegui ler organizador: ' + r.status);

  const ja = await sb(`publicacoes?select=user_id,post_id,rede,status,resultado&user_id=in.(${ids})`);
  if (!ja.ok || !Array.isArray(ja.body)) throw new Error('não consegui ler publicacoes (' + ja.status + ') — rodada pulada pra não repetir posts');
  const feito = new Set((ja.body || []).map(x => `${x.user_id}|${x.post_id}|${x.rede}`));
  // ids que o próprio robô publicou (o 🪞 espelho não repete o que já saiu pelo Postou)
  const doRobo = new Set((ja.body || []).map(x => x.resultado && x.resultado.id).filter(Boolean).map(String));

  const agora = Date.now();
  let total = 0;
  for (const row of r.body || []) {
    const dados = row.conteudo || {};
    const con = conexoes.get(row.user_id) || { paginas: [] };
    const igsDoUsuario = contasIG.get(row.user_id) || [];
    const fuso = dados.fuso || FUSO_PADRAO;
    // 🔁 o mesmo vídeo/foto vai no story de um perfil só UMA vez no dia
    // (ex.: 4 posts iguais, cada um com "story também em outro perfil" → antes saía 4x no mesmo story)
    const storyDono = new Map();
    for (const q of dados.posts || []) {
      const u = ((midiasDoPost(q)[0] || {}).url) || ''; if (!u) continue;
      const alvos = [];
      if (q.tipo === 'story' || q.virarStory) alvos.push(String(q.clienteId));
      for (const cid of (Array.isArray(q.storyEm) ? q.storyEm : [])) alvos.push(String(cid));
      for (const a of alvos) { const k = a + '|' + u + '|' + (q.data || ''); if (!storyDono.has(k)) storyDono.set(k, q.id); }
    }
    for (const p of dados.posts || []) {
      if (!p.autoPublicar || p.status === 'publicado') continue;
      const quando = horarioDoPost(p.data, p.hora, fuso);
      if (!quando || quando.getTime() > agora || agora - quando.getTime() > JANELA_HORAS * 36e5) continue;
      const cli = (dados.clientes || []).find(c => c.id === p.clienteId) || {};
      // 📱 "post vira story": depois do Instagram, publica a 1ª foto/vídeo também como story
      const redesDoPost = (p.redes || []).filter(x => REDES_AUTO.includes(x));
      // 🧪 reel de TESTE fica em segredo (só quem não segue vê): nada de story dele, nem no próprio perfil nem em outros
      const ehTeste = p.reelTeste === 'auto' || p.reelTeste === 'manual';
      if (!ehTeste && p.virarStory && p.tipo !== 'story' && redesDoPost.includes('instagram')) redesDoPost.push('instagram_story');
      // 📲 "story também em outro perfil": repete a arte nos stories de outros perfis (ex.: @jgpazotto)
      if (!ehTeste) for (const cid of (Array.isArray(p.storyEm) ? p.storyEm : [])) if (String(cid) !== String(p.clienteId)) redesDoPost.push('story:' + cid);
      const urlStory = ((midiasDoPost(p)[0] || {}).url) || '';
      for (const rede of redesDoPost) {
        const chave = `${row.user_id}|${p.id}|${rede}`;
        if (feito.has(chave)) continue;
        const storyOutro = rede.startsWith('story:');
        const cliR = storyOutro ? (dados.clientes || []).find(c => String(c.id) === rede.slice(6)) : cli;
        if (!cliR) continue; // perfil do story extra foi apagado
        if (urlStory && (storyOutro || rede === 'instagram_story' || (p.tipo === 'story' && rede === 'instagram'))) {
          const dono = storyDono.get(String(cliR.id) + '|' + urlStory + '|' + (p.data || ''));
          if (dono !== undefined && String(dono) !== String(p.id)) {
            log(`   ⏭ ${cliR.nome}: esse mesmo vídeo/foto já vai no story dele pelo post ${dono} — não repito`);
            if (!SECO) await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ user_id: row.user_id, post_id: p.id, rede, status: 'pulado', resultado: { repetido: true, mesmoQue: dono } }) });
            feito.add(chave); continue;
          }
        }
        const contaTH = rede === 'threads' ? igsDoUsuario.find(a => a.api === 'threads' && a.ig_id === cliR.thConta) : null;
        if (rede === 'threads' && !contaTH) { continue; } // perfil sem Threads ligado: fica manual
        const contaYT = rede === 'youtube' ? igsDoUsuario.find(a => a.api === 'youtube' && a.ig_id === cliR.ytConta) : null;
        if (rede === 'youtube' && !contaYT) { continue; } // perfil sem YouTube ligado: fica manual
        const contaTT = rede === 'tiktok' ? igsDoUsuario.find(a => a.api === 'tiktok' && a.ig_id === cliR.ttConta) : null;
        if (rede === 'tiktok' && !contaTT) { continue; } // perfil sem TikTok ligado: fica manual
        const pagina = (con.paginas || []).find(pg => pg.id === cliR.metaPageId) || null;
        const contaIG = !pagina && cliR.igConta ? igsDoUsuario.find(a => a.api !== 'threads' && a.api !== 'youtube' && a.api !== 'tiktok' && a.ig_id === cliR.igConta) : null;
        if (!contaYT && !contaTT && storyOutro && !pagina && !contaIG) { log(`   ⏭ ${cliR.nome}: sem Instagram ligado — story extra fica manual`); continue; }
        if (!pagina && contaIG && rede === 'facebook') { log(`   ⏭ ${cliR.nome}: só Instagram (sem Página) — Facebook fica manual`); continue; }
        log(`➡️ ${rede} · "${p.titulo}" (${p.data} ${p.hora || ''}) · ${cliR.nome || '?'}`);
        if (SECO) { total++; continue; }
        if (!p._videosProntos) { p._videosProntos = true; try { await prepararVideos(p, row.user_id); } catch (e) { log('   ⚠️ não consegui converter o vídeo:', e.message); } }
        if ((p.midias || []).some(m => m && Array.isArray(m.partes) && m.partes.length)) { log('   ⏸ vídeo grande ainda não ficou pronto — tento de novo na próxima rodada'); continue; }
        // trava: registra "publicando" antes (unique impede duplicado)
        const trava = await sb('publicacoes', { method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ user_id: row.user_id, post_id: p.id, rede, status: 'publicando' }) });
        if (!trava.ok) { log('   já estava sendo publicado, pulando'); continue; }
        let status = 'ok', resultado;
        try {
          const ehStoryIG = rede === 'instagram_story' || storyOutro || (p.tipo === 'story' && rede === 'instagram');
          const pp = ehStoryIG ? { ...p, tipo: 'story', midias: midiaDoStory(p), _alt: midiasDoPost(p).slice(0, 1) } : p;
          if (ehStoryIG && !contaYT && !contaTT && !contaTH && (contaIG || pagina)) {
            const partes = await partesDoStory(pp.midias[0], row.user_id);
            if (partes.length > 1) {
              const destino = contaIG ? { ig_id: contaIG.ig_id, token: contaIG.token, base: contaIG.api === 'ig' ? GRAPH_IG : '' } : pagina;
              const ids = [];
              for (const [i, pt] of partes.entries()) {
                const r1 = await publicarInstagram({ ...pp, midias: [pt], _alt: [pt] }, destino);
                ids.push(r1.id); log(`   ✅ parte ${i + 1}/${partes.length}`, r1.id);
              }
              resultado = { id: ids[ids.length - 1], story: true, partes: ids };
            }
          }
          if (resultado) {
            // story em partes já publicado acima
          } else if (contaYT) {
            resultado = await publicarYouTube(p, contaYT);
          } else if (contaTT) {
            resultado = await publicarTikTok(p, contaTT);
          } else if (contaTH) {
            resultado = await publicarThreads(pp, contaTH);
            resultado.link = await pegarLink(GRAPH_TH + '/' + resultado.id, 'permalink', contaTH.token);
          } else if (contaIG) {
            const B = contaIG.api === 'ig' ? GRAPH_IG : GRAPH;
            resultado = await publicarInstagram(pp, { ig_id: contaIG.ig_id, token: contaIG.token, base: contaIG.api === 'ig' ? GRAPH_IG : '' });
            if (!resultado.story) resultado.link = await pegarLink(B + '/' + resultado.id, 'permalink', contaIG.token);
          } else {
            if (!pagina) throw new Error('Escolha a página do Facebook para "' + (cliR.nome || 'este perfil') + '" em 🔗 Conexões');
            resultado = rede === 'facebook' ? await publicarFacebook(pp, pagina) : await publicarInstagram(pp, pagina);
            if (!resultado.story) resultado.link = rede === 'facebook'
              ? (await pegarLink(GRAPH + '/' + resultado.id, 'permalink_url', pagina.token)) || ('https://www.facebook.com/' + resultado.id)
              : await pegarLink(GRAPH + '/' + resultado.id, 'permalink', pagina.token);
          }
          log('   ✅ publicado', resultado.id);
        } catch (e) {
          status = 'erro'; resultado = { erro: e.message };
          log('   ❌', e.message);
        }
        if (resultado && resultado.id) doRobo.add(String(resultado.id)); // espelho não repete o que o robô acabou de postar
        await sb(`publicacoes?user_id=eq.${row.user_id}&post_id=eq.${p.id}&rede=eq.${rede}`, {
          method: 'PATCH', body: JSON.stringify({ status, resultado }) });
        total++;
      }
    }
    try { total += await espelhar(row, dados, con, igsDoUsuario, feito, doRobo); } catch (e) { log('⚠️ espelho', e.message); }
  }
  log(`🏁 terminou · ${total} publicação(ões) tratada(s)`);
}

export { horarioDoPost, midiasDoPost, legendaDe, main };
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error('💥', e); process.exit(1); });
}
