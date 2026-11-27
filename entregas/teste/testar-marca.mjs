// node entregas/teste/testar-marca.mjs
// Testa a estética Apple Style e a marca d'água por cliente (sem precisar dos clientes do Demandas).
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/worker.js";
import { r2Falso, assetsFalsos } from "./r2-falso.mjs";

const aqui = path.dirname(fileURLToPath(import.meta.url));
const env = { ARQ: r2Falso(), ASSETS: assetsFalsos(path.join(aqui, "..", "public")), ADMIN_SENHA: "senha-teste-123" };
const ctx = { waitUntil() {} };
const B = "https://entregas.exemplo.workers.dev";
let ok = 0; const passo = t => { ok++; console.log("✓", t); };

async function chamar(metodo, rota, { corpo, token, headers = {} } = {}) {
  const h = { ...headers }; if (token) h.authorization = "Bearer " + token;
  let body = corpo;
  if (corpo && !(corpo instanceof Uint8Array) && typeof corpo !== "string") { body = JSON.stringify(corpo); h["content-type"] = "application/json"; }
  return worker.fetch(new Request(B + rota, { method: metodo, headers: h, body, duplex: "half" }), env, ctx);
}
async function j(m, r, o) { const res = await chamar(m, r, o); const t = await res.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { s: res.status, d }; }
async function enviar(adm, cli, nome, tipo, bytes, extra = {}) {
  const ini = await j("POST", "/api/admin/envio/inicio", { token: adm, corpo: { cliente: cli, nome, tipo, ...extra } });
  assert.equal(ini.s, 200, JSON.stringify(ini.d));
  const q = `cliente=${cli}&arquivo=${ini.d.arquivo}&envio=${ini.d.envio}&n=1${ini.d.marca ? "&marca=1" : ""}`;
  const p = await j("PUT", "/api/admin/envio/parte?" + q, { token: adm, corpo: bytes });
  const fim = await j("POST", "/api/admin/envio/fim", { token: adm, corpo: { cliente: cli, arquivo: ini.d.arquivo, envio: ini.d.envio, partes: [p.d], marca: !!ini.d.marca } });
  assert.equal(fim.s, 200);
  return ini.d.arquivo;
}
const txt = s => new TextEncoder().encode(s);

const adm = (await j("POST", "/api/admin/entrar", { corpo: { senha: "senha-teste-123" } })).d.token;
const c = (await j("POST", "/api/admin/clientes", { token: adm, corpo: { nome: "Café Teste" } })).d;
const foto = await enviar(adm, c.id, "post.png", "image/png", txt("FOTO-ORIGINAL"), { pasta: "Feed" });
const video = await enviar(adm, c.id, "reels.mov", "video/quicktime", txt("VIDEO-ORIGINAL"), { pasta: "Reels" });
const pacote = await enviar(adm, c.id, "fontes.zip", "application/zip", txt("ZIP-ORIGINAL"));

// estilo
let id = await j("GET", "/api/c/ident/" + c.slug);
assert.equal(id.d.estilo, "");
await j("PATCH", "/api/admin/clientes/" + c.id, { token: adm, corpo: { estilo: "apple" } });
id = await j("GET", "/api/c/ident/" + c.slug);
assert.equal(id.d.estilo, "apple");
await j("PATCH", "/api/admin/clientes/" + c.id, { token: adm, corpo: { estilo: "qualquer-coisa" } });
assert.equal((await j("GET", "/api/c/ident/" + c.slug)).d.estilo, "");
await j("PATCH", "/api/admin/clientes/" + c.id, { token: adm, corpo: { estilo: "apple" } });
passo("estética Apple Style liga e desliga por cliente (e só aceita valores conhecidos)");

// cliente entra
const det = (await j("GET", "/api/admin/clientes/" + c.id, { token: adm })).d;
const tokCli = (await j("POST", "/api/c/entrar", { corpo: { slug: c.slug, codigo: det.codigo } })).d.token;
const pasta = async () => (await j("GET", "/api/c/pasta", { token: tokCli })).d;
const baixar = async (u) => { const r = await chamar("GET", u); return { s: r.status, t: await r.text(), cd: r.headers.get("content-disposition") }; };

let p = await pasta();
assert.equal(p.marca, false);
const fotoSem = p.arquivos.find(a => a.id === foto);
assert.equal((await baixar(fotoSem.baixar)).t, "FOTO-ORIGINAL");
passo("marca desligada: cliente baixa o original");

