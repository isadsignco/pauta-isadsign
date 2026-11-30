/* Entregas isadsign — portal de arquivos para clientes.
   Cloudflare Worker + R2. Uma pasta por cliente, com a identidade visual dele,
   acesso por link + código, e cada arquivo some 30 dias depois de enviado.

   R2 (binding ARQ):
     sys/segredo            chave aleatória para assinar sessões e links (criada sozinha)
     sys/chave-sync.json    par de chaves ECDH; a pública vai para o GitHub (branch dados)
     sys/sync.json          último arquivo de clientes aplicado (hash e data)
     cli/<id>.json          cliente: nome, slug, código, identidade, renovações e
                            info de cada arquivo (legenda, dia de publicação, pasta escolhida depois)
     logo/<id>              logo do cliente
     arq/<id>/<arquivo>     arquivos entregues (metadados: nome, pasta, enviado)
     wm/<id>/<arquivo>      cópia do arquivo com marca d'água (gerada no painel da Isa).
                            Quando a marca d'água do cliente está ligada, o cliente só
                            recebe esta cópia; o original nunca sai do servidor para ele.
*/

const DIA = 86400000;
const VALIDADE_DIAS = 30;
const ALFA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const SYNC_RAW = "https://raw.githubusercontent.com/isadsignco/pauta-isadsign/dados/entregas/clientes.enc.json";
const CORES_DEMANDAS = { pink: "#E9349E", lima: "#9ABC05", amarelo: "#FCDD6C", lilas: "#B49BFF", azul: "#6EC6F0", laranja: "#FF8A3D", agua: "#3FD1B0", coral: "#FF6B6B", rosa: "#F6A9CF", creme: "#F3E8CC", bege: "#ACA492", oliva: "#C9C26B" };

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---------------- utilidades ---------------- */
function json(dados, status = 200, extra = {}) {
  return new Response(JSON.stringify(dados), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
}
function erro(msg, status = 400) { return json({ erro: msg }, status); }
function b64u(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function deB64(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function aleatorio(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
function idNovo(n = 10) { const a = aleatorio(n); let s = ""; for (const x of a) s += "abcdefghijkmnpqrstuvwxyz23456789"[x % 32]; return s; }
function codigoNovo() { const a = aleatorio(8); let s = ""; a.forEach((x, i) => { s += ALFA[x % ALFA.length]; if (i === 3) s += "-"; }); return s; }
function normCodigo(c) { return String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }
function slugDe(nome) {
  const base = String(nome || "cliente").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "cliente";
  return base + "-" + idNovo(5);
}
function hexOk(h) { return /^#[0-9a-fA-F]{6}$/.test(String(h || "")) ? String(h).toUpperCase() : ""; }
function texto(v, max = 120) { return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max); }
async function iguais(a, b) {
  const ha = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(a))));
  const hb = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(b))));
  let d = 0; for (let i = 0; i < ha.length; i++) d |= ha[i] ^ hb[i]; return d === 0;
}

