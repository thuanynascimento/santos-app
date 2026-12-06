/* Santos fora do Claude: login por e-mail (Supabase), lista de acessos e o mesmo armazenamento
   que o app usa dentro do Claude (coleções e documentos). */
(function () {
  "use strict";
  const cfg = window.SANTOS_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const tela = $("loginScreen");

  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const k in attrs || {}) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === "class") n.className = v; else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
    return n;
  }
  function mostrar(...nodes) {
    tela.hidden = false;
    const card = h("div", { class: "lg-card" }, h("img", { src: "logo-wise.png", alt: "Wise Sistemas", class: "lg-logo" }), h("h1", { text: "Santos" }), h("p", { class: "lg-sub", text: "Meu assistente" }), ...nodes);
    tela.replaceChildren(card);
  }
  const msg = (t, erro) => h("p", { class: "lg-msg" + (erro ? " erro" : ""), text: t });

  if (!cfg.url || !cfg.anonKey || cfg.url.includes("COLE_AQUI")) {
    mostrar(msg("Falta configurar o Supabase. Abra o arquivo config.js e cole o endereço e a chave do projeto.", true));
    return;
  }
  const sb = window.supabase.createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  let sessao = null, status = { dono: false, liberado: false }, iniciado = false;

  /* ---------- abas e listas compartilhadas: só quem tem o código ----------
     Antes de ler ou gravar em listas/<código> ou abas/<código>, registra no servidor que esta pessoa
     tem o código (função santos_entrar_codigo). As regras do banco só deixam ver o que foi registrado. */
  const codigosOk = {};
  function garantirCodigo(path) {
    const m = /^(listas|abas)\/([^/]+)/.exec(path);
    if (!m) return Promise.resolve();
    const c = m[2];
    if (!codigosOk[c]) codigosOk[c] = sb.rpc("santos_entrar_codigo", { codigo: c }).then(() => {}, () => {});
    return codigosOk[c];
  }
  /* ---------- armazenamento no formato que o app espera ---------- */
  function colecao(path) {
    return {
      path,
      doc(id) {
        return {
          id, path: path + "/" + id,
          async set(data) { await garantirCodigo(path); const { error } = await sb.from("docs").upsert({ path, id, data, updated_at: new Date().toISOString() }, { onConflict: "path,id" }); if (error) throw { code: "unavailable", message: error.message }; },
          async delete() { await garantirCodigo(path); const { error } = await sb.from("docs").delete().eq("path", path).eq("id", id); if (error) throw { code: "unavailable", message: error.message }; },
          collection(sub) { return colecao(path + "/" + id + "/" + sub); },
        };
      },
      onSnapshot(next, onErr) {
        let mapa = {}, vivo = true, pronto = false;
        const emitir = () => { if (vivo) next({ docs: Object.entries(mapa).map(([id, d]) => ({ id, exists: true, data: () => d, metadata: { fromCache: false } })), size: Object.keys(mapa).length, empty: !Object.keys(mapa).length, metadata: { fromCache: false, hasPendingWrites: false }, docChanges: () => [] }); };
        const buscar = () => sb.from("docs").select("id,data").eq("path", path);
        const espera = (ms) => new Promise((r) => setTimeout(r, ms));
        const carregar = async () => {
          await garantirCodigo(path);
          let { data, error } = await buscar();
          if (!vivo) return;
          // Voltando do segundo plano o login pode ainda estar sendo renovado: o banco responde "nada".
          // Nunca trocar os dados por vazio sem renovar o login e confirmar (até 3 vezes).
          if (!error && !(data || []).length && (!pronto || Object.keys(mapa).length)) {
            for (let i = 0; i < 3 && vivo; i++) {
              try { await sb.auth.getSession(); } catch {}
              await espera(500 + i * 700);
              ({ data, error } = await buscar());
              if (error || (data || []).length) break;
            }
            if (!vivo) return;
            if (!error && !(data || []).length && pronto && Object.keys(mapa).length) return; // continua mostrando o que já tinha
          }
          if (error) { if (!pronto && onErr) onErr({ code: "unavailable", message: error.message }); return; }
          const nx = {}; for (const r of data || []) nx[r.id] = r.data;
          if (!pronto || JSON.stringify(nx) !== JSON.stringify(mapa)) { mapa = nx; pronto = true; emitir(); }
        };
        carregar();
        const canal = sb.channel("c-" + path + "-" + Math.random().toString(36).slice(2))
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "docs", filter: "path=eq." + path }, (pl) => { mapa = { ...mapa, [pl.new.id]: pl.new.data }; emitir(); })
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "docs", filter: "path=eq." + path }, (pl) => { mapa = { ...mapa, [pl.new.id]: pl.new.data }; emitir(); })
          .on("postgres_changes", { event: "DELETE", schema: "public", table: "docs" }, (pl) => { if (pl.old && pl.old.path === path && mapa[pl.old.id]) { const m = { ...mapa }; delete m[pl.old.id]; mapa = m; emitir(); } })
          .subscribe();
        const iv = setInterval(carregar, 20000);
        const vis = () => { if (document.visibilityState === "visible") sb.auth.getSession().catch(() => {}).then(() => carregar()); };
        document.addEventListener("visibilitychange", vis);
        return () => { vivo = false; clearInterval(iv); document.removeEventListener("visibilitychange", vis); try { sb.removeChannel(canal); } catch {} };
      },
    };
  }
  const db = { collection: (p) => colecao(p), doc: (p) => { const i = p.lastIndexOf("/"); return colecao(p.slice(0, i)).doc(p.slice(i + 1)); } };
  const user = {
    id: async () => (sessao ? sessao.user.id : null),
    can: async () => true,
    canEdit: async () => true,
    isOwner: async () => !!status.dono,
    me: async () => ({ id: sessao ? sessao.user.id : null, name: sessao ? sessao.user.email : "" }),
  };
  /* ---------- PDF e fotos de boletos (Supabase Storage, pasta "anexos") ---------- */
  const BUCKET = "anexos";
  const assets = {
    async upload(blob, opts) {
      const tipo = (opts && opts.type) || blob.type || "application/octet-stream";
      const ext = /pdf/i.test(tipo) ? ".pdf" : /png/i.test(tipo) ? ".png" : /jpe?g/i.test(tipo) ? ".jpg" : /heic/i.test(tipo) ? ".heic" : /webp/i.test(tipo) ? ".webp" : "";
      const nome = sessao.user.id + "/" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10) + ext;
      const { error } = await sb.storage.from(BUCKET).upload(nome, blob, { contentType: tipo, upsert: false });
      if (error) throw { code: /size|large/i.test(error.message) ? "too_large" : /mime|type/i.test(error.message) ? "unsupported_type" : "upstream_error", message: error.message };
      return { id: nome, url: "", sizeBytes: blob.size, contentType: tipo };
    },
    async delete(id) { await sb.storage.from(BUCKET).remove([id]); return { deleted: true }; },
    async list() { return { assets: [], usage: {} }; },
  };
  window.claude = { use: async (nome) => (nome === "db" ? db : nome === "user" ? user : nome === "assets" ? assets : null) };

  /* ---------- painel "Conta" e "Acessos" dentro de + Abas ---------- */
  let acessosCache = null;
  async function carregarAcessos() { const { data } = await sb.from("acessos").select("email,criado").order("criado", { ascending: true }); acessosCache = data || []; }
  window.santosHost = {
    async baixarAnexo(id) {
      const { data, error } = await sb.storage.from(BUCKET).download(id);
      if (error || !data) throw new Error(error ? error.message : "sem arquivo");
      return data;
    },
    painel(p, u) {
      const conta = h("div", { class: "share-box" }, h("div", { class: "share-top" }, h("b", { text: "Sua conta" })),
        h("p", { class: "mov-sub", text: "Entrou como " + (sessao ? sessao.user.email : "") + (status.dono ? " (dona do app)" : "") }),
        h("div", { class: "share-row" }, h("button", { type: "button", class: "btn ghost", text: "Sair", onclick: async () => { await sb.auth.signOut(); location.reload(); } })));
      p.append(conta);
      if (!status.dono) return;
      const box = h("div", { class: "share-box" }, h("div", { class: "share-top" }, h("b", { text: "Acessos" })),
        h("p", { class: "mov-sub", text: "Só quem estiver nesta lista consegue entrar no Santos. Mande o link " + location.origin + location.pathname + " e libere o e-mail da pessoa aqui." }));
      const lista = h("div", { class: "list" });
      if (acessosCache === null) { carregarAcessos().then(() => u.renderPanel()); lista.append(h("p", { class: "mov-sub", style: "padding:10px 14px;margin:0", text: "Carregando…" })); }
      else if (!acessosCache.length) lista.append(h("p", { class: "mov-sub", style: "padding:10px 14px;margin:0", text: "Ninguém liberado ainda." }));
      else for (const a of acessosCache) lista.append(h("div", { class: "org-row" }, h("span", { text: a.email, style: "flex:1" }),
        h("button", { type: "button", class: "item-del", "aria-label": "Tirar o acesso de " + a.email, text: "×", style: "font-size:20px;color:var(--muted);background:none;border:0", onclick: async () => { await sb.from("acessos").delete().eq("email", a.email); await carregarAcessos(); u.renderPanel(); u.showToast("Tirei o acesso de " + a.email + "."); } })));
      box.append(lista);
      box.append(h("form", { class: "shop-add", onsubmit: async (e) => {
        e.preventDefault();
        const inp = $("novoAcesso"); const em = (inp.value || "").trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { inp.focus(); return; }
        const { error } = await sb.from("acessos").upsert({ email: em }, { onConflict: "email" });
        if (error) { u.showToast("Não consegui liberar: " + error.message); return; }
        await carregarAcessos(); u.renderPanel(); u.showToast("Liberado: " + em + ". Agora é só mandar o link.");
      } }, h("input", { id: "novoAcesso", type: "email", placeholder: "E-mail para liberar", "aria-label": "E-mail para liberar", autocomplete: "off" }), h("button", { type: "submit", text: "Liberar" })));
      p.append(box);
    },
  };

  /* ---------- login ---------- */
  function telaLogin(aviso, erro) {
    let modo = "entrar";
    const desenhar = (av, er) => {
      const email = h("input", { id: "lgEmail", type: "email", placeholder: "Seu e-mail", autocomplete: "email", required: true });
      const senha = h("input", { id: "lgSenha", type: "password", placeholder: modo === "criar" ? "Crie uma senha (mínimo 6)" : "Senha", autocomplete: modo === "criar" ? "new-password" : "current-password", required: modo !== "esqueci" });
      const form = h("form", { class: "lg-form", onsubmit: async (e) => {
        e.preventDefault();
        const em = email.value.trim().toLowerCase(), pw = senha.value;
        btn.disabled = true; btn.textContent = "Aguarde…";
        try {
          if (modo === "entrar") { const { error } = await sb.auth.signInWithPassword({ email: em, password: pw }); if (error) throw error; return verificar(); }
          else if (modo === "criar") { const { data, error } = await sb.auth.signUp({ email: em, password: pw, options: { emailRedirectTo: location.origin + location.pathname } }); if (error) throw error; if (!data.session) { modo = "entrar"; return desenhar("Conta criada! Enviamos um e-mail para " + em + ". Toque no link do e-mail para confirmar e depois entre aqui.", false); } return verificar(); }
          else { const { error } = await sb.auth.resetPasswordForEmail(em, { redirectTo: location.origin + location.pathname }); if (error) throw error; modo = "entrar"; return desenhar("Enviamos um e-mail para " + em + " com o link para criar uma senha nova.", false); }
        } catch (err) {
          const t = String((err && err.message) || err);
          const amigavel = /invalid login/i.test(t) ? "E-mail ou senha errados." : /already registered|already exists/i.test(t) ? "Esse e-mail já tem conta. Toque em Entrar." : /password/i.test(t) && /6/.test(t) ? "A senha precisa ter pelo menos 6 caracteres." : /not confirmed/i.test(t) ? "Confirme seu e-mail primeiro: toque no link que enviamos." : "Não deu certo: " + t;
          return desenhar(amigavel, true);
        }
      } });
      const btn = h("button", { type: "submit", class: "btn lg-btn", text: modo === "entrar" ? "Entrar" : modo === "criar" ? "Criar conta" : "Enviar link" });
      form.append(email); if (modo !== "esqueci") form.append(senha); form.append(btn);
      const trocas = h("div", { class: "lg-links" },
        modo !== "entrar" ? h("button", { type: "button", class: "link-btn", text: "Já tenho conta: entrar", onclick: () => { modo = "entrar"; desenhar(); } }) : null,
        modo !== "criar" ? h("button", { type: "button", class: "link-btn", text: "Primeira vez? Criar conta", onclick: () => { modo = "criar"; desenhar(); } }) : null,
        modo === "entrar" ? h("button", { type: "button", class: "link-btn", text: "Esqueci a senha", onclick: () => { modo = "esqueci"; desenhar(); } }) : null);
      mostrar(av ? msg(av, er) : null, form, trocas);
      setTimeout(() => { try { email.focus(); } catch {} }, 50);
    };
    desenhar(aviso, erro);
  }
  function telaNovaSenha() {
    const senha = h("input", { id: "lgNova", type: "password", placeholder: "Nova senha (mínimo 6)", autocomplete: "new-password", required: true });
    mostrar(msg("Crie sua senha nova:"), h("form", { class: "lg-form", onsubmit: async (e) => { e.preventDefault(); const { error } = await sb.auth.updateUser({ password: senha.value }); if (error) { mostrar(msg("Não deu certo: " + error.message, true)); return; } history.replaceState(null, "", location.pathname); verificar(); } }, senha, h("button", { type: "submit", class: "btn lg-btn", text: "Salvar senha" })));
  }
  function telaBloqueada() {
    mostrar(msg("Seu e-mail (" + sessao.user.email + ") ainda não foi liberado. Peça para a dona do Santos liberar o seu e-mail e depois toque em Tentar de novo."),
      h("div", { class: "lg-links" }, h("button", { type: "button", class: "btn lg-btn", text: "Tentar de novo", onclick: () => verificar() }), h("button", { type: "button", class: "link-btn", text: "Sair", onclick: async () => { await sb.auth.signOut(); telaLogin(); } })));
  }
  async function verificar() {
    const { data } = await sb.auth.getSession();
    sessao = data.session;
    if (!sessao) return telaLogin();
    mostrar(msg("Entrando…"));
    const { data: st, error } = await sb.rpc("santos_entrar");
    if (error) { mostrar(msg("Não consegui falar com o servidor: " + error.message, true), h("button", { type: "button", class: "btn lg-btn", text: "Tentar de novo", onclick: () => verificar() })); return; }
    status = st || { dono: false, liberado: false };
    if (!status.liberado) return telaBloqueada();
    tela.hidden = true;
    if (!iniciado) { iniciado = true; window.__startSantos(); }
  }
  sb.auth.onAuthStateChange((ev) => { if (ev === "PASSWORD_RECOVERY") telaNovaSenha(); });
  if (/type=recovery/.test(location.hash)) { setTimeout(() => { sb.auth.getSession().then(({ data }) => { if (data.session) telaNovaSenha(); else verificar(); }); }, 300); }
  else verificar();
})();