// liga a marca: sem cópia pronta, o cliente não recebe link nem consegue baixar com link antigo
await j("PATCH", "/api/admin/clientes/" + c.id, { token: adm, corpo: { marca: true } });
p = await pasta();
assert.equal(p.marca, true);
const fp = p.arquivos.find(a => a.id === foto);
assert.equal(fp.preparando, true); assert.ok(!fp.baixar && !fp.ver);
const zipItem = p.arquivos.find(a => a.id === pacote);
assert.ok(!zipItem.preparando && zipItem.baixar, ".zip não recebe marca e continua baixando");
assert.equal((await baixar(fotoSem.baixar)).s, 409, "link antigo não pode entregar o original");
passo("marca ligada sem cópia pronta: arquivo aparece como 'preparando' e o link antigo não entrega o original");

// painel vê o que falta marcar
let adet = (await j("GET", "/api/admin/clientes/" + c.id, { token: adm })).d;
assert.equal(adet.marca, true);
const pf = adet.lista.find(a => a.id === foto);
assert.equal(pf.marcavel, true); assert.equal(pf.marcada, false);
assert.equal(adet.lista.find(a => a.id === pacote).marcavel, false);
passo("painel sabe quais arquivos ainda precisam da cópia com marca");

// painel envia as cópias com marca
await enviar(adm, c.id, "post.png", "image/png", txt("FOTO-COM-MARCA"), { marcaDe: foto });
await enviar(adm, c.id, "reels.mp4", "video/mp4", txt("VIDEO-COM-MARCA!!"), { marcaDe: video });
adet = (await j("GET", "/api/admin/clientes/" + c.id, { token: adm })).d;
assert.equal(adet.lista.length, 3, "a cópia não vira arquivo novo na lista");
assert.equal(adet.lista.find(a => a.id === foto).marcada, true);
assert.equal((await baixar(adet.lista.find(a => a.id === foto).baixar)).t, "FOTO-ORIGINAL", "a Isa continua baixando o original");
p = await pasta();
const fm = p.arquivos.find(a => a.id === foto), vm = p.arquivos.find(a => a.id === video);
assert.equal((await baixar(fm.baixar)).t, "FOTO-COM-MARCA");
assert.equal((await baixar(fm.ver)).t, "FOTO-COM-MARCA", "a prévia também é a versão com marca");
const bv = await baixar(vm.baixar);
assert.equal(bv.t, "VIDEO-COM-MARCA!!"); assert.match(bv.cd, /reels\.mp4/);
assert.equal(vm.nome, "reels.mp4"); assert.equal(vm.tamanho, 17);
assert.equal((await baixar(fotoSem.baixar)).t, "FOTO-COM-MARCA", "link emitido antes de ligar a marca agora entrega a cópia");
passo("marca ligada: cliente vê e baixa só a cópia com marca (nome .mp4 do vídeo convertido)");

// Isa vendo como cliente
const ver = (await j("GET", "/api/c/pasta", { token: tokCli, headers: { "x-isa": adm } })).d;
assert.equal((await baixar(ver.arquivos.find(a => a.id === foto).baixar)).t, "FOTO-COM-MARCA");
passo("'Ver como o cliente' mostra a versão com marca");

// desliga: volta ao original
await j("PATCH", "/api/admin/clientes/" + c.id, { token: adm, corpo: { marca: false } });
p = await pasta();
assert.equal((await baixar(p.arquivos.find(a => a.id === foto).baixar)).t, "FOTO-ORIGINAL");
passo("desligar a marca devolve o original na hora, sem apagar a cópia");

// apagar arquivo apaga a cópia; limpeza remove cópias órfãs
await j("DELETE", `/api/admin/arquivos/${c.id}/${foto}`, { token: adm });
assert.ok(!env.ARQ._mapa.has(`wm/${c.id}/${foto}`));
env.ARQ._mapa.delete(`arq/${c.id}/${video}`); // original sumiu por fora
await j("POST", "/api/admin/limpar", { token: adm });
assert.ok(!env.ARQ._mapa.has(`wm/${c.id}/${video}`));
passo("apagar o arquivo e a limpeza levam a cópia com marca junto");

// segurança: cliente não consegue mexer nas cópias
assert.equal((await j("POST", "/api/admin/envio/inicio", { token: tokCli, corpo: { cliente: c.id, nome: "x.png", tipo: "image/png", marcaDe: pacote } })).s, 401);
assert.equal((await j("PATCH", "/api/admin/clientes/" + c.id, { token: tokCli, corpo: { marca: false } })).s, 401);
passo("só o painel liga/desliga a marca e envia cópias");

console.log(`\n${ok} verificações ok`);