/* ---------------- R2 como banco simples ---------------- */
async function lerJSON(env, chave) { const o = await env.ARQ.get(chave); return o ? o.json() : null; }
async function gravarJSON(env, chave, v) { await env.ARQ.put(chave, JSON.stringify(v), { httpMetadata: { contentType: "application/json" } }); }
async function listarTudo(env, prefixo, extra = {}) {
  const out = []; let cursor;
  do {
    const r = await env.ARQ.list({ prefix: prefixo, cursor, limit: 1000, ...extra });
    out.push(...r.objects); cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return out;
}
async function clientes(env) {
  const objs = await listarTudo(env, "cli/");
  const lista = await Promise.all(objs.map(o => lerJSON(env, o.key)));
  return lista.filter(Boolean);
}
async function cliente(env, id) { return /^[a-z0-9]{6,20}$/.test(id || "") ? lerJSON(env, "cli/" + id + ".json") : null; }
async function salvarCliente(env, c) { c.atualizado = new Date().toISOString(); await gravarJSON(env, "cli/" + c.id + ".json", c); return c; }

/* ---------------- assinaturas ---------------- */
async function segredo(env) {
  if (env.__seg) return env.__seg;
  let o = await env.ARQ.get("sys/segredo");
  let bruto;
  if (o) bruto = new Uint8Array(await o.arrayBuffer());
  else { bruto = aleatorio(32); await env.ARQ.put("sys/segredo", bruto); }
  // a senha da Isa entra na chave: trocar a senha derruba todas as sessões antigas
  const k = await crypto.subtle.importKey("raw", new Uint8Array([...bruto, ...enc.encode(env.ADMIN_SENHA || "")]), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  env.__seg = k; return k;
}
async function assinar(env, txt) { return b64u(await crypto.subtle.sign("HMAC", await segredo(env), enc.encode(txt))); }
async function tokenNovo(env, partes, dias) {
  const corpo = [...partes, String(Date.now() + dias * DIA)].join(".");
  return corpo + "." + await assinar(env, corpo);
}
async function tokenValido(env, tok, tipo) {
  const p = String(tok || "").split(".");
  if (p.length < 3 || p[0] !== tipo) return null;
  const sig = p.pop(), corpo = p.join(".");
  if (!(await iguais(sig, await assinar(env, corpo)))) return null;
  if (+p[p.length - 1] < Date.now()) return null;
  return p;
}
function bearer(req) { const h = req.headers.get("authorization") || ""; return h.startsWith("Bearer ") ? h.slice(7) : ""; }
async function exigeAdmin(env, req) { return !!(await tokenValido(env, bearer(req), "adm")); }
async function linkArquivo(env, cliId, arqId, baixar, adm, horas = 6, comMarca = false) {
  const exp = Date.now() + horas * 3600000;
  const corpo = `f.${cliId}.${arqId}.${exp}${adm ? ".a" : ""}${comMarca ? ".m" : ""}`;
  return `/api/f/${cliId}/${arqId}?e=${exp}&s=${await assinar(env, corpo)}${baixar ? "&d=1" : ""}${adm ? "&a=1" : ""}${comMarca ? "&m=1" : ""}`;
}

/* ---------------- arquivos ---------------- */
function tipoDe(nome, mime) {
  const n = String(nome).toLowerCase(), m = String(mime || "");
  if (m.startsWith("video/") || /\.(mp4|mov|m4v|webm|avi|mkv)$/.test(n)) return "video";
  if (m === "application/pdf" || n.endsWith(".pdf")) return "pdf";
  if (m.startsWith("image/") || /\.(jpe?g|png|gif|webp|heic|svg|avif)$/.test(n)) return "imagem";
  if (/\.(zip|rar|7z)$/.test(n)) return "zip";
  return "outro";
}
/* ---------------- marca d'água ----------------
   Fotos, vídeos e PDFs ganham uma cópia com marca d'água, feita no navegador da Isa
   (o Worker do plano grátis não tem fôlego para processar imagem e vídeo).
   Com a marca ligada, o cliente só recebe essa cópia. Pacotes (.zip) e outros
   tipos não têm como receber marca e continuam como estão. */
function marcaAtiva(c) { return !!(c && c.marca && c.marca.ativo); }
function marcavel(tipo, nome) { return (tipo === "video" || tipo === "pdf" || tipo === "imagem") && !/\.svg$/i.test(String(nome || "")); }
async function copiasComMarca(env, cliId) {
  const objs = await listarTudo(env, "wm/" + cliId + "/", { include: ["customMetadata", "httpMetadata"] });
  const m = new Map();
  for (const o of objs) m.set(o.key.split("/")[2], { tamanho: o.size, nome: (o.customMetadata || {}).nome || "", mime: (o.httpMetadata && o.httpMetadata.contentType) || "" });
  return m;
}
function expiraDe(cli, obj) {
  const md = obj.customMetadata || {};
  const base = cli.renovado && cli.renovado[obj.key.split("/")[2]];
  return base || new Date(+new Date(md.enviado || obj.uploaded) + VALIDADE_DIAS * DIA).toISOString();
}
// adm = links da Isa (não contam como acesso). comMarca = a Isa vendo a pasta como o cliente vê.
async function arquivosDe(env, cli, comLinks, adm, comMarca = false) {
  const objs = await listarTudo(env, "arq/" + cli.id + "/", { include: ["customMetadata", "httpMetadata"] });
  const wm = await copiasComMarca(env, cli.id);
  const aplicar = marcaAtiva(cli) && (!adm || comMarca); // o que este pedido vai receber
  const agora = Date.now();
  const lista = [];
  for (const o of objs) {
    const md = o.customMetadata || {};
    const expira = expiraDe(cli, o);
    if (+new Date(expira) <= agora) continue;
    const id = o.key.split("/")[2];
    const inf = (cli.info && cli.info[id]) || {};
    const item = { id, nome: inf.nome || md.nome || id, pasta: ("pasta" in inf ? inf.pasta : md.pasta) || "", legenda: inf.legenda || "", publicar: inf.publicar || "", tipo: md.tipo || tipoDe(md.nome || "", o.httpMetadata && o.httpMetadata.contentType), mime: (o.httpMetadata && o.httpMetadata.contentType) || "", tamanho: o.size, enviado: md.enviado || new Date(o.uploaded).toISOString(), expira };
    const copia = wm.get(id), podeMarcar = marcavel(item.tipo, item.nome);
    if (adm && !comMarca) { item.marcavel = podeMarcar; item.marcada = !!copia; item.tamanhoMarca = copia ? copia.tamanho : 0; }
    if (aplicar && podeMarcar) {
      if (!copia) { item.preparando = true; lista.push(item); continue; } // sem link até a cópia com marca existir
      item.comMarca = true; item.tamanho = copia.tamanho; if (copia.nome) item.nome = inf.nome ? comExt(inf.nome, extDe(copia.nome)) : copia.nome; if (copia.mime) item.mime = copia.mime;
    }
    if (comLinks) { item.ver = await linkArquivo(env, cli.id, id, false, adm, 6, comMarca); item.baixar = await linkArquivo(env, cli.id, id, true, adm, 6, comMarca); }
    lista.push(item);
  }
  lista.sort((a, b) => (b.enviado > a.enviado ? 1 : -1));
  return lista;
}
// nome escolhido pela Isa depois do envio (fica em cli.info); a extensão é sempre a do arquivo entregue
function extDe(n) { const m = /\.([a-z0-9]{1,5})$/i.exec(String(n || "")); return m ? m[1] : ""; }
function comExt(nome, ext) { return ext ? String(nome).replace(/\.[a-z0-9]{1,5}$/i, "") + "." + ext : String(nome); }
function nomeArquivoSeguro(n) { return texto(n, 180).replace(/[\\/:*?"<>|]/g, "_") || "arquivo"; }

async function servirArquivo(env, req, cliId, arqId, url, ctx) {
  const e = +url.searchParams.get("e"), s = url.searchParams.get("s") || "", adm = !!url.searchParams.get("a"), pedeMarca = !!url.searchParams.get("m");
  if (!e || e < Date.now() || !(await iguais(s, await assinar(env, `f.${cliId}.${arqId}.${e}${adm ? ".a" : ""}${pedeMarca ? ".m" : ""}`)))) return new Response("Link expirado. Atualize a página.", { status: 403 });
  const cli = await cliente(env, cliId);
  if (!cli) return new Response("Não encontrado", { status: 404 });
  let chave = `arq/${cliId}/${arqId}`;
  // vale a marca ligada AGORA (um link antigo não escapa dela)
  if (marcaAtiva(cli) && (!adm || pedeMarca)) {
    const orig = await env.ARQ.head(chave);
    if (!orig) return new Response("Este arquivo não está mais disponível.", { status: 404 });
    if (+new Date(expiraDe(cli, orig)) <= Date.now()) return new Response("Este arquivo expirou.", { status: 410 });
    const md0 = orig.customMetadata || {};
    if (marcavel(md0.tipo || tipoDe(md0.nome || "", orig.httpMetadata && orig.httpMetadata.contentType), md0.nome)) {
      chave = `wm/${cliId}/${arqId}`;
      if (!(await env.ARQ.head(chave))) return new Response("Este arquivo está sendo preparado. Tente de novo em alguns minutos.", { status: 409 });
    }
  }
  const range = req.headers.get("range");
  const obj = await env.ARQ.get(chave, range ? { range: req.headers } : {});
  if (!obj) return new Response("Este arquivo não está mais disponível.", { status: 404 });
  if (chave.startsWith("arq/") && +new Date(expiraDe(cli, obj)) <= Date.now()) return new Response("Este arquivo expirou.", { status: 410 });
  const md = obj.customMetadata || {};
  const novoNome = cli.info && cli.info[arqId] && cli.info[arqId].nome;
  const nome = nomeArquivoSeguro(novoNome ? comExt(novoNome, extDe(md.nome)) : (md.nome || arqId));
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set("etag", obj.httpEtag);
  h.set("accept-ranges", "bytes");
  h.set("cache-control", "private, max-age=3600");
  h.set("x-content-type-options", "nosniff");
  const ascii = nome.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  const disp = url.searchParams.get("d") ? "attachment" : "inline";
  h.set("content-disposition", `${disp}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nome)}`);
  // SVG e HTML nunca rodam como página
  if (/svg|html|xml|javascript/.test(h.get("content-type") || "")) { h.set("content-security-policy", "sandbox"); }
  let status = 200;
  if (range && obj.range) {
    const r = obj.range, ini = r.offset || 0, len = r.length != null ? r.length : obj.size - ini;
    h.set("content-range", `bytes ${ini}-${ini + len - 1}/${obj.size}`);
    h.set("content-length", String(len));
    status = 206;
  } else h.set("content-length", String(obj.size));
  // download do cliente (não conta a Isa, nem o .zip, que é registrado de uma vez só)
  if (url.searchParams.get("d") && !adm && !url.searchParams.get("z") && req.method === "GET" && (!range || /^bytes=0-/.test(range))) {
    const reg = registrar(env, req, cliId, { tipo: "baixou", arq: arqId, nome }, "").catch(e => console.error("log", e));
    if (ctx && ctx.waitUntil) ctx.waitUntil(reg); else await reg;
  }
  return new Response(obj.body, { status, headers: h });
}

/* ---------------- identidade ---------------- */
function identidadePublica(c, extra = {}) {
  const id = c.ident || {};
  return {
    nome: c.nome, slug: c.slug,
    paleta: id.paleta || [], corDemandas: id.cor || "",
    fundo: id.fundo || "", texto: id.texto || "", destaque: id.destaque || "",
    fonteTitulo: id.fonteTitulo || "", fonteTexto: id.fonteTexto || "",
    logo: c.logo ? `/api/logo/${c.id}?v=${encodeURIComponent(c.logo.v || "1")}` : "",
    logoAjuste: c.logo && c.logo.ajuste || null, logoFundo: c.logo && c.logo.fundo || "",
    instagram: c.instagram || "",
    estilo: c.estilo === "apple" ? "apple" : "",
    ...extra
  };
}
/* ---------------- acessos do cliente ---------------- */
function aparelho(ua) {
  ua = String(ua || "");
  const d = /iPad/.test(ua) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? (/Mobile/.test(ua) ? "Celular Android" : "Tablet Android")
    : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Computador Windows" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Computador Linux" : "";
  const n = /Instagram/.test(ua) ? "Instagram" : /WhatsApp/.test(ua) ? "WhatsApp" : /FBAN|FBAV/.test(ua) ? "Facebook" : /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return [d, n].filter(Boolean).join(" · ") || "Aparelho não identificado";
}
async function sessaoDe(tok) { return b64u(await crypto.subtle.digest("SHA-256", enc.encode(String(tok || "")))).slice(0, 10); }
async function ehIsa(env, req) { const t = req.headers.get("x-isa"); return !!(t && await tokenValido(env, t, "adm")); }
async function lerLog(env, cliId) { return (await lerJSON(env, "log/" + cliId + ".json")) || { eventos: [], ultimo: "" }; }
async function registrar(env, req, cliId, evento, sessao) {
  if (await ehIsa(env, req)) return; // a Isa abrindo a pasta do cliente não conta
  const log = await lerLog(env, cliId);
  const agora = new Date().toISOString(), t = Date.now();
  const ult = log.eventos[0];
  // abrir a pasta várias vezes seguidas na mesma sessão vira um acesso só ("ficou até…")
  if (evento.tipo === "abriu" && ult && ult.sessao === sessao && (ult.tipo === "abriu" || ult.tipo === "entrou") && t - +new Date(ult.ate || ult.em) < 30 * 60000) ult.ate = agora;
  // o mesmo arquivo baixado de novo em poucos minutos (o celular às vezes repete o pedido)
  else if (evento.tipo === "baixou" && log.eventos.slice(0, 20).some(x => x.tipo === "baixou" && x.arq === evento.arq && t - +new Date(x.em) < 10 * 60000)) return;
  else log.eventos.unshift({ em: agora, sessao, disp: aparelho(req.headers.get("user-agent")), ...evento });
  log.eventos = log.eventos.slice(0, 300);
  log.ultimo = agora;
  await gravarJSON(env, "log/" + cliId + ".json", log);
}
function eventosPublicos(log) { return (log.eventos || []).map(({ sessao, ...x }) => x); }

function identDoDemandas(d) {
  const pal = (Array.isArray(d.paleta) ? d.paleta : []).map(hexOk).filter(Boolean).slice(0, 12);
  const fontes = Array.isArray(d.fontes) ? d.fontes.filter(f => f && f.nome) : [];
  const tit = fontes.find(f => /t[ií]tulo/i.test(f.uso || "")) || fontes[0];
  const txt = fontes.find(f => /texto/i.test(f.uso || "")) || fontes[1] || tit;
  return {
    paleta: pal, cor: CORES_DEMANDAS[d.cor] || hexOk(d.corHex) || "",
    fonteTitulo: tit ? texto(tit.nome, 60) : "", fonteTexto: txt ? texto(txt.nome, 60) : ""
  };
}
function resumoAdmin(c, arqs, log) {
  return {
    ultimoAcesso: (log && log.ultimo) || "", nAcessos: log ? (log.eventos || []).filter(x => x.tipo !== "baixou").length : 0,
    id: c.id, nome: c.nome, slug: c.slug, codigo: c.codigo, status: c.status || "", origem: c.demId ? "demandas" : "manual",
    maeId: c.maeId || "", foraDemandas: !!c.foraDemandas, manual: !!c.identManual, oculto: !!c.oculto,
    ident: identidadePublica(c), identDemandas: c.identDemandas || null,
    estilo: c.estilo === "apple" ? "apple" : "", marca: marcaAtiva(c),
    arquivos: arqs ? arqs.length : 0, bytes: arqs ? arqs.reduce((s, a) => s + a.tamanho + (a.tamanhoMarca || 0), 0) : 0,
    ultimoEnvio: arqs && arqs[0] ? arqs[0].enviado : "", atualizado: c.atualizado || ""
  };
}
async function novoCliente(env, dados) {
  const todos = await clientes(env);
  let slug; do { slug = slugDe(dados.nome); } while (todos.some(c => c.slug === slug));
  const c = { id: idNovo(10), slug, codigo: codigoNovo(), criado: new Date().toISOString(), renovado: {}, ...dados };
  return salvarCliente(env, c);
}

/* ---------------- sincronização com o Demandas ----------------
   O Claude lê os clientes do painel Demandas, cifra com a chave pública deste portal
   e grava no GitHub (branch dados). Só este Worker tem a chave privada. */
async function chaveSync(env) {
  let k = await lerJSON(env, "sys/chave-sync.json");
  if (!k) {
    const par = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    k = { publica: await crypto.subtle.exportKey("jwk", par.publicKey), privada: await crypto.subtle.exportKey("jwk", par.privateKey), criada: new Date().toISOString() };
    await gravarJSON(env, "sys/chave-sync.json", k);
  }
  return k;
}
async function decifrar(env, env1) {
  const k = await chaveSync(env);
  const priv = await crypto.subtle.importKey("jwk", k.privada, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const epk = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: env1.epk.x, y: env1.epk.y }, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const comum = await crypto.subtle.deriveBits({ name: "ECDH", public: epk }, priv, 256);
  const hk = await crypto.subtle.importKey("raw", comum, "HKDF", false, ["deriveKey"]);
  const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode("entregas-isadsign v1") }, hk, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const claro = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deB64(env1.iv) }, aes, deB64(env1.ct));
  return JSON.parse(dec.decode(claro));
}
async function aplicarSync(env, pacote) {
  const lista = Array.isArray(pacote.clientes) ? pacote.clientes : [];
  const todos = await clientes(env);
  const porDem = {}; todos.forEach(c => { if (c.demId) porDem[c.demId] = c; });
  const vistos = {};
  let novos = 0, atualizados = 0;
  for (const d of lista) {
    const demId = texto(d.demId, 40); if (!demId || !d.nome) continue;
    vistos[demId] = 1;
    let c = porDem[demId];
    const ident = identDoDemandas(d);
    if (!c) { c = await novoCliente(env, { demId, nome: texto(d.nome, 80), ident: { ...ident }, identDemandas: ident }); novos++; }
    else {
      c.nome = texto(d.nome, 80); c.identDemandas = ident;
      if (!c.identManual) c.ident = { ...(c.ident || {}), ...ident };
      delete c.foraDemandas; atualizados++;
    }
    c.status = texto(d.status, 20); c.instagram = texto(d.instagram, 60);
    c.maeDem = texto(d.maeId, 40);
    if (d.logo && d.logo.b64 && !(c.logo && c.logo.manual)) {
      const bytes = deB64(d.logo.b64);
      const hash = b64u(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 12);
      if (!c.logo || c.logo.v !== hash) await env.ARQ.put("logo/" + c.id, bytes, { httpMetadata: { contentType: /^image\/(png|jpeg|webp|gif)$/.test(d.logo.tipo) ? d.logo.tipo : "image/png" } });
      c.logo = { v: hash, ajuste: d.logo.ajuste || null, manual: false };
    }
    await salvarCliente(env, c);
  }
  // submarcas: liga ao id interno da marca-mãe
  const depois = await clientes(env);
  const porDem2 = {}; depois.forEach(c => { if (c.demId) porDem2[c.demId] = c; });
  for (const c of depois) {
    const mae = c.maeDem && porDem2[c.maeDem] ? porDem2[c.maeDem].id : "";
    let mudou = (c.maeId || "") !== mae;
    if (c.demId && !vistos[c.demId] && lista.length && !c.foraDemandas) { c.foraDemandas = true; mudou = true; }
    if (mudou) { c.maeId = mae; await salvarCliente(env, c); }
  }
  return { novos, atualizados, total: lista.length };
}
async function sincronizar(env, forcar) {
  const r = await fetch(SYNC_RAW + "?t=" + Date.now(), { headers: { "user-agent": "entregas-isadsign" }, cf: { cacheTtl: 0 } });
  if (r.status === 404) return { ok: false, msg: "Ainda não há clientes do Demandas no GitHub." };
  if (!r.ok) return { ok: false, msg: "GitHub respondeu " + r.status };
  const txt = await r.text();
  const hash = b64u(await crypto.subtle.digest("SHA-256", enc.encode(txt)));
  const ant = (await lerJSON(env, "sys/sync.json")) || {};
  if (!forcar && ant.hash === hash) return { ok: true, msg: "Nada mudou desde a última sincronização.", em: ant.em, gerado: ant.gerado };
  let pacote;
  try { pacote = await decifrar(env, JSON.parse(txt)); }
  catch (e) { return { ok: false, msg: "Não deu para abrir o arquivo do Demandas (a chave do portal mudou?). O Claude cifra de novo na próxima sincronização." }; }
  const res = await aplicarSync(env, pacote);
  const reg = { hash, em: new Date().toISOString(), gerado: pacote.gerado || "", ...res };
  await gravarJSON(env, "sys/sync.json", reg);
  return { ok: true, msg: `${res.total} clientes lidos do Demandas (${res.novos} novos).`, ...reg };
}

/* ---------------- limpeza diária ---------------- */
async function limpar(env) {
  const todos = await clientes(env);
  const porId = {}; todos.forEach(c => porId[c.id] = c);
  const objs = await listarTudo(env, "arq/", { include: ["customMetadata"] });
  const agora = Date.now(); let apagados = 0, bytes = 0;
  const lote = [];
  for (const o of objs) {
    const cli = porId[o.key.split("/")[1]];
    if (!cli || +new Date(expiraDe(cli, o)) <= agora) { lote.push(o.key); apagados++; bytes += o.size; }
  }
  // cópias com marca d'água cujo original sumiu ou venceu
  const vivosArq = new Set(objs.map(o => o.key.slice(4)).filter(k => lote.indexOf("arq/" + k) < 0));
  for (const o of await listarTudo(env, "wm/")) {
    if (!vivosArq.has(o.key.slice(3))) { lote.push(o.key); bytes += o.size; }
  }
  for (let i = 0; i < lote.length; i += 1000) await env.ARQ.delete(lote.slice(i, i + 1000));
  // renovações de arquivos que já não existem
  for (const c of todos) {
    const vivo = id => objs.some(o => o.key === `arq/${c.id}/${id}` && lote.indexOf(o.key) < 0);
    let mudou = false;
    for (const campo of ["renovado", "info"]) {
      const ids = Object.keys(c[campo] || {}), vivos = ids.filter(vivo);
      if (vivos.length !== ids.length) { const r = {}; vivos.forEach(id => r[id] = c[campo][id]); c[campo] = r; mudou = true; }
    }
    if (mudou) await salvarCliente(env, c);
  }
  // uploads interrompidos ficam como multipart incompleto; o R2 os descarta sozinho em 7 dias
  await gravarJSON(env, "sys/limpeza.json", { em: new Date().toISOString(), apagados, bytes });
  return { apagados, bytes };
}

/* ---------------- rotas ---------------- */
async function api(req, env, url, ctx) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  let r;

  /* público */
  if (p === "/api/sync/chave" && m === "GET") {
    const k = await chaveSync(env);
    return json({ v: 1, alg: "ECDH-P256+HKDF-SHA256+A256GCM", info: "entregas-isadsign v1", jwk: { kty: "EC", crv: "P-256", x: k.publica.x, y: k.publica.y }, criada: k.criada });
  }
  if ((r = p.match(/^\/api\/logo\/([a-z0-9]+)$/)) && m === "GET") {
    const o = await env.ARQ.get("logo/" + r[1]);
    if (!o) return new Response("", { status: 404 });
    const h = new Headers(); o.writeHttpMetadata(h); h.set("cache-control", "public, max-age=86400"); h.set("x-content-type-options", "nosniff");
    return new Response(o.body, { headers: h });
  }
  if ((r = p.match(/^\/api\/f\/([a-z0-9]+)\/([a-z0-9]+)$/)) && (m === "GET" || m === "HEAD")) return servirArquivo(env, req, r[1], r[2], url, ctx);

  /* cliente */
  if ((r = p.match(/^\/api\/c\/ident\/([a-z0-9-]+)$/)) && m === "GET") {
    const c = (await clientes(env)).find(x => x.slug === r[1] && !x.oculto);
    return c ? json(identidadePublica(c)) : erro("Pasta não encontrada", 404);
  }
  if (p === "/api/c/entrar" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    await new Promise(ok => setTimeout(ok, 350));
    const c = (await clientes(env)).find(x => x.slug === String(b.slug || "") && !x.oculto);
    if (!c || !(await iguais(normCodigo(b.codigo), normCodigo(c.codigo)))) return erro("Código não confere. Confira com a Isa.", 401);
    const token = await tokenNovo(env, ["cli", c.id, normCodigo(c.codigo).slice(0, 4)], 30);
    await registrar(env, req, c.id, { tipo: "entrou" }, await sessaoDe(token)).catch(e => console.error("log", e));
    return json({ token });
  }
  if (p === "/api/c/pasta" && m === "GET") {
    const t = await tokenValido(env, bearer(req), "cli");
    if (!t) return erro("Entre com o código", 401);
    const c = await cliente(env, t[1]);
    // trocar o código encerra os acessos antigos
    if (!c || c.oculto || normCodigo(c.codigo).slice(0, 4) !== t[2]) return erro("Entre com o código", 401);
    const isa = await ehIsa(env, req);
    if (!isa) await registrar(env, req, c.id, { tipo: "abriu" }, await sessaoDe(bearer(req))).catch(e => console.error("log", e));
    return json({ ...identidadePublica(c), marca: marcaAtiva(c), arquivos: await arquivosDe(env, c, true, isa, isa), validadeDias: VALIDADE_DIAS });
  }
  if (p === "/api/c/evento" && m === "POST") {
    const t = await tokenValido(env, bearer(req), "cli");
    if (!t) return erro("Entre com o código", 401);
    const b = await req.json().catch(() => ({}));
    if (b.tipo !== "zip") return erro("Evento inválido");
    await registrar(env, req, t[1], { tipo: "zip", n: Math.max(0, Math.min(500, +b.n || 0)) }, await sessaoDe(bearer(req))).catch(e => console.error("log", e));
    return json({ ok: true });
  }

  /* admin */
  if (p === "/api/admin/entrar" && m === "POST") {
    if (!env.ADMIN_SENHA) return erro("A senha do painel ainda não foi configurada (segredo ENTREGAS_SENHA no GitHub).", 503);
    const b = await req.json().catch(() => ({}));
    await new Promise(ok => setTimeout(ok, 400));
    if (!(await iguais(String(b.senha || ""), env.ADMIN_SENHA))) return erro("Senha incorreta", 401);
    return json({ token: await tokenNovo(env, ["adm"], 30) });
  }
  if (!p.startsWith("/api/admin/")) return erro("Rota não encontrada", 404);
  if (!(await exigeAdmin(env, req))) return erro("Entre de novo", 401);

  if (p === "/api/admin/visao" && m === "GET") {
    const todos = await clientes(env);
    const res = [];
    let total = 0;
    for (const c of todos) { const a = await arquivosDe(env, c, false, true); total += a.reduce((s, x) => s + x.tamanho + (x.tamanhoMarca || 0), 0); res.push(resumoAdmin(c, a, await lerLog(env, c.id))); }
    return json({ clientes: res, bytes: total, sync: await lerJSON(env, "sys/sync.json"), limpeza: await lerJSON(env, "sys/limpeza.json"), validadeDias: VALIDADE_DIAS });
  }
  if (p === "/api/admin/sincronizar" && m === "POST") return json(await sincronizar(env, true));
  if (p === "/api/admin/limpar" && m === "POST") return json(await limpar(env));
  if (p === "/api/admin/clientes" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    const nome = texto(b.nome, 80); if (!nome) return erro("Dê um nome para a pasta");
    const c = await novoCliente(env, { nome, identManual: true, ident: { paleta: [], cor: hexOk(b.cor) || "#E9349E" } });
    return json(resumoAdmin(c, []));
  }
  if ((r = p.match(/^\/api\/admin\/clientes\/([a-z0-9]+)(\/[a-z]+)?$/))) {
    const c = await cliente(env, r[1]); if (!c) return erro("Pasta não encontrada", 404);
    const sub = r[2] || "";
    if (!sub && m === "GET") { const a = await arquivosDe(env, c, true, true), log = await lerLog(env, c.id); return json({ ...resumoAdmin(c, a, log), lista: a, acessos: eventosPublicos(log) }); }
    if (!sub && m === "PATCH") {
      const b = await req.json().catch(() => ({}));
      if ("oculto" in b) c.oculto = !!b.oculto;
      if (b.ident) {
        const i = b.ident;
        c.ident = {
          ...(c.ident || {}),
          paleta: Array.isArray(i.paleta) ? i.paleta.map(hexOk).filter(Boolean).slice(0, 12) : (c.ident || {}).paleta || [],
          fundo: hexOk(i.fundo), texto: hexOk(i.texto), destaque: hexOk(i.destaque),
          fonteTitulo: texto(i.fonteTitulo, 60), fonteTexto: texto(i.fonteTexto, 60)
        };
        c.identManual = true;
      }
      if (b.usarDemandas && c.identDemandas) { c.ident = { ...c.identDemandas }; c.identManual = false; }
      if (b.nome && !c.demId) c.nome = texto(b.nome, 80);
      if (b.logoAjuste && c.logo) c.logo.ajuste = { x: +b.logoAjuste.x || 0, y: +b.logoAjuste.y || 0, zoom: Math.min(4, Math.max(.3, +b.logoAjuste.zoom || 1)) };
      if ("logoFundo" in b && c.logo) c.logo.fundo = hexOk(b.logoFundo);
      if ("estilo" in b) c.estilo = b.estilo === "apple" ? "apple" : "";
      if ("marca" in b) c.marca = { ativo: !!b.marca };
      await salvarCliente(env, c);
      return json(resumoAdmin(c, await arquivosDe(env, c, false, true)));
    }
    if (sub === "/codigo" && m === "POST") { c.codigo = codigoNovo(); await salvarCliente(env, c); return json({ codigo: c.codigo }); }
    if (sub === "/logo" && m === "PUT") {
      const tipo = req.headers.get("content-type") || "";
      if (!/^image\/(png|jpeg|webp|gif|svg\+xml)$/.test(tipo)) return erro("Use PNG, JPG, WEBP ou SVG");
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > 3 * 1024 * 1024) return erro("Logo até 3 MB");
      await env.ARQ.put("logo/" + c.id, bytes, { httpMetadata: { contentType: tipo } });
      c.logo = { v: idNovo(6), manual: true, ajuste: null, fundo: (c.logo && c.logo.fundo) || "" };
      await salvarCliente(env, c); return json({ ok: true, logo: identidadePublica(c).logo });
    }
    if (sub === "/logo" && m === "DELETE") { await env.ARQ.delete("logo/" + c.id); delete c.logo; await salvarCliente(env, c); return json({ ok: true }); }
    if (!sub && m === "DELETE") {
      if (c.demId && !c.foraDemandas) return erro("Esta pasta vem do Demandas. Para tirar do painel, use Esconder.");
      const objs = [...await listarTudo(env, "arq/" + c.id + "/"), ...await listarTudo(env, "wm/" + c.id + "/")];
      for (let i = 0; i < objs.length; i += 1000) await env.ARQ.delete(objs.slice(i, i + 1000).map(o => o.key));
      await env.ARQ.delete(["logo/" + c.id, "cli/" + c.id + ".json", "log/" + c.id + ".json"]);
      return json({ ok: true });
    }
    return erro("Rota não encontrada", 404);
  }
  if ((r = p.match(/^\/api\/admin\/arquivos\/([a-z0-9]+)\/([a-z0-9]+)$/))) {
    const c = await cliente(env, r[1]); if (!c) return erro("Pasta não encontrada", 404);
    const chave = `arq/${c.id}/${r[2]}`;
    if (m === "DELETE") { await env.ARQ.delete([chave, `wm/${c.id}/${r[2]}`]); if (c.renovado) delete c.renovado[r[2]]; if (c.info) delete c.info[r[2]]; await salvarCliente(env, c); return json({ ok: true }); }
    // editar depois do envio: legenda, dia da publicação, pasta e cliente
    if (m === "PUT") {
      const b = await req.json().catch(() => ({}));
      const o = await env.ARQ.head(chave); if (!o) return erro("Arquivo não encontrado", 404);
      const id = r[2], inf = { ...((c.info && c.info[id]) || {}) };
      if ("nome" in b) {
        const original = (o.customMetadata && o.customMetadata.nome) || id;
        const bruto = texto(b.nome, 170);
        if (!bruto.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/^[.\s]+/, "").trim()) return erro("Dê um nome para o arquivo");
        const limpo = bruto.replace(/[\\/:*?"<>|]/g, "_").replace(/^[.\s]+/, "");
        const novo = comExt(limpo, extDe(original));
        if (novo === original) delete inf.nome; else inf.nome = novo;
      }
      if ("legenda" in b) inf.legenda = String(b.legenda == null ? "" : b.legenda).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, 2200);
      if ("publicar" in b) inf.publicar = /^\d{4}-\d{2}-\d{2}$/.test(String(b.publicar || "")) ? b.publicar : "";
      if ("pasta" in b) inf.pasta = texto(b.pasta, 60);
      Object.keys(inf).forEach(k => { if (inf[k] === "" && k !== "pasta") delete inf[k]; });
      let destino = c;
      if (b.cliente && b.cliente !== c.id) {
        destino = await cliente(env, b.cliente); if (!destino) return erro("Cliente de destino não encontrado", 404);
        // copia o arquivo (e a cópia com marca d'água) para o outro cliente; o prazo de 30 dias continua o mesmo
        for (const pref of ["arq", "wm"]) {
          const obj = await env.ARQ.get(`${pref}/${c.id}/${id}`); if (!obj) continue;
          const corpo = typeof FixedLengthStream === "function" ? (() => { const f = new FixedLengthStream(obj.size); obj.body.pipeTo(f.writable); return f.readable; })() : obj.body;
          await env.ARQ.put(`${pref}/${destino.id}/${id}`, corpo, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
        }
        if (c.renovado && c.renovado[id]) { destino.renovado = destino.renovado || {}; destino.renovado[id] = c.renovado[id]; delete c.renovado[id]; }
        if (c.info) delete c.info[id];
      }
      destino.info = destino.info || {};
      if (Object.keys(inf).length) destino.info[id] = inf; else delete destino.info[id];
      await salvarCliente(env, destino);
      if (destino !== c) { await salvarCliente(env, c); await env.ARQ.delete([chave, `wm/${c.id}/${id}`]); }
      return json({ ok: true, cliente: destino.id });
    }
    if (m === "PATCH") {
      const o = await env.ARQ.head(chave); if (!o) return erro("Arquivo não encontrado", 404);
      c.renovado = c.renovado || {};
      c.renovado[r[2]] = new Date(Date.now() + VALIDADE_DIAS * DIA).toISOString();
      await salvarCliente(env, c); return json({ expira: c.renovado[r[2]] });
    }
  }

  /* envio em partes (aceita reels grandes: cada parte passa pelo Worker abaixo do limite de 100 MB) */
  if (p === "/api/admin/envio/inicio" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    const c = await cliente(env, b.cliente); if (!c) return erro("Pasta não encontrada", 404);
    const nome = nomeArquivoSeguro(b.nome);
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(b.tipo || "") ? b.tipo : "application/octet-stream";
    if (b.marcaDe) { // cópia com marca d'água de um arquivo que já existe
      if (!/^[a-z0-9]+$/.test(b.marcaDe)) return erro("Arquivo inválido");
      const orig = await env.ARQ.head(`arq/${c.id}/${b.marcaDe}`); if (!orig) return erro("Arquivo não encontrado", 404);
      const up = await env.ARQ.createMultipartUpload(`wm/${c.id}/${b.marcaDe}`, {
        httpMetadata: { contentType: mime },
        customMetadata: { nome, de: b.marcaDe, feita: new Date().toISOString() }
      });
      return json({ arquivo: b.marcaDe, envio: up.uploadId, marca: true });
    }
    const arqId = idNovo(12);
    const up = await env.ARQ.createMultipartUpload(`arq/${c.id}/${arqId}`, {
      httpMetadata: { contentType: mime },
      customMetadata: { nome, pasta: texto(b.pasta, 60), tipo: tipoDe(nome, mime), enviado: new Date().toISOString() }
    });
    return json({ arquivo: arqId, envio: up.uploadId });
  }
  if (p === "/api/admin/envio/parte" && m === "PUT") {
    const cli = url.searchParams.get("cliente"), arq = url.searchParams.get("arquivo"), envio = url.searchParams.get("envio"), n = +url.searchParams.get("n");
    if (!/^[a-z0-9]+$/.test(cli || "") || !/^[a-z0-9]+$/.test(arq || "") || !envio || !(n >= 1 && n <= 10000)) return erro("Parte inválida");
    const up = env.ARQ.resumeMultipartUpload(`${url.searchParams.get("marca") ? "wm" : "arq"}/${cli}/${arq}`, envio);
    const parte = await up.uploadPart(n, req.body);
    return json({ n: parte.partNumber, etag: parte.etag });
  }
  if (p === "/api/admin/envio/fim" && m === "POST") {
    const b = await req.json().catch(() => ({}));
    if (!/^[a-z0-9]+$/.test(b.cliente || "") || !/^[a-z0-9]+$/.test(b.arquivo || "")) return erro("Envio inválido");
    const up = env.ARQ.resumeMultipartUpload(`${b.marca ? "wm" : "arq"}/${b.cliente}/${b.arquivo}`, b.envio);
    if (b.cancelar) { await up.abort(); return json({ ok: true }); }
    const partes = (b.partes || []).map(x => ({ partNumber: +x.n, etag: String(x.etag) })).sort((a, z) => a.partNumber - z.partNumber);
    const o = await up.complete(partes);
    return json({ ok: true, tamanho: o.size });
  }
  return erro("Rota não encontrada", 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return await api(req, env, url, ctx);
      // páginas
      if (url.pathname === "/painel" || url.pathname === "/painel/") return env.ASSETS.fetch(new Request(new URL("/painel.html", url), req));
      if (/^\/p\/[a-z0-9-]+\/?$/.test(url.pathname)) return env.ASSETS.fetch(new Request(new URL("/pasta.html", url), req));
      return env.ASSETS.fetch(req);
    } catch (e) {
      console.error(e && e.stack || e);
      return url.pathname.startsWith("/api/") ? erro("Algo deu errado aqui. Tente de novo.", 500) : new Response("Erro", { status: 500 });
    }
  },
  async scheduled(evento, env, ctx) {
    ctx.waitUntil((async () => {
      try { await limpar(env); } catch (e) { console.error("limpeza", e); }
      try { await sincronizar(env, false); } catch (e) { console.error("sync", e); }
    })());
  }
};

export const _teste = { aplicarSync, sincronizar, limpar, decifrar, chaveSync, identDoDemandas };
