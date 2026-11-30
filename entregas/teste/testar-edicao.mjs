// node entregas/teste/testar-edicao.mjs
// Testa a edição de cada arquivo depois do envio: legenda, dia da publicação, pasta e cliente.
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
async function chamar(m, rota, { corpo, token, headers = {} } = {}) {
  const h = { ...headers }; if (token) h.authorization = "Bearer " + token;
  let body = corpo; if (corpo && !(corpo instanceof Uint8Array)) { body = JSON.stringify(corpo); h["content-type"] = "application/json"; }
  return worker.fetch(new Request(B + rota, { method: m, headers: h, body, duplex: "half" }), env, ctx);
}
async function j(m, r, o) { const res = await chamar(m, r, o); const t = await res.text(); let d; try { d = JSON.parse(t); } catch { d = t; } return { s: res.status, d }; }
async function enviar(adm, cli, nome, tipo, texto, extra = {}) {
  const ini = (await j("POST", "/api/admin/envio/inicio", { token: adm, corpo: { cliente: cli, nome, tipo, ...extra } })).d;
  const q = `cliente=${cli}&arquivo=${ini.arquivo}&envio=${ini.envio}&n=1${ini.marca ? "&marca=1" : ""}`;
  const p = (await j("PUT", "/api/admin/envio/parte?" + q, { token: adm, corpo: new TextEncoder().encode(texto) })).d;
  await j("POST", "/api/admin/envio/fim", { token: adm, corpo: { cliente: cli, arquivo: ini.arquivo, envio: ini.envio, partes: [p], marca: !!ini.marca } });
  return ini.arquivo;
}
const adm = (await j("POST", "/api/admin/entrar", { corpo: { senha: "senha-teste-123" } })).d.token;
const ana = (await j("POST", "/api/admin/clientes", { token: adm, corpo: { nome: "Ana Doces" } })).d;
const beto = (await j("POST", "/api/admin/clientes", { token: adm, corpo: { nome: "Beto Café" } })).d;
const a1 = await enviar(adm, ana.id, "post1.png", "image/png", "P1", { pasta: "Novembro" });
const a2 = await enviar(adm, ana.id, "post2.png", "image/png", "P2", { pasta: "Novembro" });
const a3 = await enviar(adm, ana.id, "reels.mp4", "video/mp4", "R1");
const lista = async c => (await j("GET", "/api/admin/clientes/" + c, { token: adm })).d.lista;
const doCliente = async (c) => { const det = (await j("GET", "/api/admin/clientes/" + c.id, { token: adm })).d; const t = (await j("POST", "/api/c/entrar", { corpo: { slug: c.slug, codigo: det.codigo } })).d.token; return (await j("GET", "/api/c/pasta", { token: t })).d.arquivos; };

// legenda e data
const leg = "Natal chegando 🎄\nPeça já o seu panetone!\n\n#doces #natal";
let r = await j("PUT", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm, corpo: { legenda: leg, publicar: "2026-12-12" } });
assert.equal(r.s, 200);
let x = (await lista(ana.id)).find(a => a.id === a1);
assert.equal(x.legenda, leg); assert.equal(x.publicar, "2026-12-12");
const vistoCliente = (await doCliente(ana)).find(a => a.id === a1);
assert.equal(vistoCliente.legenda, leg); assert.equal(vistoCliente.publicar, "2026-12-12");
passo("legenda (com quebras de linha e emoji) e dia da publicação salvam e aparecem para o cliente");
await j("PUT", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm, corpo: { publicar: "12/12/2026" } });
assert.equal((await lista(ana.id)).find(a => a.id === a1).publicar, "", "data em formato errado é ignorada");
await j("PUT", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm, corpo: { publicar: "2026-12-12", legenda: "x".repeat(5000) } });
assert.equal((await lista(ana.id)).find(a => a.id === a1).legenda.length, 2200, "legenda limitada a 2200 (limite do Instagram)");
await j("PUT", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm, corpo: { legenda: leg } });
passo("data inválida não entra; legenda limitada a 2.200 caracteres");

// pasta: o reels (sem pasta) entra na subpasta que já tinha arquivos
await j("PUT", `/api/admin/arquivos/${ana.id}/${a3}`, { token: adm, corpo: { pasta: "Novembro" } });
assert.deepEqual((await lista(ana.id)).filter(a => a.pasta === "Novembro").map(a => a.id).sort(), [a1, a2, a3].sort());
await j("PUT", `/api/admin/arquivos/${ana.id}/${a3}`, { token: adm, corpo: { pasta: "" } });
assert.equal((await lista(ana.id)).find(a => a.id === a3).pasta, "", "dá para tirar da pasta");
await j("PUT", `/api/admin/arquivos/${ana.id}/${a3}`, { token: adm, corpo: { pasta: "Novembro" } });
const novo = await enviar(adm, ana.id, "post3.png", "image/png", "P3", { pasta: "Novembro" });
assert.equal((await lista(ana.id)).filter(a => a.pasta === "Novembro").length, 4);
passo("arquivo antigo muda para uma subpasta que já tinha arquivos, e envio novo entra nela também");

