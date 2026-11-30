// Second Brain dashboard. Vanilla JS; all untrusted text is inserted as text nodes (never parsed as HTML).
"use strict";

const app = document.getElementById("app");
let refreshTimer = null;

// ---------- helpers ----------
function el(tag, attrs, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}
function safeLink(url, text) {
  // Only http(s) links are clickable; anything else is shown as plain text.
  let ok = false;
  try { ok = ["http:", "https:"].includes(new URL(url).protocol); } catch { ok = false; }
  return ok ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, text || url) : el("span", {}, text || url);
}
function pill(status) { return el("span", { class: `pill ${status}` }, status); }
function fmtTime(v) {
  if (v == null || v === "") return "—";
  const d = typeof v === "number" ? new Date(v) : new Date(String(v).replace(" ", "T") + (/Z|[+-]\d\d:?\d\d$/.test(v) ? "" : "Z"));
  return isNaN(d) ? String(v) : d.toLocaleString();
}
async function api(path, opts) {
  const res = await fetch(path, opts);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { ok: res.ok, status: res.status, body };
}
function render(...nodes) { app.replaceChildren(...nodes); }
function errorBox(msg) { return el("div", { class: "notice bad" }, msg); }
function parseList(s) { try { const v = JSON.parse(s); return Array.isArray(v) ? v : [s]; } catch { return s ? [s] : []; } }
function score(e) { return e ? e.feasibility + e.relevance + e.novelty - e.cost : null; }

// ---------- views ----------
async function overview() {
  const r = await api("/status");
  if (!r.ok) return render(el("h2", {}, "Overview"), errorBox(`GET /status failed (${r.status})`));
  const s = r.body;
  const svc = (name, x) => el("div", { class: "card" }, el("h3", {}, name),
    el("div", {}, x.reachable ? pill("ok") : el("span", { class: "pill bad" }, "unreachable"), " ", el("span", { class: "muted small" }, `${x.url} · ${x.ms} ms`)),
    x.error ? el("div", { class: "small muted" }, x.error) : null);
  const lock = s.inferenceLock[0];
  const counts = (rows, key) => el("table", {}, el("tr", {}, ...(key ? [el("th", {}, "type")] : []), el("th", {}, "status"), el("th", {}, "count")),
    rows.map(x => el("tr", {}, ...(key ? [el("td", {}, x[key])] : []), el("td", {}, pill(x.status)), el("td", {}, x.count))));
  render(
    el("h2", {}, "Overview ", el("span", { class: "muted small" }, `auto-refresh 10s · ${new Date().toLocaleTimeString()}`)),
    el("div", { class: "grid" },
      svc("Ollama", s.ollama), svc("SearXNG", s.searxng),
      el("div", { class: "card" }, el("h3", {}, "Inference lock"),
        lock ? el("div", {}, lock.held ? el("span", { class: "pill warn" }, "held") : pill("ok"), " ",
          el("span", { class: "muted small" }, lock.held ? `owner ${lock.owner} until ${fmtTime(lock.lease_until)}` : "free"))
          : el("div", { class: "muted" }, "no lock row")),
      el("div", { class: "card" }, el("h3", {}, "Workers"),
        el("div", { class: "small muted" }, s.workers.note),
        s.workers.activeLeases.length ? s.workers.activeLeases.map(a => el("div", {}, `${a.queue}: ${a.count} running`)) : el("div", {}, "No running leases"),
        s.workers.lastCompleted.map(a => el("div", { class: "small" }, `${a.queue} last completed ${fmtTime(a.at)}`)))
    ),
    el("h3", {}, "jobs"), counts(s.jobs, "type"),
    el("h3", {}, "evaluation_jobs"), counts(s.evaluationJobs)
  );
  refreshTimer = setTimeout(() => { if (location.hash === "" || location.hash === "#/") overview(); }, 10000);
}

// Manual "Add idea" form. Same-origin POST /ideas with a JSON body (passes the cross-site guard).
let lastAddNotice = null;
function addIdeaForm() {
  const title = el("input", { type: "text", maxlength: 200, required: true, placeholder: "Title", class: "wide" });
  const content = el("textarea", { maxlength: 10000, required: true, rows: 4, placeholder: "Description", class: "wide" });
  const notice = el("div", {}, lastAddNotice);
  const submit = el("button", { type: "submit" }, "Add idea");
  const form = el("form", { class: "card add-idea", onsubmit: async (ev) => {
    ev.preventDefault();
    const t = title.value.trim(), c = content.value.trim();
    if (!t || !c) { notice.replaceChildren(el("div", { class: "notice bad" }, "Title and description are both required.")); return; }
    submit.disabled = true;
    try {
      const r = await api("/ideas", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: t, content: c }) });
      if (r.status === 201 && r.body?.idea?.id) {
        const b = r.body, id = b.idea.id;
        const q = [["expansion", b.jobId], ["evaluation", b.evaluationJobId], ["research", b.researchJobId]]
          .map(([k, v]) => v ? `${k} (${v})` : v === null ? `${k} (queue failed)` : null).filter(Boolean);
        lastAddNotice = el("div", { class: "notice ok" }, "Idea added: ", el("a", { href: `#/idea/${encodeURIComponent(id)}` }, b.idea.title),
          `. Queued: ${q.length ? q.join(", ") : "nothing"}.`);
        title.value = ""; content.value = "";
        await ideas(); // refresh the list (form re-renders with the success notice)
      } else {
        const msg = r.body?.error ? `${r.body.error}` : "unknown error";
        notice.replaceChildren(el("div", { class: "notice bad" }, `Could not add idea (HTTP ${r.status}): ${msg}`));
      }
    } catch (e) { notice.replaceChildren(el("div", { class: "notice bad" }, `Could not add idea: ${e && e.message ? e.message : e}`)); }
    finally { submit.disabled = false; }
  } }, el("strong", {}, "Add idea"), title, content, el("div", {}, submit), notice);
  return el("details", { class: "add-wrap", open: lastAddNotice ? true : null }, el("summary", {}, "＋ Add idea"), form);
}

let ideaSort = { key: "score", dir: -1 };
async function ideas() {
  const [ir, er] = await Promise.all([api("/ideas"), api("/evaluations")]);
  if (!ir.ok) return render(el("h2", {}, "Ideas"), errorBox(`GET /ideas failed (${ir.status})`));
  const evals = new Map((er.ok ? er.body : []).map(e => [e.idea_id, e]));
  const rows = ir.body.filter(i => i.origin !== "topic").map(i => ({ ...i, ev: evals.get(i.id) || null })); // topic-skill anchors live under Skills
  const val = (r, k) => k === "title" ? r.title.toLowerCase() : k === "depth" ? r.depth : k === "score" ? score(r.ev) : r.ev ? r.ev[k] : null;
  const draw = () => {
    const { key, dir } = ideaSort;
    rows.sort((a, b) => { const x = val(a, key), y = val(b, key); if (x == null) return 1; if (y == null) return -1; return x < y ? -dir : x > y ? dir : 0; });
    const th = (k, label) => el("th", { class: "sortable", onclick: () => { ideaSort = { key: k, dir: ideaSort.key === k ? -ideaSort.dir : (k === "title" ? 1 : -1) }; draw(); } },
      label, ideaSort.key === k ? (ideaSort.dir > 0 ? " ▲" : " ▼") : "");
    render(el("h2", {}, `Ideas (${rows.length})`), addIdeaForm(),
      el("table", {}, el("tr", {}, th("title", "Title"), th("depth", "Depth"), th("feasibility", "Feas."), th("cost", "Cost"), th("relevance", "Rel."), th("novelty", "Nov."), th("score", "Score")),
        rows.map(r => el("tr", {},
          el("td", {}, el("a", { href: `#/idea/${encodeURIComponent(r.id)}` }, r.title)),
          el("td", {}, r.depth),
          ...["feasibility", "cost", "relevance", "novelty"].map(k => el("td", {}, r.ev ? r.ev[k] : "—")),
          el("td", {}, r.ev ? score(r.ev) : "—")))),
      el("p", { class: "muted small" }, "Score = feasibility + relevance + novelty − cost (same ordering as /evaluations)."));
  };
  draw();
}

function treeView(nodes, rootId) {
  const kids = new Map();
  for (const n of nodes) { const k = n.parent_id || ""; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(n); }
  const build = (n) => el("li", {}, n.id === rootId ? el("strong", {}, n.title) : el("a", { href: `#/idea/${encodeURIComponent(n.id)}` }, n.title),
    el("span", { class: "muted small" }, ` · depth ${n.depth} · ${n.origin}`),
    (kids.get(n.id) || []).length ? el("ul", { class: "tree" }, kids.get(n.id).map(build)) : null);
  const root = nodes.find(n => n.id === rootId);
  return root ? el("ul", { class: "tree root" }, build(root)) : el("div", { class: "muted" }, "No tree");
}

async function ideaDetail(id) {
  const [tr, er, rr] = await Promise.all([api(`/ideas/${encodeURIComponent(id)}/tree`), api("/evaluations"), api(`/ideas/${encodeURIComponent(id)}/research`)]);
  if (tr.status === 404 || rr.status === 404) return render(errorBox("Idea not found"));
  if (!tr.ok) return render(errorBox(`GET /ideas/:id/tree failed (${tr.status})`));
  const idea = tr.body.find(n => n.id === id);
  const ev = (er.ok ? er.body : []).find(e => e.idea_id === id);
  const research = rr.ok ? rr.body : null;
  const notice = el("div", {});
  const btn = el("button", { onclick: async () => {
    btn.disabled = true;
    const r = await api(`/ideas/${encodeURIComponent(id)}/research`, { method: "POST" });
    if (r.status === 202) notice.replaceChildren(el("div", { class: "notice ok" }, `Research queued (job ${r.body.jobId}). The research worker must be running to process it.`));
    else if (r.status === 409) notice.replaceChildren(el("div", { class: "notice warn" }, `A research job is already active for this idea (${r.body?.activeJobId ?? "unknown"}).`));
    else notice.replaceChildren(el("div", { class: "notice bad" }, `Could not queue research (HTTP ${r.status}).`));
    btn.disabled = false;
  } }, "Run research");

  const job = research?.latestJob;
  render(
    el("p", {}, el("a", { href: "#/ideas" }, "← Ideas")),
    el("h2", {}, idea ? idea.title : id),
    el("div", { class: "card" }, el("div", {}, idea?.content ?? ""), el("div", { class: "muted small" }, `origin ${idea?.origin ?? "?"} · created ${fmtTime(idea?.created_at)}`)),
    skillCard(id),
    relatedSkillsPanel(id),
    chatPanel(id),
    conversationsPanel(id),
    el("h3", {}, "Evaluation"),
    ev ? el("div", { class: "card" },
      el("div", { class: "scores" }, ...["feasibility", "cost", "relevance", "novelty"].map(k => el("span", {}, `${k}: `, el("strong", {}, ev[k]))), el("span", {}, "score: ", el("strong", {}, score(ev)))),
      el("p", {}, ev.summary),
      ...[["Requirements", ev.requirements], ["Limitations", ev.limitations], ["Claims", ev.claims]].map(([t, v]) =>
        el("div", {}, el("strong", {}, t), el("ul", {}, parseList(v).map(x => el("li", {}, typeof x === "string" ? x : JSON.stringify(x)))))),
      el("div", { class: "muted small" }, `evaluated ${fmtTime(ev.evaluated_at)}`))
      : el("div", { class: "card muted" }, "Not evaluated"),
    el("h3", {}, "Idea tree"), el("div", { class: "card" }, treeView(tr.body, tr.body.some(n => n.id === id && !n.parent_id) ? id : (tr.body[0]?.id ?? id))),
    el("h3", {}, "Research"),
    el("div", { class: "card" },
      el("div", {}, "Latest job: ", job ? [pill(job.status), ` attempts ${job.attempts} · created ${fmtTime(job.created_at)} · completed ${fmtTime(job.completed_at)}`] : el("span", { class: "muted" }, "none")),
      job?.error ? el("div", { class: "small", style: "color:var(--bad)" }, job.error) : null,
      el("div", { style: "margin-top:8px" }, btn), notice),
    research ? el("div", { class: "card" },
      el("strong", {}, `Findings (${research.findings.length})`),
      research.findings.length ? research.findings.map(f => el("div", { class: "finding" },
        el("div", { class: "claim" }, f.claim),
        el("blockquote", {}, f.quote),
        el("div", { class: "small" }, safeLink(f.url, f.title || f.url), el("span", { class: "muted" }, ` · ${f.sourceType} · ${f.site} · ${f.verified ? "quote verified" : "unverified"}`))))
        : el("div", { class: "muted" }, "No findings yet")) : errorBox("Research data unavailable"),
    research && research.sources.length ? el("div", { class: "card" }, el("strong", {}, `Sources (${research.sources.length})`),
      el("table", {}, el("tr", {}, el("th", {}, "source"), el("th", {}, "type"), el("th", {}, "chunks"), el("th", {}, "findings"), el("th", {}, "status")),
        research.sources.map(s => el("tr", {}, el("td", {}, safeLink(s.url, s.title || s.url)), el("td", {}, s.sourceType), el("td", {}, s.chunks), el("td", {}, s.findings),
          el("td", {}, s.error ? el("span", { class: "pill bad" }, s.error) : pill("ok")))))) : null,
    job?.result ? el("details", {}, el("summary", {}, "Latest result JSON"), el("pre", {}, JSON.stringify(job.result, null, 2))) : null
  );
}

