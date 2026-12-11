// =====================================================================
// POSTOU · Robô de AVISOS — "A Joy te chama" (notificação no celular)
// 1x por dia de manhã: pra cada pessoa que ligou os avisos (dados.push),
// manda um recadinho: posts de hoje, aniversários e saudade (3+ dias sem abrir).
// Precisa dos segredos VAPID_PUBLIC e VAPID_PRIVATE (a Joice coloca no GitHub).
// Roda pelo GitHub Actions (.github/workflows/avisos.yml)
// =====================================================================
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const PUB = process.env.VAPID_PUBLIC || '', PRIV = process.env.VAPID_PRIVATE || '';
const TESTE = process.env.SO_TESTE === '1';
const log = (...a) => console.log(new Date().toISOString(), ...a);
function sbHeaders(extra = {}) { const h = { apikey: SB_KEY, 'Content-Type': 'application/json', ...extra }; if (SB_KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + SB_KEY; return h; }
async function sb(path) { const r = await fetch(SB_URL + '/rest/v1/' + path, { headers: sbHeaders() }); if (!r.ok) throw new Error('supabase ' + r.status + ' ' + await r.text()); return r.json(); }

export function hojeTexas(d = new Date(), tz) { let z = tz || 'America/Chicago'; try { new Intl.DateTimeFormat('en-CA', { timeZone: z }); } catch { z = 'America/Chicago'; } return new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
export function montarRecado(dados, atualizado, hoje) {
  const md = hoje.slice(5), partes = [];
  const posts = (dados.posts || []).filter(p => p && p.data === hoje && p.status !== 'publicado' && p.status !== 'cancelado');
  if (posts.length) partes.push(posts.length === 1 ? '📸 1 post sai hoje' : `📸 ${posts.length} posts saem hoje`);
  const niver = [];
  (dados.clientes || []).forEach(c => { if (c && !c.arquivado && c.aniversario && String(c.aniversario).slice(5) === md) niver.push(c.nome); });
  (dados.aniversarios || []).forEach(a => { if (a && a.md === md && a.tipo === 'niver') niver.push(a.nome); });
  if (niver.length) partes.push('🎂 ' + (niver.length === 1 ? niver[0] + ' faz aniversário' : niver.slice(0, 2).join(' e ') + (niver.length > 2 ? ` +${niver.length - 2}` : '') + ' fazem aniversário'));
  const dias = atualizado ? Math.floor((Date.now() - new Date(atualizado).getTime()) / 864e5) : 0;
  if (!partes.length && dias >= 3) partes.push(`Faz ${dias} dias que a gente não se vê… bora postar 1 coisinha hoje? 💜`);
  if (!partes.length) return null;
  return { title: 'Bom dia! ✈️ Recado da Joy', body: partes.join(' · '), url: './', tag: 'joy-' + hoje };
}

if (process.argv[1] && process.argv[1].endsWith('avisos.mjs')) {
  if (!PUB || !PRIV) { log('⏭ sem as chaves VAPID ainda — nada a fazer'); process.exit(0); }
  const webpush = (await import('web-push')).default;
  webpush.setVapidDetails('mailto:contato@postou.app.br', PUB, PRIV);
  const linhas = await sb('organizador?select=user_id,conteudo,atualizado');
  let enviados = 0, pulados = 0, mortos = 0;
  for (const l of linhas) {
    const d = l.conteudo || {}; const subs = Array.isArray(d.push) ? d.push.filter(s => s && s.endpoint) : [];
    if (!subs.length || d.avisosDesligados) { pulados++; continue; }
    const recado = TESTE ? { title: '🔔 Teste da Joy', body: 'Se você está lendo isso, os avisos do Postou funcionam! 💜', url: './', tag: 'joy-teste' } : montarRecado(d, l.atualizado, hojeTexas(new Date(), d.fuso));
    if (!recado) { pulados++; continue; }
    for (const s of subs) {
      try { await webpush.sendNotification(s, JSON.stringify(recado), { TTL: 6 * 3600 }); enviados++; }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) mortos++; log('⚠️ aviso não entregue', e.statusCode || '', String(e.body || e.message).slice(0, 120)); }
    }
  }
  log(`🔔 avisos: ${enviados} enviados · ${pulados} sem aviso hoje · ${mortos} aparelhos desligados`);
}