// cliente: passa o post1 (com legenda, data, renovação e cópia com marca) para o Beto
await j("PATCH", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm }); // renovado
await j("PATCH", "/api/admin/clientes/" + ana.id, { token: adm, corpo: { marca: true } });
await enviar(adm, ana.id, "post1.png", "image/png", "P1-MARCA", { marcaDe: a1 });
const expAntes = (await lista(ana.id)).find(a => a.id === a1).expira;
r = await j("PUT", `/api/admin/arquivos/${ana.id}/${a1}`, { token: adm, corpo: { cliente: beto.id, pasta: "Feed" } });
assert.equal(r.s, 200); assert.equal(r.d.cliente, beto.id);
assert.ok(!(await lista(ana.id)).some(a => a.id === a1), "saiu da pasta da Ana");
x = (await lista(beto.id)).find(a => a.id === a1);
assert.ok(x, "entrou na pasta do Beto");
assert.equal(x.legenda, leg); assert.equal(x.publicar, "2026-12-12"); assert.equal(x.pasta, "Feed"); assert.equal(x.expira, expAntes);
assert.ok(env.ARQ._mapa.has(`wm/${beto.id}/${a1}`) && !env.ARQ._mapa.has(`wm/${ana.id}/${a1}`), "cópia com marca vai junto");
assert.ok(!env.ARQ._mapa.has(`arq/${ana.id}/${a1}`));
const doBeto = await doCliente(beto);
const baixa = await chamar("GET", doBeto.find(a => a.id === a1).baixar);
assert.equal(await baixa.text(), "P1", "Beto (sem marca ligada) baixa o original");
assert.ok(!(await doCliente(ana)).some(a => a.id === a1), "Ana não vê mais o arquivo");
passo("passar para outro cliente leva legenda, data, prazo e cópia com marca; o cliente antigo perde o acesso");

// renomear: o nome novo aparece no painel, para o cliente e no download; a extensão é sempre a do arquivo
await j("PATCH", "/api/admin/clientes/" + ana.id, { token: adm, corpo: { marca: false } });
r = await j("PUT", `/api/admin/arquivos/${ana.id}/${a3}`, { token: adm, corpo: { nome: "Reels Natal 2.0 - final.mp4" } });
assert.equal(r.s, 200);
assert.equal((await lista(ana.id)).find(a => a.id === a3).nome, "Reels Natal 2.0 - final.mp4");
await j("PUT", `/api/admin/arquivos/${ana.id}/${a2}`, { token: adm, corpo: { nome: "Carrossel/capa: dezembro.jpg" } });
assert.equal((await lista(ana.id)).find(a => a.id === a2).nome, "Carrossel_capa_ dezembro.png", "barra e dois-pontos viram _ e a extensão volta a ser .png");
const vistoAna = (await doCliente(ana)).find(a => a.id === a2);
assert.equal(vistoAna.nome, "Carrossel_capa_ dezembro.png");
const cd = (await chamar("GET", vistoAna.baixar)).headers.get("content-disposition");
assert.match(cd, /Carrossel_capa_%20dezembro\.png/);
assert.equal((await j("PUT", `/api/admin/arquivos/${ana.id}/${a2}`, { token: adm, corpo: { nome: "   .png" } })).s, 400, "nome vazio não pode");
// com marca d'água ligada, o vídeo convertido para .mp4 sai com o nome novo
await j("PATCH", "/api/admin/clientes/" + ana.id, { token: adm, corpo: { marca: true } });
await enviar(adm, ana.id, "reels.mp4", "video/mp4", "R1-MARCA", { marcaDe: a3 });
const vm = (await doCliente(ana)).find(a => a.id === a3);
assert.equal(vm.nome, "Reels Natal 2.0 - final.mp4");
assert.match((await chamar("GET", vm.baixar)).headers.get("content-disposition"), /Reels%20Natal%202\.0%20-%20final\.mp4/);
// voltar ao nome original limpa o apelido
await j("PUT", `/api/admin/arquivos/${ana.id}/${a2}`, { token: adm, corpo: { nome: "post2.png" } });
const cliAna0 = JSON.parse(await (await env.ARQ.get(`cli/${ana.id}.json`)).text());
assert.ok(!cliAna0.info[a2] || !cliAna0.info[a2].nome);
passo("renomear muda o nome no painel, na página do cliente e no arquivo baixado (inclusive a versão com marca)");

// erros e segurança
assert.equal((await j("PUT", `/api/admin/arquivos/${ana.id}/${a2}`, { token: adm, corpo: { cliente: "naoexiste12" } })).s, 404);
assert.ok((await lista(ana.id)).some(a => a.id === a2), "cliente inexistente não move nada");
assert.equal((await j("PUT", `/api/admin/arquivos/${ana.id}/naoexiste12`, { token: adm, corpo: { legenda: "x" } })).s, 404);
const tokCli = (await j("POST", "/api/c/entrar", { corpo: { slug: ana.slug, codigo: (await j("GET", "/api/admin/clientes/" + ana.id, { token: adm })).d.codigo } })).d.token;
assert.equal((await j("PUT", `/api/admin/arquivos/${ana.id}/${a2}`, { token: tokCli, corpo: { legenda: "hack" } })).s, 401);
passo("só o painel edita; cliente ou arquivo inexistente não estraga nada");

// apagar e limpeza tiram a info junto
await j("PUT", `/api/admin/arquivos/${ana.id}/${novo}`, { token: adm, corpo: { legenda: "tchau" } });
await j("DELETE", `/api/admin/arquivos/${ana.id}/${novo}`, { token: adm });
const cliAna = JSON.parse(await (await env.ARQ.get(`cli/${ana.id}.json`)).text());
assert.ok(!cliAna.info[novo]);
passo("apagar o arquivo apaga a legenda junto");
console.log(`\n${ok} verificações ok`);