async function jobs() {
  const r = await api("/research/jobs");
  if (!r.ok) return render(el("h2", {}, "Research jobs"), errorBox(`GET /research/jobs failed (${r.status})`));
  const ir = await api("/ideas");
  const titles = new Map((ir.ok ? ir.body : []).map(i => [i.id, i.title]));
  render(el("h2", {}, `Research jobs (${r.body.length})`),
    r.body.length ? el("table", {}, el("tr", {}, el("th", {}, "idea"), el("th", {}, "status"), el("th", {}, "attempts"), el("th", {}, "created"), el("th", {}, "completed"), el("th", {}, "kept / verified"), el("th", {}, "error")),
      r.body.map(j => el("tr", {},
        el("td", {}, el("a", { href: `#/idea/${encodeURIComponent(j.ideaId)}` }, titles.get(j.ideaId) || j.ideaId)),
        el("td", {}, pill(j.status)), el("td", {}, j.attempts), el("td", {}, fmtTime(j.created_at)), el("td", {}, fmtTime(j.completed_at)),
        el("td", {}, j.resultCounts ? `${j.resultCounts.findingsKept ?? "?"} / ${j.resultCounts.quotesVerified ?? "?"}` : "—"),
        el("td", { class: "small" }, j.error || "")))) : el("p", { class: "muted" }, "No research jobs"));
}


// ---------- skills (memory palace) ----------
const SKILL_POLL_MS = 15000;
function skillStatus(s, job) {
  const st = job && (job.status === "pending" || job.status === "running") ? job.status : s.status;
  return el("span", {}, pill(st === "ready" ? "completed" : st), st === "ready" ? "" : ` ${st}`, s.version ? el("span", { class: "muted small" }, ` · v${s.version}`) : null);
}

// ---------- web chat (shared conversation store, channel "web") ----------
const JSON_POST = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
// Chat about one idea, embedded on the idea page: continues the latest open web session for the idea, or starts one.
function chatPanel(ideaId) {
  const box = el("div", { class: "card chat-panel" }, el("strong", {}, "Chat about this idea"), el("div", { class: "muted small" }, "Loading…"));
  api(`/chat/sessions?ideaId=${encodeURIComponent(ideaId)}&limit=1`).then(r => {
    const open = r.ok ? r.body.sessions.find(s => !s.endedAt) : null;
    const start = el("button", { onclick: async () => {
      start.disabled = true;
      const c = await api("/chat/sessions", JSON_POST({ ideaId }));
      if (c.status === 201) box.replaceChildren(el("strong", {}, "Chat about this idea"), chatView(c.body.session.id));
      else { start.disabled = false; box.append(errorBox(`Could not start chat (HTTP ${c.status})`)); }
    } }, "Start a chat");
    box.replaceChildren(el("strong", {}, "Chat about this idea"), open ? chatView(open.id) : el("div", {}, el("p", { class: "muted small" }, "Chats here are shared with the AIPI: it recaps them when you open this idea by voice."), start));
  });
  return box;
}
// One chat session: transcript, input, close, attach-to-idea (general chats), and keyword action cards.
// Chat text with fenced code blocks (```lang ... ```): monospace, indentation kept, copy button. Text is never parsed as HTML.
function richText(text) {
  const out = []; const re = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g; let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(el("span", { class: "prose" }, text.slice(last, m.index)));
    const code = m[2].replace(/\n$/, ""); const lang = m[1].trim();
    const btn = el("button", { class: "secondary copy-btn", onclick: async () => { try { await navigator.clipboard.writeText(code); btn.textContent = "Copied"; } catch { btn.textContent = "Copy failed"; } setTimeout(() => (btn.textContent = "Copy"), 1500); } }, "Copy");
    out.push(el("div", { class: "code-block" }, el("div", { class: "code-head" }, el("span", { class: "muted small" }, lang || "code"), btn), el("pre", {}, el("code", { class: lang ? `lang-${lang}` : "" }, code))));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(el("span", { class: "prose" }, text.slice(last)));
  return out;
}
function chatView(sessionId) {
  const wrap = el("div", { class: "chat" }); let sid = sessionId;
  const log = el("div", { class: "chat-log" }); const actions = el("div", {}); const status = el("div", { class: "small muted" });
  const input = el("textarea", { class: "wide mono-input", rows: 4, maxlength: 20000, placeholder: "Message… (try “make this an idea”, “add this as a skill”, or “tutor me on Dart” and paste code)" });
  const tutorBox = el("input", { type: "checkbox", onchange: async () => { const r = await api(`/chat/sessions/${encodeURIComponent(sid)}/mode`, JSON_POST({ tutor: tutorBox.checked })); if (!r.ok) { tutorBox.checked = !tutorBox.checked; status.textContent = `Tutor toggle failed (HTTP ${r.status})`; } else tutorLabel.title = r.body.tutor.stack.join(", "); } });
  const tutorLabel = el("label", { class: "small" }, tutorBox, " Tutor");
  const who = { user: "You", assistant: "Bailey", note: "Note" };
  const msgNode = m => el("div", { class: `chat-msg ${m.role}` }, el("span", { class: `channel ${m.channel}` }, m.channel), " ", el("strong", {}, `${who[m.role] || m.role}: `), el("div", { class: "msg-body" }, ...richText(m.text)));
  const head = el("div", { class: "small muted" });
  const linkTo = (kind, targetId) => api(`/chat/sessions/${encodeURIComponent(sid)}/links`, JSON_POST({ kind, targetId }));
  function ideaDraftCard(draft) {
    const t = el("input", { class: "wide", value: draft.title, maxlength: 200 }); const c = el("textarea", { class: "wide", rows: 4 }); c.value = draft.content;
    const note = el("div", {}); const ok = el("button", { onclick: async () => {
      ok.disabled = true;
      const r = await api("/ideas", JSON_POST({ title: t.value.trim(), content: c.value.trim() }));
      if (r.status === 201) { await linkTo("created_idea", r.body.idea.id); card.replaceChildren(el("div", { class: "notice ok" }, "Idea added to the queue: ", el("a", { href: `#/idea/${encodeURIComponent(r.body.idea.id)}` }, r.body.idea.title))); refresh(); }
      else { ok.disabled = false; note.replaceChildren(errorBox(`Could not add idea (HTTP ${r.status})`)); }
    } }, "Confirm");
    const card = el("div", { class: "card draft" }, el("strong", {}, "Draft idea"), el("div", { class: "muted small" }, "Drafted from this conversation only. Edit, then confirm to add it (it will be expanded, evaluated and researched)."), t, c,
      el("div", {}, ok, " ", el("button", { class: "secondary", onclick: () => card.remove() }, "Cancel")), note);
    return card;
  }
  function skillDraftCard(p) {
    const note = el("div", {}); const ok = el("button", { onclick: async () => {
      ok.disabled = true;
      const r = p.mode === "idea" ? await api(`/ideas/${encodeURIComponent(p.ideaId)}/skill`, JSON_POST({})) : await api("/skills/topic", JSON_POST({ topic: p.topic, seed: p.seed, sessionId: sid, ...(p.relatedIdeaId ? { relatedIdeaId: p.relatedIdeaId } : {}) }));
      if (r.status === 202) { if (p.mode === "idea") await linkTo("queued_skill", r.body.skillId); card.replaceChildren(el("div", { class: "notice ok" }, "Deep dive queued: ", el("a", { href: `#/skill/${encodeURIComponent(r.body.skillId)}` }, p.mode === "idea" ? p.ideaTitle : p.topic))); }
      else if (r.status === 409) card.replaceChildren(el("div", { class: "notice warn" }, r.body?.activeJobId ? "A deep dive is already running for that." : "That's already a skill.", r.body?.skillId ? [" ", el("a", { href: `#/skill/${encodeURIComponent(r.body.skillId)}` }, "Open it")] : null));
      else { ok.disabled = false; note.replaceChildren(errorBox(`Could not queue the deep dive (HTTP ${r.status})`)); }
    } }, "Confirm");
    const card = el("div", { class: "card draft" }, el("strong", {}, p.mode === "idea" ? `Deep dive on this idea: ${p.ideaTitle}` : `New topic skill: ${p.topic}${p.relatedIdeaTitle ? ` (linked to ${p.relatedIdeaTitle})` : ""}`),
      p.mode === "topic" ? el("div", { class: "small" }, "Seed: ", p.seed) : null,
      el("div", { class: "muted small" }, p.mode === "idea" ? "Uses the existing “Make this a skill” deep dive." : p.relatedIdeaTitle ? `Its own deep dive on ${p.topic}, linked to “${p.relatedIdeaTitle}” so it shows up in that idea’s chats and page.` : `Not tied to an idea${p.fit != null ? ` (fit with the open idea ${p.fit} < threshold)` : ""}.`),
      el("div", {}, ok, " ", el("button", { class: "secondary", onclick: () => card.remove() }, "Cancel")), note);
    return card;
  }
  async function refresh() {
    const r = await api(`/chat/sessions/${encodeURIComponent(sid)}`);
    if (!r.ok) { wrap.replaceChildren(errorBox(`Chat unavailable (HTTP ${r.status})`)); return; }
    const s = r.body.session; tutorBox.checked = !!s.tutor?.on; tutorLabel.title = s.tutor?.stack?.join(", ") || "";
    log.replaceChildren(...(r.body.messages.length ? r.body.messages.map(msgNode) : [el("p", { class: "muted small" }, "No messages yet.")]));
    head.replaceChildren(s.ideaId ? ["About ", el("a", { href: `#/idea/${encodeURIComponent(s.ideaId)}` }, "this idea")] : "General chat (not tied to an idea)", ` · started ${fmtTime(s.startedAt)}`, s.endedAt ? ` · closed (${s.endReason})` : "");
    if (!s.ideaId && !attachBox.childNodes.length) {
      const ir = await api("/ideas"); const sel = el("select", {}, el("option", { value: "" }, "Attach to idea…"), ...(ir.ok ? ir.body.filter(i => i.origin !== "topic").map(i => el("option", { value: i.id }, i.title)) : []));
      attachBox.replaceChildren(sel, " ", el("button", { class: "secondary", onclick: async () => { if (!sel.value) return; const a = await api(`/chat/sessions/${encodeURIComponent(sid)}/attach`, JSON_POST({ ideaId: sel.value })); if (a.ok) { attachBox.replaceChildren(); refresh(); } else status.textContent = `Attach failed (HTTP ${a.status})`; } }, "Attach"));
    } else if (s.ideaId) attachBox.replaceChildren();
  }
  const attachBox = el("span", {});
  const send = el("button", { onclick: async () => {
    const text = input.value.trim(); if (!text) return;
    send.disabled = true; status.textContent = "Bailey is thinking…"; log.append(msgNode({ role: "user", channel: "web", text }));
    const r = await api(`/chat/sessions/${encodeURIComponent(sid)}/messages`, JSON_POST({ text }));
    send.disabled = false; status.textContent = "";
    if (!r.ok) { status.textContent = `Send failed (HTTP ${r.status})`; return; }
    input.value = "";
    if (r.body.continuedFrom) { sid = r.body.sessionId; status.textContent = "The previous chat was closed, so this continues in a new session."; }
    await refresh();
    if (r.body.action?.type === "idea_draft") actions.append(ideaDraftCard(r.body.action.draft));
    if (Array.isArray(r.body.actions) && r.body.actions.length) r.body.actions.forEach(a => a.type === "skill_draft" && actions.append(skillDraftCard(a.proposal))); // one card per topic
    else if (r.body.action?.type === "skill_draft") actions.append(skillDraftCard(r.body.action.proposal));
  } }, "Send");
  const close = el("button", { class: "secondary", onclick: async () => { const r = await api(`/chat/sessions/${encodeURIComponent(sid)}/close`, JSON_POST({})); status.textContent = r.ok ? (r.body.summaryQueued ? "Closed. A summary is being written for the AIPI recap." : "Closed.") : `Close failed (HTTP ${r.status})`; refresh(); } }, "Close chat");
  wrap.append(head, log, actions, input, el("div", {}, send, " ", close, " ", tutorLabel, " ", attachBox), status);
  refresh();
  return wrap;
}
// #/chat: general chats (and every web chat), newest first. #/chat/<id>: one chat.
async function chatList() {
  const r = await api("/chat/sessions?limit=100");
  const start = el("button", { onclick: async () => { const c = await api("/chat/sessions", JSON_POST({})); if (c.status === 201) location.hash = `#/chat/${encodeURIComponent(c.body.session.id)}`; } }, "New general chat");
  render(el("h2", {}, "Chat"), el("p", {}, start),
    !r.ok ? errorBox(`GET /chat/sessions failed (${r.status})`) : r.body.sessions.length ? el("table", {}, el("tr", {}, el("th", {}, "chat"), el("th", {}, "idea"), el("th", {}, "messages"), el("th", {}, "last activity"), el("th", {}, "state")),
      r.body.sessions.map(s => el("tr", {}, el("td", {}, el("a", { href: `#/chat/${encodeURIComponent(s.id)}` }, fmtTime(s.startedAt))), el("td", {}, s.ideaId ? el("a", { href: `#/idea/${encodeURIComponent(s.ideaId)}` }, "idea") : el("span", { class: "muted" }, "general")),
        el("td", {}, s.messageCount), el("td", {}, fmtTime(s.lastActivityAt)), el("td", {}, s.endedAt ? pill("completed") : pill("running")))))
      : el("p", { class: "muted" }, "No web chats yet."));
}
async function chatPage(id) { render(el("p", {}, el("a", { href: "#/chat" }, "← Chat")), el("h2", {}, "Chat"), el("div", { class: "card" }, chatView(id))); }

