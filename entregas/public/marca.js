/* Marca d'água das entregas — roda no navegador da Isa (painel).
   Gera uma CÓPIA do arquivo com "@isadsign.co" repetido na diagonal:
     - fotos: desenha por cima no próprio navegador (canvas), mesmo formato
     - PDFs:  escreve a marca em todas as páginas (pdf-lib, em /vendor)
     - vídeos: regrava com a marca por cima (ffmpeg.wasm). O ffmpeg (~30 MB) é baixado
              uma vez do jsDelivr e fica no cache do navegador. Saída sempre .mp4.
   O original nunca é alterado: o servidor guarda as duas versões e entrega a cópia
   ao cliente só enquanto a marca d'água daquela pasta estiver ligada. */
(function (g) {
  var TEXTO = "@isadsign.co";
  var FFMPEG_CORE = ["https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm", "https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm"];

  function tipoDe(nome, mime) {
    var n = String(nome).toLowerCase(), m = String(mime || "");
    if (m.indexOf("video/") === 0 || /\.(mp4|mov|m4v|webm|avi|mkv)$/.test(n)) return "video";
    if (m === "application/pdf" || /\.pdf$/.test(n)) return "pdf";
    if (/\.svg$/.test(n) || m === "image/svg+xml") return "";
    if (m.indexOf("image/") === 0 || /\.(jpe?g|png|gif|webp|heic|avif)$/.test(n)) return "imagem";
    return "";
  }

  /* desenha o padrão da marca num canvas w x h (por cima do que já estiver nele) */
  function desenhar(ctx, w, h) {
    var lado = Math.min(w, h), tam = Math.max(14, Math.round(lado * 0.05));
    ctx.save();
    ctx.font = "800 italic " + tam + "px Archivo, 'Helvetica Neue', Arial, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    var larg = ctx.measureText(TEXTO).width, passoX = larg * 1.55, passoY = tam * 4.2;
    ctx.translate(w / 2, h / 2); ctx.rotate(-Math.PI / 7);
    var alcance = Math.sqrt(w * w + h * h) / 2 + passoX;
    ctx.lineJoin = "round"; ctx.lineWidth = Math.max(1, tam * 0.08);
    for (var y = -alcance, linha = 0; y <= alcance; y += passoY, linha++) {
      for (var x = -alcance + (linha % 2) * passoX / 2; x <= alcance; x += passoX) {
        ctx.strokeStyle = "rgba(20,20,20,.22)"; ctx.strokeText(TEXTO, x, y); // contorno: aparece em fundo claro
        ctx.fillStyle = "rgba(255,255,255,.34)"; ctx.fillText(TEXTO, x, y);   // preenchimento: aparece em fundo escuro
      }
    }
    ctx.restore();
  }
  function paraBlob(canvas, tipo, q) { return new Promise(function (ok, falha) { canvas.toBlob(function (b) { b ? ok(b) : falha(new Error("Não deu para gerar a imagem.")); }, tipo, q); }); }
  function trocarExt(nome, ext) { return String(nome).replace(/\.[a-z0-9]{1,5}$/i, "") + "." + ext; }

  async function imagem(arq, nome) {
    var bmp;
    try { bmp = await createImageBitmap(arq); } catch (e) { throw new Error("Este navegador não abre este formato de imagem (HEIC? Converta para JPG ou tente no Safari)."); }
    var c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
    var ctx = c.getContext("2d"); ctx.drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
    desenhar(ctx, c.width, c.height);
    var t = String(arq.type || "");
    if (t === "image/jpeg" || /\.jpe?g$/i.test(nome)) return { blob: await paraBlob(c, "image/jpeg", 0.92), nome: nome, tipo: "image/jpeg" };
    if (t === "image/webp" || /\.webp$/i.test(nome)) { var w = await paraBlob(c, "image/webp", 0.92); if (w.type === "image/webp") return { blob: w, nome: nome, tipo: "image/webp" }; }
    return { blob: await paraBlob(c, "image/png"), nome: /\.png$/i.test(nome) ? nome : trocarExt(nome, "png"), tipo: "image/png" };
  }

  async function pdf(arq, nome) {
    var L = await import("/vendor/pdf-lib.esm.min.js");
    var doc;
    try { doc = await L.PDFDocument.load(await arq.arrayBuffer(), { ignoreEncryption: true }); }
    catch (e) { throw new Error("Não deu para abrir este PDF (pode estar protegido)."); }
    var fonte = await doc.embedFont(L.StandardFonts.HelveticaBoldOblique);
    doc.getPages().forEach(function (pg) {
      var s = pg.getSize(), lado = Math.min(s.width, s.height), tam = Math.max(10, lado * 0.045);
      var larg = fonte.widthOfTextAtSize(TEXTO, tam), passoX = larg * 1.55, passoY = tam * 4.2, alc = Math.sqrt(s.width * s.width + s.height * s.height);
      for (var y = -alc / 2, l = 0; y < s.height + alc / 2; y += passoY, l++)
        for (var x = -alc / 2 + (l % 2) * passoX / 2; x < s.width + alc / 2; x += passoX)
          pg.drawText(TEXTO, { x: x, y: y, size: tam, font: fonte, color: L.rgb(0.45, 0.45, 0.45), opacity: 0.22, rotate: L.degrees(25) });
    });
    return { blob: new Blob([await doc.save()], { type: "application/pdf" }), nome: nome, tipo: "application/pdf" };
  }

  /* ---------- vídeo ---------- */
  var ff = null, carregando = null;
  async function blobURL(url, tipo, aoBaixar) {
    var r = await fetch(url); if (!r.ok) throw new Error("download " + r.status);
    var total = +r.headers.get("content-length") || 0, lidos = 0, leitor = r.body.getReader(), partes = [];
    for (;;) { var p = await leitor.read(); if (p.done) break; partes.push(p.value); lidos += p.value.length; if (aoBaixar && total) aoBaixar(lidos / total); }
    return URL.createObjectURL(new Blob(partes, { type: tipo }));
  }
  function carregarFFmpeg(aoBaixar) {
    if (ff) return Promise.resolve(ff);
    if (carregando) return carregando;
    carregando = (async function () {
      var mod = await import("/vendor/ffmpeg/index.js"), ultimoErro;
      for (var i = 0; i < FFMPEG_CORE.length; i++) {
        try {
          var inst = new mod.FFmpeg();
          var coreURL = await blobURL(FFMPEG_CORE[i] + "/ffmpeg-core.js", "text/javascript");
          var wasmURL = await blobURL(FFMPEG_CORE[i] + "/ffmpeg-core.wasm", "application/wasm", aoBaixar);
          await inst.load({ coreURL: coreURL, wasmURL: wasmURL });
          ff = inst; return ff;
        } catch (e) { ultimoErro = e; }
      }
      throw new Error("Não deu para carregar o editor de vídeo (" + (ultimoErro && ultimoErro.message || "sem conexão") + ").");
    })();
    carregando.catch(function () { carregando = null; });
    return carregando;
  }
  function medidas(arq) {
    return new Promise(function (ok) {
      var v = document.createElement("video"), u = URL.createObjectURL(arq), fim = function (r) { URL.revokeObjectURL(u); ok(r); };
      v.preload = "metadata"; v.muted = true;
      v.onloadedmetadata = function () { fim({ w: v.videoWidth, h: v.videoHeight }); };
      v.onerror = function () { fim(null); };
      setTimeout(function () { fim(null); }, 15000);
      v.src = u;
    });
  }
  async function video(arq, nome, aoProgresso) {
    aoProgresso && aoProgresso(0, "Abrindo o editor de vídeo…");
    var f = await carregarFFmpeg(function (p) { aoProgresso && aoProgresso(0, "Baixando o editor de vídeo (só na 1ª vez)… " + Math.round(p * 100) + "%"); });
    var m = await medidas(arq);
    var w = m && m.w ? m.w : 1080, h = m && m.h ? m.h : 1920;
    var c = document.createElement("canvas"); c.width = w; c.height = h; desenhar(c.getContext("2d"), w, h);
    var png = new Uint8Array(await (await paraBlob(c, "image/png")).arrayBuffer());
    var ext = (/\.([a-z0-9]{1,5})$/i.exec(nome) || [, "mp4"])[1].toLowerCase(), ent = "entrada." + ext;
    var prog = function (e) { if (aoProgresso) aoProgresso(Math.max(0, Math.min(1, e.progress || 0)), "Aplicando a marca no vídeo…"); };
    f.on("progress", prog);
    try {
      await f.writeFile(ent, new Uint8Array(await arq.arrayBuffer()));
      await f.writeFile("marca.png", png);
      var cod = await f.exec(["-i", ent, "-i", "marca.png",
        "-filter_complex", "[1:v]scale=" + w + ":" + h + "[m];[0:v][m]overlay=0:0,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[v]",
        "-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "saida.mp4"]);
      if (cod !== 0) throw new Error("O editor de vídeo não conseguiu converter este arquivo.");
      var out = await f.readFile("saida.mp4");
      return { blob: new Blob([out.buffer], { type: "video/mp4" }), nome: trocarExt(nome, "mp4"), tipo: "video/mp4" };
    } finally {
      f.off("progress", prog);
      ["entrada." + ext, "marca.png", "saida.mp4"].forEach(function (n) { f.deleteFile(n).catch(function () {}); });
    }
  }

  /* gera a cópia com marca. arq = File ou Blob. Devolve { blob, nome, tipo }. */
  async function gerar(arq, nome, mime, aoProgresso) {
    var t = tipoDe(nome, mime || arq.type);
    if (t === "imagem") return imagem(arq, nome);
    if (t === "pdf") return pdf(arq, nome);
    if (t === "video") return video(arq, nome, aoProgresso);
    throw new Error("Este tipo de arquivo não recebe marca d'água.");
  }

  g.MarcaDagua = { gerar: gerar, aceita: function (nome, mime) { return !!tipoDe(nome, mime); }, desenhar: desenhar, texto: TEXTO };
})(window);
