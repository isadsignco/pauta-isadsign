// Servidor local sem os clientes do Demandas: node entregas/teste/servidor-simples.mjs [porta]
// Cria uma pasta avulsa "Café Teste" (senha do painel: teste) e grava o link/código em teste/.local.json
import http from "node:http";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/worker.js";
import { r2Falso, assetsFalsos } from "./r2-falso.mjs";

const aqui = path.dirname(fileURLToPath(import.meta.url));
const porta = process.argv[2] || "8790", B = "http://localhost:" + porta;
const env = { ARQ: r2Falso(), ASSETS: assetsFalsos(path.join(aqui, "..", "public")), ADMIN_SENHA: "teste" };
const ctx = { waitUntil() {} };
globalThis.fetch = (f => async (u, o) => String(u).startsWith("https://raw.githubusercontent.com/") ? new Response("", { status: 404 }) : f(u, o))(globalThis.fetch);
const chama = async (m, rota, corpo, tok) => (await worker.fetch(new Request(B + rota, { method: m, headers: { "content-type": "application/json", ...(tok ? { authorization: "Bearer " + tok } : {}) }, body: corpo ? JSON.stringify(corpo) : undefined }), env, ctx)).json();
const tok = (await chama("POST", "/api/admin/entrar", { senha: "teste" })).token;
const c = await chama("POST", "/api/admin/clientes", { nome: "Café Teste", cor: "#B5654A" }, tok);
await chama("PATCH", "/api/admin/clientes/" + c.id, { ident: { paleta: ["#B5654A", "#F4EDE4", "#2B211C"], fonteTitulo: "Playfair Display", fonteTexto: "Inter" } }, tok);
writeFileSync(path.join(aqui, ".local.json"), JSON.stringify({ B, id: c.id, slug: c.slug, codigo: c.codigo, tok }));
http.createServer(async (req, res) => {
  const chunks = []; for await (const x of req) chunks.push(x);
  const r = await worker.fetch(new Request(B + req.url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), duplex: "half" }), env, ctx);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(+porta, () => console.log("pronto em " + B + "/painel"));