// Conversations panel on the idea page: history across channels (voice / web) plus the rolling summary. Read-only.
function conversationsPanel(ideaId) {
  const box = el("div", { class: "card conversations" }, el("span", { class: "muted" }, "Loading conversations…"));
  api(`/ideas/${encodeURIComponent(ideaId)}/conversations`).then(r => {
    if (!r.ok) { box.replaceChildren(el("span", { class: "muted" }, `Conversations unavailable (HTTP ${r.status})`)); return; }
    const { summary, sessions } = r.body;
    const who = { user: "You", assistant: "Bailey", note: "Note" };
    box.replaceChildren(
      el("strong", {}, `Conversations (${sessions.length})`),
      summary ? el("div", { class: "conv-summary" }, el("span", { class: "kind synthesis" }, "summary"), " ", summary.text,
        el("div", { class: "muted small" }, `updated ${fmtTime(summary.updatedAt)} · ${summary.model}`)) : el("div", { class: "muted small" }, "No summary yet. One is written when a conversation ends."),
      sessions.length ? sessions.map((s, i) => el("details", { class: "conv-session", open: i === 0 ? true : null },
        el("summary", {}, el("span", { class: `channel ${s.channel}` }, s.channel), ` ${fmtTime(s.startedAt)} · ${s.messages.length} messages`,
          s.endedAt ? el("span", { class: "muted small" }, ` · ended (${s.endReason || "closed"})`) : el("span", { class: "pill running" }, "open")),
        s.messages.map(m => el("div", { class: `conv-msg ${m.role}` }, el("span", { class: `channel ${m.channel}` }, m.channel), " ",
          el("strong", {}, `${who[m.role] || m.role}: `), m.text, el("span", { class: "muted small" }, ` ${fmtTime(m.createdAt)}`)))))
        : el("div", { class: "muted" }, "No conversations yet. Say “let's talk about …” to the AIPI."));
  }).catch(e => box.replaceChildren(el("span", { class: "muted" }, `Conversations unavailable: ${e && e.message ? e.message : e}`)));
  return box;
}

// Topic skills linked to this idea (e.g. "Flutter" for an app idea).
function relatedSkillsPanel(ideaId) {
  const box = el("div", {});
  api(`/ideas/${encodeURIComponent(ideaId)}/related-skills`).then(r => {
    if (!r.ok || !r.body.skills.length) return;
    box.replaceChildren(el("div", { class: "card" }, el("strong", {}, "Related skills"), el("ul", {}, ...r.body.skills.map(s => el("li", {}, el("a", { href: `#/skill/${encodeURIComponent(s.id)}` }, s.title), el("span", { class: "muted small" }, ` · ${s.status}`))))));
  });
  return box;
}
// "Make this a skill" card on the idea page, with live status.
function skillCard(ideaId) {
  const box = el("div", { class: "card skill-card" }, el("span", { class: "muted" }, "Checking skill…"));
  let timer = null;
  const load = async () => {
    clearTimeout(timer);
    if (!document.body.contains(box) && timer !== null) return;
    const r = await api(`/ideas/${encodeURIComponent(ideaId)}/skill`);
    if (!r.ok) { box.replaceChildren(errorBox(`GET /ideas/:id/skill failed (${r.status})`)); return; }
    const { skill, latestJob } = r.body;
    const notice = el("div", {});
    if (!skill) {
      const b = el("button", { onclick: async () => {
        b.disabled = true;
        const x = await api(`/ideas/${encodeURIComponent(ideaId)}/skill`, { method: "POST" });
        if (x.status === 202) await load();
        else { notice.replaceChildren(el("div", { class: "notice bad" }, `Could not create skill (HTTP ${x.status}): ${x.body?.error ?? ""}`)); b.disabled = false; }
      } }, "Make this a skill");
      box.replaceChildren(el("strong", {}, "Skill "), el("span", { class: "muted small" }, "A deep dive: more questions and sources, then a write-up built from verified facts."), el("div", { style: "margin-top:8px" }, b), notice);
      return;
    }
    const active = latestJob && (latestJob.status === "pending" || latestJob.status === "running");
    box.replaceChildren(el("strong", {}, "Skill: "), el("a", { href: `#/skill/${encodeURIComponent(skill.id)}` }, skill.title), " ", skillStatus(skill, latestJob),
      active ? el("div", { class: "small muted" }, `Deep dive ${latestJob.status} (v${latestJob.version}). The deep-dive worker must be running to process it.`) : null,
      skill.status === "failed" && skill.error ? el("div", { class: "small", style: "color:var(--bad)" }, skill.error) : null);
    if (active) timer = setTimeout(() => { if (document.body.contains(box)) load(); }, SKILL_POLL_MS);
  };
  load();
  return box;
}

let skillQuery = "";
async function skills() {
  const input = el("input", { type: "search", placeholder: "Search skills (title, summary, tags, content)…", class: "wide", value: skillQuery });
  const results = el("div", {}, el("p", { class: "muted" }, "Loading…"));
  let debounce = null;
  const load = async () => {
    const r = await api(`/skills${skillQuery ? `?q=${encodeURIComponent(skillQuery)}` : ""}`);
    if (!r.ok) { results.replaceChildren(errorBox(`GET /skills failed (${r.status})`)); return; }
    if (!r.body.length) { results.replaceChildren(el("p", { class: "muted" }, skillQuery ? "No skills match." : "No skills yet. Open an idea and press “Make this a skill”.")); return; }
    const groups = new Map();
    for (const s of r.body) { const t = s.topic || "uncategorized"; if (!groups.has(t)) groups.set(t, []); groups.get(t).push(s); }
    const ordered = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    results.replaceChildren(...ordered.map(([topic, list]) => el("section", { class: "topic" },
      el("h3", {}, topic, el("span", { class: "muted small" }, ` · ${list.length}`)),
      el("div", { class: "grid" }, list.map(s => el("a", { class: "card skill-tile", href: `#/skill/${encodeURIComponent(s.id)}` },
        el("div", { class: "tile-title" }, s.title),
        el("div", { class: "small" }, skillStatus(s, s.latestJob), el("span", { class: "muted" }, ` · ${s.facts} verified facts · ${s.sources} sources`)),
        s.summary ? el("div", { class: "small tile-summary" }, s.summary) : null,
        s.tags.length ? el("div", {}, s.tags.map(t => el("span", { class: "tag" }, t))) : null))))));
  };
  input.addEventListener("input", () => { clearTimeout(debounce); debounce = setTimeout(() => { skillQuery = input.value.trim(); load(); }, 250); });
  render(el("h2", {}, "Skills palace"), input, results);
  await load();
  input.focus();
}

// Mermaid is vendored locally (/dashboard/mermaid.min.js) and loaded on demand; securityLevel "strict".
let mermaidReady = null;
function loadMermaid() {
  if (!mermaidReady) mermaidReady = new Promise((resolve, reject) => {
    const sc = document.createElement("script");
    sc.src = "/dashboard/mermaid.min.js";
    sc.onload = () => { try { window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral", flowchart: { htmlLabels: false } }); resolve(window.mermaid); } catch (e) { reject(e); } };
    sc.onerror = () => reject(new Error("mermaid.min.js failed to load"));
    document.head.append(sc);
  });
  return mermaidReady;
}
let diagramSeq = 0;
function diagramBox(d) {
  const target = el("div", { class: "diagram" }, el("span", { class: "muted small" }, "Rendering diagram…"));
  const code = el("details", {}, el("summary", { class: "small muted" }, "Mermaid source"), el("pre", {}, d.mermaid));
  loadMermaid().then(async (m) => {
    const { svg } = await m.render(`skill-diagram-${++diagramSeq}`, d.mermaid);
    // Parse the (strict-mode, sanitized) SVG as XML and import the node; no HTML parsing of untrusted text.
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = doc.documentElement;
    if (root.nodeName.toLowerCase() !== "svg") throw new Error("renderer did not return SVG");
    target.replaceChildren(document.importNode(root, true));
  }).catch(e => target.replaceChildren(el("div", { class: "notice warn small" }, `Diagram could not be rendered (${e && e.message ? e.message : e}); source below.`)));
  return el("div", { class: "diagram-wrap" }, el("div", { class: "small" }, el("strong", {}, d.title), d.refs && d.refs.length ? el("span", { class: "muted" }, ` · uses ${d.refs.map(n => `F${n}`).join(", ")}`) : null), target, code);
}

function citeText(text) {
  // Renders "[F3]" citations as links to the fact anchors; everything else stays a text node.
  const parts = String(text || "").split(/(\[F\d+\])/g);
  return parts.map(p => { const m = /^\[F(\d+)\]$/.exec(p); return m ? el("a", { href: "#", class: "cite", onclick: (e) => { e.preventDefault(); document.getElementById(`fact-${m[1]}`)?.scrollIntoView({ behavior: "smooth", block: "center" }); } }, p) : p; });
}

async function skillDetail(id, version) {
  const r = await api(`/skills/${encodeURIComponent(id)}${version ? `?version=${encodeURIComponent(version)}` : ""}`);
  if (r.status === 404) return render(el("p", {}, el("a", { href: "#/skills" }, "← Skills")), errorBox("Skill or version not found"));
  if (!r.ok) return render(errorBox(`GET /skills/:id failed (${r.status})`));
  const d = r.body, s = d.skill, job = d.latestJob;
  const active = job && (job.status === "pending" || job.status === "running");
  const notice = el("div", {});
  const refresh = el("button", { disabled: active || null, onclick: async () => {
    refresh.disabled = true;
    const x = await api(`/skills/${encodeURIComponent(id)}/refresh`, { method: "POST" });
    if (x.status === 202) notice.replaceChildren(el("div", { class: "notice ok" }, `Refresh queued as version ${x.body.version}. The current version stays readable until it finishes.`));
    else if (x.status === 409) notice.replaceChildren(el("div", { class: "notice warn" }, "A deep dive is already running for this skill."));
    else { notice.replaceChildren(el("div", { class: "notice bad" }, `Could not refresh (HTTP ${x.status}).`)); refresh.disabled = false; }
  } }, "Refresh (new version)");
  const sec = (k) => d.sections.find(x => x.key === k);
  const kind = (x) => el("span", { class: `kind ${x.kind}` }, x.kind === "verified" ? "verified facts" : x.kind === "computed" ? "computed" : "synthesis");
  const head = (x) => el("h3", {}, x.title, " ", kind(x));
  const prose = (k) => { const x = sec(k); return x ? el("section", { class: "card" }, head(x), x.text ? el("p", { class: "prose" }, citeText(x.text)) : el("p", { class: "muted" }, "Nothing written.")) : null; };
  const list = (k, ordered) => { const x = sec(k); return x ? el("section", { class: "card" }, head(x), (x.items || []).length ? el(ordered ? "ol" : "ul", {}, x.items.map(i => el("li", {}, citeText(i)))) : el("p", { class: "muted" }, "None.")) : null; };
  const facts = sec("key_facts");
  const rel = (sec("related")?.items || [])[0] || { ideas: [], skills: [] };
  const viewingOld = d.viewVersion && d.viewVersion !== s.version;
  render(
    el("p", {}, el("a", { href: "#/skills" }, "← Skills")),
    el("h2", {}, s.title),
    el("div", { class: "card" },
      el("div", {}, skillStatus(s, job), el("span", { class: "muted small" }, ` · topic ${s.topic} · parent idea `), el("a", { href: `#/idea/${encodeURIComponent(d.idea.id)}` }, d.idea.title)),
      d.summary ? el("p", {}, d.summary) : null,
      d.tags.length ? el("div", {}, d.tags.map(t => el("span", { class: "tag" }, t))) : null,
      active ? el("div", { class: "small muted" }, `Deep dive ${job.status} for v${job.version}.`) : null,
      s.status === "failed" && s.error ? el("div", { class: "small", style: "color:var(--bad)" }, s.error) : null,
      el("div", { style: "margin-top:8px" }, refresh), notice),
    viewingOld ? el("div", { class: "notice warn" }, `You are viewing version ${d.viewVersion}. `, el("a", { href: `#/skill/${encodeURIComponent(id)}` }, `Go to current (v${s.version})`)) : null,
    !d.viewVersion ? el("div", { class: "card muted" }, "No completed version yet. The write-up appears here when the deep dive finishes.") : null,
    d.viewVersion ? [
      el("p", { class: "muted small" }, "Sections marked “synthesis” are the model’s write-up from the verified facts below (citations like [F2] point at them); only “Key facts” are quote-verified."),
      prose("overview"), prose("how_it_works"),
      facts ? el("section", { class: "card" }, head(facts), (facts.items || []).length ? facts.items.map(f => el("div", { class: "finding", id: `fact-${f.n}` },
        el("div", { class: "claim" }, `F${f.n}. `, f.claim), el("blockquote", {}, f.quote),
        el("div", { class: "small" }, safeLink(f.url, f.title || f.url), el("span", { class: "muted" }, ` · ${f.sourceType} · ${f.site}${f.question ? ` · Q: ${f.question}` : ""}`))))
        : el("p", { class: "muted" }, "No verified facts.")) : null,
      sec("diagrams") ? el("section", { class: "card" }, head(sec("diagrams")), el("p", { class: "muted small" }, "Generated from the verified facts and the synthesis; nodes that state a fact cite it as [F#]."),
        (sec("diagrams").items || []).map(diagramBox)) : null,
      list("practical_steps", true), list("open_questions", false),
      el("section", { class: "card" }, el("h3", {}, "Related ", el("span", { class: "kind computed" }, "embedding similarity")),
        el("div", {}, el("strong", {}, "Skills: "), rel.skills.length ? rel.skills.map((x, i) => [i ? ", " : "", el("a", { href: `#/skill/${encodeURIComponent(x.id)}` }, x.title), el("span", { class: "muted small" }, ` (${x.similarity})`)]) : el("span", { class: "muted" }, "none yet")),
        el("div", {}, el("strong", {}, "Ideas: "), rel.ideas.length ? rel.ideas.map((x, i) => [i ? ", " : "", el("a", { href: `#/idea/${encodeURIComponent(x.id)}` }, x.title), el("span", { class: "muted small" }, ` (${x.similarity})`)]) : el("span", { class: "muted" }, "none above threshold"))),
      d.sources.length ? el("section", { class: "card" }, el("h3", {}, `Sources (${d.sources.length})`),
        el("ul", {}, d.sources.map(x => el("li", {}, safeLink(x.url, x.title || x.url), el("span", { class: "muted small" }, ` · ${x.sourceType} · ${x.cited ? "cited in key facts" : "read, not cited"}`))))) : null
    ] : null,
    el("section", { class: "card" }, el("h3", {}, "Version history"),
      d.versions.length ? el("table", {}, el("tr", {}, el("th", {}, "version"), el("th", {}, "created"), el("th", {}, "verified facts"), el("th", {}, "duration")),
        d.versions.map(v => el("tr", {}, el("td", {}, v.version === d.viewVersion ? el("strong", {}, `v${v.version} (viewing)`) : el("a", { href: `#/skill/${encodeURIComponent(id)}@${v.version}` }, `v${v.version}`), v.version === s.version ? " current" : ""),
          el("td", {}, fmtTime(v.created_at)), el("td", {}, v.verifiedFacts ?? "—"), el("td", {}, v.total_ms != null ? `${Math.round(v.total_ms / 1000)} s` : "—"))))
        : el("p", { class: "muted" }, "No versions yet."))
  );
  if (active) refreshTimer = setTimeout(() => { if (location.hash.startsWith(`#/skill/${encodeURIComponent(id)}`)) route(); }, SKILL_POLL_MS);
}

// ---------- system status (M1; read-only, polls GET /system/status every 5 s while open) ----------
const STATUS_POLL_MS = 5000;
function fmtBytes(b) { if (b == null) return "—"; const u = ["B", "KB", "MB", "GB"]; let i = 0, v = b; while (v >= 1024 && i < 3) { v /= 1024; i++; } return `${v.toFixed(i >= 2 ? 1 : 0)} ${u[i]}`; }
function ago(ms) { if (!ms) return "never"; const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; }
function part(r, f) { return r && r.ok ? f(r.value) : errorBox(`unavailable: ${r && r.error ? r.error : "?"}`); }
function kv(rows) { return el("table", {}, ...rows.filter(Boolean).map(([k, v]) => el("tr", {}, el("th", {}, k), el("td", {}, v == null ? "—" : v)))); }
async function systemStatus() {
  const r = await api("/system/status");
  if (location.hash !== "#/status") return;
  if (!r.ok) { render(el("h2", {}, "Status"), errorBox(`GET /system/status failed (${r.status})`)); refreshTimer = setTimeout(() => { if (location.hash === "#/status") route(); }, STATUS_POLL_MS); return; }
  const s = r.body, v = s.voice || {};
  const services = el("div", { class: "card" }, el("h3", {}, "Services (launchd)"), part(s.services, rows => el("table", {},
    el("tr", {}, el("th", {}, "service"), el("th", {}, "state"), el("th", {}, "pid"), el("th", {}, "last exit")),
    ...rows.map(x => el("tr", {}, el("td", {}, x.name), el("td", {}, x.running ? pill("ok") : el("span", { class: "pill bad" }, x.loaded ? "stopped" : "not loaded")), el("td", {}, x.pid ?? "—"), el("td", {}, x.lastExit ?? "—")))
  )), el("div", { class: "small muted" }, `API pid ${s.api.pid}, up ${Math.round(s.api.uptimeS / 60)} min`),
    s.tasks ? part(s.tasks, c => el("div", { class: "small" }, el("a", { href: "#/tasks" }, "Tasks"), `: ${c.open} open, ${c.dueToday} due today, ${c.overdue} overdue`)) : null,
    s.calendar ? el("div", { class: "small muted" }, `Calendar: ${s.calendar.configured ? "connected (read-only)" : "not configured"}`) : null);
  const mem = s.memory;
  const memory = el("div", { class: "card" }, el("h3", {}, `Memory (${fmtBytes(mem.totalBytes)})`),
    part(mem.vm, m => kv([["free", fmtBytes(m.free)], ["active", fmtBytes(m.active)], ["inactive (reclaimable)", fmtBytes(m.inactive)], ["wired", fmtBytes(m.wired)], ["compressed", fmtBytes(m.compressed)]])),
    part(mem.swap, w => el("div", { class: "small" + (w.used > 1 << 30 ? "" : " muted") }, `swap used ${fmtBytes(w.used)} of ${fmtBytes(w.total)}`)),
    el("h4", {}, "Per component (RSS)"), part(mem.components, cs => el("table", {}, ...cs.map(c => el("tr", {}, el("td", {}, c.component), el("td", {}, fmtBytes(c.rssBytes)))))),
    el("div", { class: "small muted" }, "Ollama model memory is mostly Metal/GPU wired memory; see the model's size below."));
  const ollama = el("div", { class: "card" }, el("h3", {}, "Ollama"),
    el("h4", {}, "Loaded now"), part(s.ollama.loaded, ms => ms.length ? el("table", {}, ...ms.map(m => el("tr", {}, el("td", {}, m.name), el("td", {}, fmtBytes(m.sizeBytes)), el("td", { class: "small muted" }, `GPU ${fmtBytes(m.vramBytes)} · ctx ${m.contextLength ?? "?"} · unloads ${m.expiresAt ? fmtTime(m.expiresAt) : "?"}`)))) : el("div", { class: "muted" }, "none (idle; first request pays the load time)")),
    el("h4", {}, "Installed"), part(s.ollama.installed, ms => el("table", {}, ...ms.map(m => el("tr", {}, el("td", {}, m.name), el("td", {}, fmtBytes(m.sizeBytes)))))));
  const devs = Array.isArray(v.devices) ? v.devices : [];
  const voice = el("div", { class: "card" }, el("h3", {}, "Voice / AIPI device"),
    v.error ? el("div", { class: "muted" }, v.error) : el("div", {},
      kv([["voice service", v.running ? pill("ok") : el("span", { class: "pill bad" }, "not running")], ["models", `${v.voiceModel} · ${v.whisperModel} · ${v.piperVoice}`], ["engines warm", v.enginesWarmMs != null ? `${v.enginesWarmMs} ms` : null], ["status updated", ago(v.updatedAt)]]),
      devs.length ? devs.map(d => el("div", { class: "card" }, el("h4", {}, `Device ${d.id} `, d.connected ? pill("ok") : el("span", { class: "pill warn" }, "offline")),
        kv([["last heard", ago(d.lastHeardAt)], ["last utterance", ago(d.lastUtteranceAt)], ["connected since", d.connected ? fmtTime(d.connectedAt) : null], ["disconnected", d.connected ? null : fmtTime(d.disconnectedAt)],
          ["firmware", d.firmware ? [d.firmware.name, d.firmware.version, d.firmware.type, d.firmware.chip_model_name, d.firmware.idf_version].filter(Boolean).join(" · ") : null],
          ["hello features", d.hello ? JSON.stringify(d.hello.features || {}) : null],
          ["listen modes seen", Object.entries(d.listenModes || {}).map(([k, n]) => `${k} ×${n}`).join(", ") || null],
          ["wake word", d.wakeWord ? `"${d.wakeWord.text}" ${ago(d.wakeWord.at)}` : "not seen yet"],
          ["last abort (barge-in)", d.lastAbort ? `${d.lastAbort.reason || "?"} ${ago(d.lastAbort.at)}` : "none"],
          ["MCP tools", d.mcp ? (d.mcp.tools ? d.mcp.tools.map(t => t.name).join(", ") || "(none)" : d.mcp.error ? `error: ${d.mcp.error}` : "requested, no reply yet") : "firmware did not advertise MCP"]]))) : el("div", { class: "muted" }, "No device seen since the voice service started.")));
  const ts = Array.isArray(v.timings) ? v.timings : [];
  const sum = s.voiceSummary || {};
  const timings = el("div", { class: "card" }, el("h3", {}, "Voice timings (latest first)"),
    el("div", { class: "small muted" }, `median think ${sum.medianThinkMs ?? "—"} ms · first audio ${sum.medianFirstAudioMs ?? "—"} ms · total ${sum.medianTotalMs ?? "—"} ms over ${sum.samples || 0} turns`),
    ts.length ? el("table", {}, el("tr", {}, ...["when", "intent", "listen", "STT", "brain", "first audio", "speak", "total"].map(h => el("th", {}, h))),
      ...ts.slice(0, 12).map(t => el("tr", {}, el("td", {}, ago(t.at)), el("td", {}, t.intent || "—"), ...[t.listenMs, t.sttMs, t.brainMs, t.firstAudioMs, t.speakMs, t.totalMs].map(x => el("td", {}, x == null ? "—" : `${x}`))))) : el("div", { class: "muted" }, "No turns since the voice service restarted."));
  const d = s.db.ok ? s.db.value : null;
  const jobs = el("div", { class: "card" }, el("h3", {}, "Jobs & queues"), !d ? errorBox(s.db.error) : el("div", {},
    el("table", {}, el("tr", {}, el("th", {}, "type"), el("th", {}, "status"), el("th", {}, "count")), ...d.jobs.map(j => el("tr", {}, el("td", {}, j.type), el("td", {}, pill(j.status)), el("td", {}, j.count)))),
    el("div", { class: "small muted" }, `evaluation jobs: ${d.evaluationJobs.map(e => `${e.status} ${e.count}`).join(", ") || "none"}`),
    el("h4", {}, "Active"), d.active.length ? el("table", {}, ...d.active.map(j => el("tr", {}, el("td", {}, j.type), el("td", {}, pill(j.status)), el("td", {}, j.idea_title || "—"), el("td", { class: "small muted" }, `attempts ${j.attempts}`)))) : el("div", { class: "muted" }, "nothing queued or running"),
    el("h4", {}, "Inference lock"), d.inferenceLock.length ? el("table", {}, ...d.inferenceLock.map(l => el("tr", {}, el("td", {}, l.name), el("td", {}, l.lease_until > Date.now() ? `held by ${l.owner}` : "free")))) : el("div", { class: "muted" }, "free"),
    d.recentFailed.length ? [el("h4", {}, "Recent failures"), el("table", {}, ...d.recentFailed.map(f => el("tr", {}, el("td", {}, f.type), el("td", {}, fmtTime(f.completed_at)), el("td", { class: "small" }, f.error || ""))))] : null));
  const dives = el("div", { class: "card" }, el("h3", {}, "Deep dives"), !d ? null : el("div", {},
    d.deepDives.inProgress.length ? el("table", {}, ...d.deepDives.inProgress.map(x => el("tr", {}, el("td", {}, el("a", { href: `#/skill/${encodeURIComponent(x.id)}` }, x.title)), el("td", {}, pill(x.status))))) : el("div", { class: "muted" }, "none in progress"),
    d.deepDives.last ? el("div", { class: "small muted" }, `last: ${d.deepDives.last.idea_title || "?"} (${d.deepDives.last.status}, ${fmtTime(d.deepDives.last.completed_at)})`) : null));
  const turns = el("div", { class: "card" }, el("h3", {}, "Recent voice turns"), !d ? null : d.voiceTurns.length ? el("div", {}, ...d.voiceTurns.map(t => el("div", { class: `chat-msg ${t.role}` }, el("span", { class: "small muted" }, `${t.role === "user" ? "You" : "Bailey"} · ${fmtTime(t.created_at)} `), t.text))) : el("div", { class: "muted" }, "none"));
  const tutor = el("div", { class: "card" }, el("h3", {}, "Tutor sessions"), !d ? null : d.tutorSessions.length ? el("table", {}, el("tr", {}, ...["session", "channel", "idea", "tutor", "stack", "turns", "last activity"].map(h => el("th", {}, h))),
    ...d.tutorSessions.map(t => el("tr", {}, el("td", {}, t.channel === "web" ? el("a", { href: `#/chat/${encodeURIComponent(t.id)}` }, t.id.slice(0, 8)) : t.id.slice(0, 8)), el("td", {}, t.channel), el("td", {}, t.idea_title || "—"), el("td", {}, t.tutor_on ? pill("ok") : "off"), el("td", {}, t.stack || "—"), el("td", {}, t.turns ?? "—"), el("td", {}, fmtTime(t.last_activity_at))))) : el("div", { class: "muted" }, "none yet"));
  const logs = el("div", { class: "card" }, el("h3", {}, "Logs"), part(s.logs, ls => el("table", {}, ...ls.map(l => el("tr", {}, el("td", {}, l.name), el("td", {}, fmtBytes(l.bytes)), el("td", { class: "small muted" }, `${l.rotated} rotated (${fmtBytes(l.rotatedBytes)}) · ${ago(l.modifiedAt)}`))))));
  render(el("h2", {}, "Status ", el("span", { class: "small muted" }, `updated ${new Date(s.generatedAt).toLocaleTimeString()} · refreshes every 5 s`)),
    el("div", { class: "grid" }, services, voice, ollama, memory), el("div", { class: "grid" }, timings, jobs, dives), el("div", { class: "grid" }, turns, tutor, logs));
  refreshTimer = setTimeout(() => { if (location.hash === "#/status") route(); }, STATUS_POLL_MS);
}

// ---------- tasks ----------
async function tasksPage() {
  const r = await api("/tasks?status=all");
  if (location.hash !== "#/tasks") return;
  if (!r.ok) return render(el("h2", {}, "Tasks"), errorBox(`GET /tasks failed (${r.status})`));
  const { today, counts, tasks } = r.body;
  const patch = async (id, body) => { const x = await api(`/tasks/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!x.ok) alert(`Update failed (${x.status})`); route(); };
  const title = el("input", { type: "text", placeholder: "New task, e.g. call the plumber", maxlength: "300", style: "width:50%" });
  const due = el("input", { type: "text", placeholder: "due (optional): tomorrow, Friday, 2026-11-20", maxlength: "40" });
  const add = el("form", { class: "card", onsubmit: async (e) => { e.preventDefault(); if (!title.value.trim()) return;
    const x = await api("/tasks", JSON_POST({ title: title.value.trim(), ...(due.value.trim() ? { due: due.value.trim() } : {}) }));
    if (!x.ok) return alert(x.body && x.body.error ? x.body.error : `Add failed (${x.status})`); route(); } }, title, " ", due, " ", el("button", { type: "submit" }, "Add"));
  const row = t => el("tr", {},
    el("td", {}, el("input", { type: "checkbox", checked: t.status === "done" ? "checked" : null, onchange: () => patch(t.id, { status: t.status === "done" ? "open" : "done" }) })),
    el("td", { style: t.status === "done" ? "text-decoration:line-through;opacity:.6" : "" }, t.title),
    el("td", {}, t.due ? el("span", { class: t.overdue ? "pill bad" : t.due === today ? "pill running" : "small" }, t.overdue ? `overdue ${t.due}` : t.due === today ? "today" : t.due) : el("span", { class: "muted" }, "—")),
    el("td", { class: "small muted" }, t.source),
    el("td", {}, el("button", { onclick: () => { const d = prompt("Due date (YYYY-MM-DD, tomorrow, Friday) or empty to clear", t.due || ""); if (d !== null) patch(t.id, { due: d.trim() || null }); } }, "Due"), " ",
      el("button", { onclick: () => { const n = prompt("Rename task", t.title); if (n && n.trim()) patch(t.id, { title: n.trim() }); } }, "Rename"), " ",
      el("button", { onclick: () => { if (confirm(`Delete "${t.title}"?`)) patch(t.id, { status: "deleted" }); } }, "Delete")));
  const open = tasks.filter(t => t.status === "open"), done = tasks.filter(t => t.status === "done");
  render(el("h2", {}, "Tasks ", el("span", { class: "small muted" }, `${counts.open} open · ${counts.dueToday} due today · ${counts.overdue} overdue · ${counts.done} done`)),
    add, el("div", { class: "card" }, el("h3", {}, "Open"), open.length ? el("table", {}, ...open.map(row)) : el("div", { class: "muted" }, "Nothing open. Say “Bailey, add a task to …” or use the form.")),
    done.length ? el("div", { class: "card" }, el("h3", {}, "Done"), el("table", {}, ...done.slice(0, 30).map(row))) : null);
}


// ---------- command center ----------

function isLoopbackPage() {
  const h = location.hostname;
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
}

function pairPhoneCard() {
  if (!isLoopbackPage()) return null;
  const box = el("div", { class: "card cc-pair" });
  const start = async () => {
    const r = await api("/pair/start", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!r.ok) {
      box.replaceChildren(el("h3", {}, "Pair a phone"), errorBox((r.body && r.body.error) ? r.body.error : `Pairing failed (${r.status})`));
      return;
    }
    const b = r.body;
    const img = el("img", { class: "cc-pair-qr", alt: "Pairing QR code", width: "512", height: "512" });
    img.setAttribute("src", b.qrDataUrl);
    const cd = el("div", { class: "muted small" }, "");
    const tick = () => {
      if (location.hash !== "#/command" || !cd.isConnected) return;
      const left = (b.expiresAt || 0) - Date.now();
      if (left <= 0) { cd.textContent = "This code has expired. Start again to get a new one."; return; }
      const m = Math.floor(left / 60000);
      const s = Math.floor((left % 60000) / 1000);
      cd.textContent = "Expires in " + m + ":" + String(s).padStart(2, "0") + " · single use";
      setTimeout(tick, 1000);
    };
    box.replaceChildren(
      el("h3", {}, "Pair a phone"),
      el("p", { class: "muted small" }, "Scan this with Bailey on the S25, or type the code in Settings → Enter code manually. Valid for 5 minutes, one use."),
      img,
      el("div", { class: "cc-pair-code", "aria-label": "Pairing code" }, b.code),
      cd,
      el("button", { class: "secondary", type: "button", onclick: start }, "New code")
    );
    tick();
  };
  box.append(
    el("h3", {}, "Pair a phone"),
    el("p", { class: "muted small" }, "Generate a one-time QR code for the S25. Only available on this Mac (127.0.0.1)."),
    el("button", { type: "button", onclick: start }, "Pair a phone")
  );
  return box;
}

function ccCountdown(ms) {
  if (ms == null || !Number.isFinite(ms)) return "reset time unknown";
  if (ms <= 0) return "reset is due";
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `resets in ${d}d ${h}h` : h > 0 ? `resets in ${h}h ${m}m` : `resets in ${m}m`;
}
function ccCreditsTile(u) {
  if (!u) return el("div", { class: "card cc-credits" }, el("h3", {}, "Credits"), el("div", { class: "muted" }, "No usage snapshot yet. Record one when you get a usage report."));
  const tone = u.tone || (u.percentUsed > 95 ? "red" : u.percentUsed > 80 ? "amber" : "cyan");
  const left = u.resetsInMs;
  return el("div", { class: "card cc-credits" }, el("h3", {}, "Credits"),
    el("div", { class: "cc-gauge " + tone, style: `--p:${Math.max(0, Math.min(100, u.percentUsed))}` }, el("span", {}, `${u.percentUsed}%`)),
    el("div", { style: "text-align:center" }, el("div", {}, "of weekly limit used"),
      el("div", { class: "small", id: "cc-credits-cd" }, ccCountdown(left)),
      el("div", { class: "small" }, `Extra credits: $${Number(u.extraCreditsUsd).toFixed(2)}`),
      el("div", { class: "muted small" }, "as of ", ccWhen(u.asOf)),
      el("div", { class: "muted small" }, u.note || "This weekly limit is shared with Richard's other apps.")));
}


const CC_STATUSES = ["active", "planned", "blocked", "testing", "paused", "done", "unknown"];
function ccWhen(ms) { return ms == null ? "—" : fmtTime(ms); }
function ccEventLine(e) {
  const start = new Date(e.start);
  const time = e.allDay ? "all day" : start.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });
  return el("div", { class: "cc-cal-item" }, el("strong", {}, e.title), " ", el("span", { class: "muted small" }, time), e.location ? el("div", { class: "muted small" }, e.location) : null);
}
function ccCalCard(title, configured, events, stale, emptyMsg, error) {
  return el("div", { class: "card" }, el("h3", {}, title),
    !configured ? el("div", { class: "muted" }, "Calendar is not connected.") :
      error && !events.length ? el("div", { class: "muted" }, "Calendar is unavailable right now.") :
        events.length ? el("div", {}, ...events.map(ccEventLine)) : el("div", { class: "muted" }, emptyMsg),
    stale ? el("div", { class: "muted small" }, "Calendar data may be out of date.") : null);
}
function ccMeter(id, label, pct, detail) {
  const hot = pct >= 90, warn = pct >= 70;
  const fill = el("div", { class: "cc-meter-fill" + (hot ? " hot" : warn ? " warn" : ""), id, style: `width:${Math.max(0, Math.min(100, pct))}%` });
  return el("div", {}, el("div", { class: "small", style: "display:flex;justify-content:space-between" }, el("span", {}, label), el("span", { class: "muted", id: id + "-lbl" }, detail)),
    el("div", { class: "cc-meter-track" }, fill));
}
function ccApplyHost(h) {
  if (!h || !h.cpu) return;
  const fill = document.getElementById("cc-cpu"), lbl = document.getElementById("cc-cpu-lbl");
  const mfill = document.getElementById("cc-mem"), mlbl = document.getElementById("cc-mem-lbl");
  if (fill) { fill.style.width = Math.max(0, Math.min(100, h.cpu.loadPct)) + "%"; fill.className = "cc-meter-fill" + (h.cpu.loadPct >= 90 ? " hot" : h.cpu.loadPct >= 70 ? " warn" : ""); }
  if (lbl) lbl.textContent = `${h.cpu.loadPct}% · load ${h.cpu.load1.toFixed(2)} / ${h.cpu.cores} cores (1 min)`;
  if (mfill) { mfill.style.width = Math.max(0, Math.min(100, h.memory.usedPct)) + "%"; mfill.className = "cc-meter-fill" + (h.memory.usedPct >= 90 ? " hot" : h.memory.usedPct >= 70 ? " warn" : ""); }
  if (mlbl) mlbl.textContent = `${h.memory.usedPct}% · ${(h.memory.usedBytes/1073741824).toFixed(1)} / ${(h.memory.totalBytes/1073741824).toFixed(1)} GB`;
}
async function commandCenterPage() {
  const r = await api("/command-center");
  if (location.hash !== "#/command") return;
  if (!r.ok) return render(el("h2", {}, "Command Center"), errorBox(`GET /command-center failed (${r.status})`));
  const d = r.body;
  const counts = d.counts || {};
  const taskC = counts.tasks || {};
  const projC = counts.projects || {};
  const skillC = counts.skills || {};
  const counter = (n, l) => el("div", { class: "card cc-counter" }, el("div", { class: "n" }, String(n ?? 0)), el("div", { class: "l" }, l));
  const selected = { id: null };

  const patchProject = async (id, body) => {
    const x = await api(`/projects/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!x.ok) return alert(x.body && x.body.error ? x.body.error : `Update failed (${x.status})`);
    if (location.hash === "#/command") commandCenterPage();
  };

  const projectRow = (p) => {
    const status = el("select", { "aria-label": "Status for " + p.name, onchange: () => patchProject(p.id, { status: status.value }) },
      ...CC_STATUSES.map(s => el("option", { value: s, selected: p.status === s ? "selected" : null }, s)));
    const next = el("input", { type: "text", maxlength: "500", value: p.nextStep || "", placeholder: "Next step" });
    return el("tr", { class: "cc-proj-row" },
      el("td", {}, el("strong", {}, p.name), p.description ? el("div", { class: "muted small" }, p.description) : null,
        p.repo ? el("div", { class: "small" }, el("a", { href: p.repo, target: "_blank", rel: "noopener noreferrer" }, p.repo.replace(/^https?:\/\//, ""))) : null,
        p.lastCommitAt ? el("div", { class: "muted small" }, "Last commit ", ccWhen(p.lastCommitAt)) : el("div", { class: "muted small" }, "No local git history")),
      el("td", {}, status),
      el("td", {}, next, " ", el("button", { class: "secondary", type: "button", onclick: () => patchProject(p.id, { nextStep: next.value.trim() || null }) }, "Save")),
      el("td", { class: "small muted" }, p.recency && p.recency.source === "git" ? `git, ${p.recency.days}d` : p.recency && p.recency.source === "edit" ? `edited, ${p.recency.days}d` : "no date"),
      el("td", {}, el("button", { class: "secondary", type: "button", onclick: () => { if (confirm(`Remove "${p.name}" from the list?`)) patchProject(p.id, { status: "deleted" }); } }, "Remove")));
  };

  const detailBox = el("div", { class: "card cc-detail", hidden: "hidden" });
  const showTower = (t) => {
    selected.id = t.id;
    detailBox.hidden = false;
    detailBox.replaceChildren(
      el("h3", {}, t.name),
      el("div", {}, el("span", { class: `pill ${t.status}` }, t.status)),
      t.description ? el("p", { class: "small" }, t.description) : null,
      el("div", { class: "small" }, "Next: ", t.nextStep || el("span", { class: "muted" }, "not set")),
      el("div", { class: "muted small" }, `Activity: ${t.activity} (ideas ${t.ideaCount}, git commits in 90 days ${t.commits90d})`),
      t.lastCommitAt ? el("div", { class: "muted small" }, "Last commit ", ccWhen(t.lastCommitAt)) : el("div", { class: "muted small" }, "No local git history"),
      t.recency && t.recency.source === "none" ? el("div", { class: "muted small" }, "No activity date yet — color is muted until you edit this project or a local repo is linked.") : null,
      t.repo ? el("div", { class: "small" }, el("a", { href: t.repo, target: "_blank", rel: "noopener noreferrer" }, t.repo)) : null
    );
  };

  const city = el("div", { class: "cc-city" });
  const stage = el("div", { class: "cc-stage" }, el("div", { class: "cc-floor" }));
  const towers = d.city || [];
  if (!towers.length) {
    city.append(el("div", { class: "muted", style: "padding:24px" }, "No projects to show in the city."));
  } else {
    const maxA = Math.max(1, ...towers.map(t => t.activity || 0));
    const cols = Math.ceil(Math.sqrt(towers.length));
    towers.forEach((t, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      const h = 28 + Math.round(((t.activity || 0) / maxA) * 140);
      const tone = (t.recency && t.recency.tone) || "muted";
      const tw = el("div", { class: "cc-tower cc-tone-" + tone, tabindex: "0", role: "button", title: t.name, style: `left:${18 + col * 18}%; top:${18 + row * 28}%; height:${h}px`,
        onclick: () => showTower(t), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showTower(t); } } },
        el("div", { class: "cc-face s" }), el("div", { class: "cc-face e" }), el("div", { class: "cc-face top" }),
        el("div", { class: "cc-label" }, t.name));
      stage.append(tw);
    });
    city.append(stage, detailBox);
  }

  const feedKind = { task_created: "Task added", task_completed: "Task done", memory: "Memory", conversation: "Conversation" };
  const feed = (d.feed || []).length
    ? el("div", { class: "cc-feed" }, ...d.feed.map(f => el("div", { class: "cc-feed-item" },
        el("span", { class: "muted small" }, ccWhen(f.at), " · ", feedKind[f.kind] || f.kind),
        el("div", {}, f.href ? el("a", { href: f.href }, f.title) : f.title),
        f.detail ? el("div", { class: "muted small" }, f.detail) : null)))
    : el("div", { class: "muted" }, "No recent activity yet.");

  const skills = (d.skills || []).length
    ? el("div", { class: "cc-skills" }, ...d.skills.map(s => el("div", { class: "cc-skill" },
        el("div", {}, el("a", { href: `#/skill/${encodeURIComponent(s.id)}` }, s.title), s.summary ? el("div", { class: "muted small" }, s.summary) : null),
        el("span", { class: `pill ${s.status}` }, `${s.status} · v${s.version}`))))
    : el("div", { class: "muted" }, "No skills yet.");

  const projects = d.projects || [];
  const addName = el("input", { type: "text", maxlength: "200", placeholder: "New project name" });
  const addForm = el("form", { onsubmit: async (e) => {
    e.preventDefault(); if (!addName.value.trim()) return;
    const x = await api("/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: addName.value.trim(), status: "unknown" }) });
    if (!x.ok) return alert(x.body && x.body.error ? x.body.error : `Add failed (${x.status})`);
    commandCenterPage();
  } }, addName, " ", el("button", { type: "submit" }, "Add project"));

  const host = d.host || { cpu: { loadPct: 0, load1: 0, cores: 0 }, memory: { usedPct: 0, usedBytes: 0, totalBytes: 0 } };

  render(
    el("h2", {}, "Command Center ", el("span", { class: "muted small" }, ccWhen(d.generatedAt))),
    pairPhoneCard(),
    el("div", { class: "cc-counters" },
      counter(taskC.open ?? 0, "Open tasks"),
      counter(taskC.dueToday ?? 0, "Due today"),
      counter(taskC.overdue ?? 0, "Overdue"),
      counter(projC.open ?? 0, "Projects"),
      counter(counts.ideas ?? 0, "Ideas"),
      counter(skillC.ready ?? 0, "Skills ready"),
      counter(counts.memories ?? 0, "Memories"),
      counter(counts.conversations ?? 0, "Conversations")),
    ccCreditsTile(d.usage),
    el("div", { class: "cc-row" },
      ccCalCard("Today", d.calendar && d.calendar.configured, (d.calendar && d.calendar.today) || [], d.calendar && d.calendar.stale, "Nothing on the calendar today.", d.calendar && d.calendar.error),
      ccCalCard("Tomorrow", d.calendar && d.calendar.configured, (d.calendar && d.calendar.tomorrow) || [], d.calendar && d.calendar.stale, "Nothing on the calendar tomorrow.", d.calendar && d.calendar.error)),
    el("div", { class: "card" }, el("h3", {}, "Projects"),
      projects.length ? el("table", {}, el("tr", {}, el("th", {}, "Name"), el("th", {}, "Status"), el("th", {}, "Next step"), el("th", {}, "Recency"), el("th", {}, "")), ...projects.map(projectRow)) : el("div", { class: "muted" }, "No projects yet."),
      el("div", { style: "margin-top:10px" }, addForm)),
    el("div", { class: "card cc-city-wrap" }, el("h3", {}, "City"), el("div", { class: "muted small" }, "Each tower is a project. Height is real activity (linked ideas + git commits in the last 90 days). Color is recency: cyan under 7 days, amber 7–30, dark red over 30, muted if there is no activity date."), city),
    el("div", { class: "cc-row" },
      el("div", { class: "card" }, el("h3", {}, "Activity"), feed),
      el("div", {},
        el("div", { class: "card" }, el("h3", {}, "Neural Core"), skills),
        el("div", { class: "card" }, el("h3", {}, "Host"),
          el("div", { class: "cc-meters" },
            ccMeter("cc-cpu", "CPU load", host.cpu.loadPct, `${host.cpu.loadPct}% · load ${Number(host.cpu.load1).toFixed(2)} / ${host.cpu.cores} cores (1 min)`),
            ccMeter("cc-mem", "Memory", host.memory.usedPct, `${host.memory.usedPct}% · ${(host.memory.usedBytes/1073741824).toFixed(1)} / ${(host.memory.totalBytes/1073741824).toFixed(1)} GB`)),
          el("div", { class: "muted small" }, "Local os load average and memory, polled every 4 seconds. Not a precise per-core busy percent."))))
  );

  const usage = d.usage;
  const poll = async () => {
    if (location.hash !== "#/command") return;
    const h = await api("/command-center/host");
    if (h.ok) ccApplyHost(h.body);
    const cd = document.getElementById("cc-credits-cd");
    if (cd && usage && usage.resetsAtMs) cd.textContent = ccCountdown(usage.resetsAtMs - Date.now());
    refreshTimer = setTimeout(poll, 4000);
  };
  refreshTimer = setTimeout(poll, 4000);
}

// ---------- Bailey M3: voice-first dashboard (#/dashboard) + approvals queue (#/operations) ----------
// Real data only: /command-center, /tasks/briefing, /approvals, /health. Where nothing feeds a panel yet it says so.
// Voice is a visual placeholder until milestone 2. Approving or rejecting only RECORDS the decision; nothing is sent or run.
const BL_TZ = "America/Chicago";
const blTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: BL_TZ });
const blDay = (ms) => new Date(ms).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: BL_TZ });
function blWhen(ms) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const today = new Date().toLocaleDateString("en-US", { timeZone: BL_TZ });
  return new Date(ms).toLocaleDateString("en-US", { timeZone: BL_TZ }) === today ? blTime(ms) : `${blDay(ms)} ${blTime(ms)}`;
}
function blGreeting(d = new Date()) {
  const h = Number(d.toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: BL_TZ })) % 24;
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}
function blCard(label, right, ...body) {
  return el("div", { class: "bl-card" }, el("div", { class: "bl-h" }, el("span", { class: "bl-lbl" }, label), right != null ? el("span", { class: "bl-lbl" }, right) : null), ...body);
}
function blItem(dot, title, sub, href) {
  return el("div", { class: "bl-item" }, el("div", { class: "bl-dot " + (dot || "") }),
    el("div", {}, el("div", { class: "bl-title" }, href ? el("a", { href }, title) : title), sub ? el("div", { class: "bl-sub" }, sub) : null));
}
function blTopMeta(healthy) {
  const now = Date.now();
  return el("div", { class: "bl-topmeta" },
    el("span", {}, el("span", { class: "dot" + (healthy ? "" : " bad") }), `Local · ${location.port || "80"}`),
    el("span", {}, blDay(now)), el("strong", {}, `${blTime(now)} CT`));
}
const BL_KIND = { message: "Message", memory: "Remember", local_action: "Local action", ingest: "Ingest", other: "Other" };
const BL_SVG = "http://www.w3.org/2000/svg";
function blSvg(tag, attrs) { const n = document.createElementNS(BL_SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; }
function blVoiceRing() {
  // Static placeholder ring (milestone 2 wires real idle/listening/thinking/speaking states).
  const svg = blSvg("svg", { viewBox: "0 0 200 200", "aria-hidden": "true" });
  svg.append(blSvg("circle", { cx: 100, cy: 100, r: 92, fill: "none", stroke: "rgba(126,207,209,.10)", "stroke-width": 1 }),
    blSvg("circle", { cx: 100, cy: 100, r: 78, fill: "none", stroke: "rgba(126,207,209,.28)", "stroke-width": 1.5, "stroke-dasharray": "2 6" }),
    blSvg("circle", { cx: 100, cy: 100, r: 62, fill: "rgba(18,22,29,.9)", stroke: "rgba(232,236,241,.13)", "stroke-width": 1 }));
  return el("div", { class: "bl-ring" }, svg, el("div", { class: "center" }, el("span", {}, "Voice"), el("span", {}, "not connected")));
}
function blVoiceRail() {
  return el("div", { class: "bl-card bl-rail" },
    blVoiceRing(),
    el("h2", {}, "Jessica"),
    el("div", { class: "bl-sub" }, "ElevenLabs · eleven_v4 · swappable"),
    el("div", { style: "margin-top:10px" }, el("span", { class: "bl-flag" }, "Auto-listen: off"), el("span", { class: "bl-flag" }, "Barge-in: off")),
    el("div", { class: "bl-hint" }, "Voice arrives in milestone 2. Nothing is listening on this page yet."),
    el("div", { class: "bl-legend" }, el("span", { class: "on" }, "○ Idle"), el("span", {}, "○ Listening"), el("span", {}, "○ Thinking"), el("span", {}, "○ Speaking")));
}
function blTranscriptStrip(text) {
  return el("div", { class: "bl-strip", id: "bl-strip" }, el("span", { class: "bl-lbl" }, "Text only"),
    el("span", { class: "who" }, "Bailey"), el("span", { class: "txt" }, text || "—"), el("span", { class: "state" }, "Voice · milestone 2"));
}
function blRemoveStrip() { const s = document.getElementById("bl-strip"); if (s) s.remove(); }

async function baileyDashboardPage() {
  const [cr, br, ar, hr] = await Promise.all([api("/command-center"), api("/tasks/briefing"), api("/approvals?status=pending"), api("/health")]);
  if (location.hash !== "#/dashboard") return;
  if (!cr.ok) return render(errorBox(`GET /command-center failed (${cr.status})`));
  const d = cr.body;
  const brief = br.ok ? br.body : null;
  const pending = ar.ok ? ar.body.approvals : [];
  const now = new Date();

  // Briefing sentence built only from real data.
  const parts = [`${blGreeting(now)}, Richard. It is ${blTime(now.getTime())}.`];
  const sources = [];
  if (ar.ok) { sources.push("Approvals"); if (pending.length) parts.push(`${pending.length === 1 ? "One item is" : `${pending.length} items are`} waiting on your decision.`); }
  if (brief && brief.text) { sources.push("Tasks"); parts.push(brief.text); }
  const cal = d.calendar || { configured: false, today: [], tomorrow: [] };
  if (cal.configured) {
    sources.push("Calendar");
    const next = (cal.today || []).filter(e => e.allDay || Date.parse(e.end) > now.getTime())[0];
    if (next) parts.push(next.allDay ? `Today: ${next.title}.` : `Next on the calendar: ${next.title} at ${blTime(Date.parse(next.start))}.`);
    else parts.push("Nothing else is on the calendar today.");
  }
  const ask = pending.length ? "Shall I open the approvals queue, sir?" : null;
  const askEl = ask ? el("span", { class: "ask" }, ask) : null;
  const actions = ask ? el("div", { class: "bl-actions" },
    el("a", { class: "bl-btn", href: "#/operations" }, "Open approvals"),
    el("button", { class: "bl-btn ghost", type: "button", onclick: () => { askEl.remove(); actions.remove(); } }, "Not now")) : null;
  const briefing = el("div", { class: "bl-card" },
    el("div", { class: "bl-h" }, el("span", { class: "bl-lbl accent" }, `${blGreeting(now).replace("Good ", "")} briefing`), el("span", { class: "bl-lbl" }, `generated ${blTime(d.generatedAt)}`)),
    el("div", { class: "bl-quote" }, parts.join(" "), askEl),
    actions,
    el("div", { class: "bl-chips" }, el("span", { class: "bl-lbl" }, "Briefing sources"), ...(sources.length ? sources : ["none yet"]).map(s => el("span", { class: "bl-chip" }, s))));

  // Needs you: pending approvals + overdue / due-today tasks.
  const needs = [];
  for (const a of pending.slice(0, 5)) needs.push(blItem("warn", a.title, `${BL_KIND[a.kind] || a.kind} · proposed by ${a.proposedBy} · ${blWhen(a.createdAt)}`, "#/operations"));
  if (brief) {
    for (const t of brief.overdue || []) needs.push(blItem("alert", t.title, `Overdue · was due ${t.due}`, "#/tasks"));
    for (const t of brief.dueToday || []) needs.push(blItem("", t.title, "Task due today", "#/tasks"));
  }
  const needsCard = blCard("Needs you", String(needs.length),
    needs.length ? el("div", {}, ...needs) : el("div", { class: "bl-empty" }, ar.ok && br.ok ? "Nothing needs you right now." : "Could not load approvals or tasks."),
    pending.length > 5 ? el("div", { class: "bl-sub" }, el("a", { href: "#/operations" }, `+${pending.length - 5} more in Operations`)) : null);

  // Today: real calendar events (today, then tomorrow).
  const evLine = (e, dayLabel) => blItem(dayLabel ? "idle" : "ok", `${e.allDay ? "All day" : blTime(Date.parse(e.start))} · ${e.title}`, [dayLabel, e.location].filter(Boolean).join(" · ") || null);
  const todayBody = !cal.configured ? el("div", { class: "bl-empty" }, "Calendar is not connected.")
    : cal.error && !(cal.today || []).length && !(cal.tomorrow || []).length ? el("div", { class: "bl-empty" }, "Calendar is unavailable right now.")
    : el("div", {},
        ...((cal.today || []).length ? cal.today.map(e => evLine(e, null)) : [el("div", { class: "bl-empty" }, "Nothing on the calendar today.")]),
        ...(cal.tomorrow || []).slice(0, 3).map(e => evLine(e, "Tomorrow")),
        cal.stale ? el("div", { class: "bl-sub" }, "Calendar data may be out of date.") : null);
  const todayCard = blCard("Today", blDay(now.getTime()), todayBody);

  // Projects: cards replace the towers (towers stay on #/command until cutover).
  const projects = d.projects || [];
  const recency = (p) => p.recency && p.recency.source === "git" ? `git activity ${p.recency.days}d ago` : p.recency && p.recency.source === "edit" ? `edited ${p.recency.days}d ago` : "no activity date";
  const projCard = blCard("Projects", "Local status",
    projects.length ? el("div", { class: "bl-projects" }, ...projects.map(p => el("div", { class: "bl-proj" },
      el("span", { class: `bl-pill ${p.status}` }, p.status),
      el("h3", {}, p.name),
      el("div", { class: "bl-sub" }, p.nextStep || p.description || "No next step set."),
      el("div", { class: "bl-sub" }, recency(p)))))
      : el("div", { class: "bl-empty" }, "No projects yet."),
    el("div", { class: "bl-sub", style: "margin-top:8px" }, el("a", { href: "#/command" }, "Edit projects in Command")));

  // System + credits (real manual usage snapshot; ElevenLabs not tracked locally yet).
  const u = d.usage;
  const host = d.host;
  const sys = blCard("System · credits", null,
    u ? el("div", {},
        el("div", { class: "bl-kv" }, el("span", {}, "Weekly assistant usage"), el("span", { class: "v" }, `${u.percentUsed}%`)),
        el("div", { class: "bl-meter" }, el("div", { class: u.tone === "red" ? "red" : u.tone === "amber" ? "amber" : "", style: `width:${Math.max(0, Math.min(100, u.percentUsed))}%` })),
        el("div", { class: "bl-sub" }, `Snapshot as of ${blWhen(u.asOf)} · ${u.source}`),
        u.resetsAtMs && u.resetsAtMs < Date.now() ? el("div", { class: "bl-sub", style: "color:var(--bl-warn)" }, `The weekly reset (${blWhen(u.resetsAtMs)}) has passed, so this snapshot is out of date. Record a new one with POST /usage-snapshot.`) : null)
      : el("div", { class: "bl-empty" }, "No usage snapshot recorded yet."),
    el("div", { class: "bl-kv" }, el("span", {}, "ElevenLabs characters"), el("span", { class: "v" }, "not tracked yet")),
    host ? el("div", { class: "bl-kv" }, el("span", {}, "Mac mini load / memory"), el("span", { class: "v" }, `${host.cpu.loadPct}% · ${host.memory.usedPct}%`)) : null,
    el("div", { class: "bl-box" }, hr.ok ? `Second Brain healthy on this Mac mini · Fastify · SQLite · ${location.host} · local only` : `Health check failed (${hr.status})`,
      el("div", {}, `${(d.counts || {}).ideas ?? 0} ideas · ${(d.counts || {}).memories ?? 0} memories · ${((d.counts || {}).skills || {}).ready ?? 0} skills ready`)));

  const team = blCard("Team · voice", null,
    el("div", { class: "bl-empty" }, "Bot team status isn't connected to the Second Brain yet, so nothing is shown here rather than guessed."),
    el("div", { class: "bl-sub" }, "Proposals from any bot appear in Operations as soon as they are posted to /approvals."));

  blRemoveStrip();
  render(blTopMeta(hr.ok),
    el("div", { class: "bl-grid" },
      el("div", { class: "bl-col" }, blVoiceRail()),
      el("div", { class: "bl-col" }, briefing, el("div", { class: "bl-split" }, needsCard, todayCard), projCard),
      el("div", { class: "bl-col" }, sys, team)));
  document.body.append(blTranscriptStrip(parts.join(" ")));
  refreshTimer = setTimeout(() => { if (location.hash === "#/dashboard") baileyDashboardPage(); }, 30000);
}

let blOpsNotice = null;
async function operationsPage() {
  const [pr, dr, cr] = await Promise.all([api("/approvals?status=pending"), api("/approvals?status=all&limit=40"), api("/command-center")]);
  if (location.hash !== "#/operations") return;
  if (!pr.ok) return render(errorBox(`GET /approvals failed (${pr.status})`));
  const pending = pr.body.approvals;
  const decided = (dr.ok ? dr.body.approvals : []).filter(a => a.status !== "pending").sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)).slice(0, 10);

  const decide = async (a, to, btns) => {
    btns.forEach(b => { b.disabled = true; });
    const r = await api(`/approvals/${encodeURIComponent(a.id)}/${to}`, JSON_POST({}));
    if (r.ok) blOpsNotice = el("div", { class: "notice ok" }, `${to === "approve" ? "Approved" : "Rejected"}: ${a.title}. Recorded only — nothing was sent or run.`);
    else if (r.status === 409) blOpsNotice = el("div", { class: "notice warn" }, `"${a.title}" was already ${r.body && r.body.approval ? r.body.approval.status : "decided"}; nothing changed.`);
    else blOpsNotice = el("div", { class: "notice bad" }, `Could not record the decision (HTTP ${r.status}).`);
    operationsPage();
  };
  const card = (a) => {
    const approve = el("button", { class: "bl-btn", type: "button" }, "Approve");
    const reject = el("button", { class: "bl-btn ghost", type: "button" }, "Reject");
    approve.addEventListener("click", () => decide(a, "approve", [approve, reject]));
    reject.addEventListener("click", () => decide(a, "reject", [approve, reject]));
    return el("div", { class: "bl-appr" },
      el("div", { class: "row1" }, el("span", { class: "bl-title" }, a.title), el("span", { class: `bl-pill ${a.kind}` }, BL_KIND[a.kind] || a.kind)),
      a.detail ? el("div", { class: "detail" }, a.detail) : null,
      el("div", { class: "bl-sub" }, `Proposed by ${a.proposedBy}${a.source ? ` · ${a.source}` : ""} · ${blWhen(a.createdAt)}`),
      el("div", { class: "bl-actions" }, approve, reject));
  };
  const queue = blCard("Approvals queue", "Draft-first",
    blOpsNotice,
    pending.length ? el("div", {}, ...pending.map(card)) : el("div", { class: "bl-empty" }, "No proposals waiting. When Bailey or a bot drafts something that needs your OK, it shows up here."),
    el("div", { class: "bl-h", style: "margin-top:14px" }, el("span", { class: "bl-lbl" }, "Decided recently"), null),
    decided.length ? el("div", {}, ...decided.map(a => blItem(a.status === "approved" ? "ok" : "idle", `${a.status === "approved" ? "Approved" : "Rejected"}: ${a.title}`, `${BL_KIND[a.kind] || a.kind} · ${blWhen(a.decidedAt)}`)))
      : el("div", { class: "bl-empty" }, "No decisions yet."));
  blOpsNotice = null;

  // Activity: existing Command Center feed (tasks, memories, conversations) + approval events.
  const kinds = { task_created: "Task added", task_completed: "Task done", memory: "Memory saved", conversation: "Conversation" };
  const events = [];
  for (const f of (cr.ok ? cr.body.feed : []) || []) events.push({ at: f.at, title: f.title, sub: [kinds[f.kind] || f.kind, f.detail].filter(Boolean).join(" · "), href: f.href, idle: false });
  for (const a of dr.ok ? dr.body.approvals : []) {
    events.push({ at: a.createdAt, title: `${a.proposedBy} proposed: ${a.title}`, sub: `${BL_KIND[a.kind] || a.kind} · approvals queue`, href: null, idle: false });
    if (a.decidedAt) events.push({ at: a.decidedAt, title: `You ${a.status}: ${a.title}`, sub: "Decision recorded · nothing executed", href: null, idle: true });
  }
  events.sort((x, y) => y.at - x.at);
  const timeline = blCard("Agent activity", "Local data",
    events.length ? el("div", { class: "bl-tl" }, ...events.slice(0, 25).map(e => el("div", { class: "bl-tl-item" + (e.idle ? " idle" : "") },
      el("div", { class: "bl-tl-time" }, blWhen(e.at)), el("div", { class: "bl-tl-dot" }),
      el("div", {}, el("div", { class: "bl-title" }, e.href ? el("a", { href: e.href }, e.title) : e.title), e.sub ? el("div", { class: "bl-sub" }, e.sub) : null))))
      : el("div", { class: "bl-empty" }, cr.ok ? "No recent activity yet." : `Could not load activity (HTTP ${cr.status}).`),
    el("div", { class: "bl-sub", style: "margin-top:8px" }, "Worker job events are not in this timeline yet; see Jobs and Status."));

  blRemoveStrip();
  render(blTopMeta(true),
    el("div", { class: "bl-card bl-opsbar" },
      el("div", {}, el("div", { class: "bl-lbl accent" }, "Daily ops"), el("div", { class: "big" }, `${pending.length} ${pending.length === 1 ? "item" : "items"} waiting on your decision`)),
      el("div", { class: "bl-flow" }, el("span", { class: "step" }, "Bots & Bailey"), "→", el("span", { class: "step" }, "Second Brain"), "→", el("span", { class: "step on" }, "You approve")),
      el("div", { class: "right" }, el("div", { class: "bl-lbl" }, "Ask before acting"), "Nothing is sent or run until you say so. In this version, approving only records your decision.")),
    el("div", { class: "bl-ops" }, queue, timeline));
  refreshTimer = setTimeout(() => { if (location.hash === "#/operations") operationsPage(); }, 15000);
}

// ---------- router ----------
async function route() {
  clearTimeout(refreshTimer);
  if (location.hash !== "#/ideas") lastAddNotice = null;
  const h = location.hash || "#/";
  document.body.classList.toggle("command-center", h === "#/command");
  document.body.classList.toggle("bailey", h === "#/dashboard" || h === "#/operations");
  if (h !== "#/dashboard") blRemoveStrip();
  document.querySelectorAll("nav a").forEach(a => a.classList.toggle("active",
    a.getAttribute("href") === h || (h.startsWith("#/idea/") && a.getAttribute("href") === "#/ideas") || (h.startsWith("#/skill/") && a.getAttribute("href") === "#/skills") || (h.startsWith("#/chat/") && a.getAttribute("href") === "#/chat")));
  try {
    if (h.startsWith("#/idea/")) await ideaDetail(decodeURIComponent(h.slice(7)));
    else if (h.startsWith("#/skill/")) { const [sid, ver] = decodeURIComponent(h.slice(8)).split("@"); await skillDetail(sid, ver); }
    else if (h === "#/skills") await skills();
    else if (h === "#/chat") await chatList();
    else if (h.startsWith("#/chat/")) await chatPage(decodeURIComponent(h.slice(7)));
    else if (h === "#/ideas") await ideas();
    else if (h === "#/jobs") await jobs();
    else if (h === "#/status") await systemStatus();
    else if (h === "#/command") await commandCenterPage();
    else if (h === "#/dashboard") await baileyDashboardPage();
    else if (h === "#/operations") await operationsPage();
    else if (h === "#/tasks") await tasksPage();
    else await overview();
  } catch (e) { render(errorBox(`Error: ${e && e.message ? e.message : e}`)); }
}
window.addEventListener("hashchange", route);
route();
