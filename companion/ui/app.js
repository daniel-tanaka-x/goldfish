// Goldfish Companion page. All wallet logic is in Rust (src-tauri); this only
// switches views and calls commands.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const VIEWS = ["unlock", "link", "wallet", "receive", "addresses", "send", "bump", "settings", "update", "show", "sign", "ready", "sent"];
let waiting = null; // txid of a signed transaction not broadcast yet
let current = null; // the linked wallet's overview
let showTimer = null;
let server = { url: "", proxy: "" };
// Private: Bitcoin's peer-to-peer network with compact block filters,
// through the Tor built into Dove. It's also what no setting means, so a
// public server (url "public") is only ever one picked in Settings.
const PRIVATE = { url: "p2p://", proxy: "tor" };
const PUBLIC = { url: "public", proxy: "" };
const modeOf = (s) =>
  s.url === PUBLIC.url ? "public" : !s.url || (s.url === PRIVATE.url && s.proxy === PRIVATE.proxy) ? "private" : "own";
const onNetwork = () => !server.url || server.url.startsWith("p2p");
// The top bar says how Dove finds payments, and who could see the wallet's
// addresses on the way.
const CONN = {
  private: ["i-shield", "Private · Tor", "Payments are found over Tor. No server sees your addresses."],
  own: ["i-server", "Your node", "Payments are found through your own node or server."],
  public: ["i-eye", "Public server", "This public server sees your addresses. Pick Private in Settings to stop that."],
};
function renderConn() {
  const mode = modeOf(server);
  const [icon, label, tip] = CONN[mode];
  $("conn").className = `pill conn ${mode}`;
  $("conn").title = tip;
  $("conn").setAttribute("aria-label", `${label}: ${tip}`);
  $("conn").querySelector("use").setAttribute("href", `#${icon}`);
  $("conn-label").textContent = label;
}
let hasPassword = false;
let frameTimer = null;
let scanning = false;
let fwTimer = null; // looks for Goldfish's RP2350 drive while Update is open
let fwRelease = null; // the checked release, once downloaded
let fwBusy = false; // copying: drive polls still in flight must not touch the button

// On a wide window the wallet stays put and every other screen opens as a
// dialog over it; on a narrow one each screen takes the whole window.
const wide = matchMedia("(min-width: 900px)");
let currentView = "link";
function layout() {
  const dialog = wide.matches && !!current && currentView !== "wallet" && currentView !== "link";
  for (const v of VIEWS) $("v-" + v).hidden = !(v === currentView || (dialog && v === "wallet"));
  document.body.classList.toggle("dialog-open", dialog);
  $("backdrop").hidden = !dialog;
  $("v-" + currentView).setAttribute("role", dialog ? "dialog" : "region");
}
wide.addEventListener("change", layout);
$("backdrop").onclick = () => show("wallet");
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("sign-menu").hidden) return menu(false);
  if (e.key === "Escape" && document.body.classList.contains("dialog-open")) show("wallet");
});

function show(view) {
  currentView = view;
  layout();
  if (view !== "sign") stopFrames();
  if (view !== "show") clearInterval(showTimer);
  if (view !== "update") clearInterval(fwTimer);
  if (view === "wallet") $("w-waiting").hidden = !waiting;
  if (scanning) stopScan();
  error("");
  window.scrollTo(0, 0);
}

// Errors in words a person can act on, with the technical detail under it,
// shown under the open screen's header.
function friendly(raw) {
  const s = String(raw);
  if (/timed out|timeout|refused|unreachable|could not connect|failed to lookup|dns error|resolve|os error (101|110|111|113)|IoError|Minreq|HttpResponse|ConnectionReset|broken pipe|no peers|no answer from the network|tor didn't connect|^tor:/i.test(s))
    return [onNetwork()
      ? "Can't reach the Bitcoin network. Check your internet connection."
      : "Can't reach the server. Check your internet connection, or the server in Settings.", s];
  return [s.charAt(0).toUpperCase() + s.slice(1), ""];
}
function error(e) {
  const el = $("error");
  el.hidden = !e;
  if (!e) return;
  const [text, detail] = friendly(e);
  $("error-text").textContent = text;
  $("error-detail").textContent = detail;
  // the screen in front: the dialog when one is open, not the wallet behind it
  const open = $("v-" + currentView);
  const bar = open?.querySelector(".bar");
  if (bar) bar.after(el);
  else if (open) open.prepend(el);
}
$("error-close").onclick = () => error("");

async function call(cmd, args) {
  error("");
  try {
    return await invoke(cmd, args);
  } catch (e) {
    error(e);
    throw e;
  }
}

// Amounts as Goldfish shows them: BIP177 ₿ (whole sats), BTC underneath.
const btc = (sat) => "₿" + Math.abs(sat).toLocaleString("en-US");
const inBtc = (sat) => (sat / 1e8).toFixed(8) + " BTC";
const fingerprint = (fp) => fp.slice(0, 4) + " " + fp.slice(4);
const groups = (a) => a.match(/.{1,4}/g).join(" ");
// "14:02" today, "26 Nov" this year, "26 Nov 2025" before
function when(t) {
  if (!t) return "";
  const d = new Date(t * 1000);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
// "4/11" padded to " 4/11" with a figure space, so the caption keeps its width
const partOf = (f) => String(f.part).padStart(String(f.total).length, "\u2007") + "/" + f.total;
const shortId = (id) => id.slice(0, 8) + "…" + id.slice(-4);

function button(el, label, busy) {
  el.disabled = busy;
  el.querySelector("span").textContent = label;
}

// ---- link
async function startScan(mode) {
  await stopScan();
  await call("scan_start", { mode });
  scanning = true;
  camera(true);
}
async function stopScan() {
  camera(false);
  if (!scanning) return;
  scanning = false;
  await invoke("scan_stop");
}

// ---- camera preview
function camera(on) {
  // only the camera box of the screen in front: Link and Review each have one
  for (const c of document.querySelectorAll(".cam, .cam-cancel, .cam-msg")) c.hidden = true;
  if (on) for (const c of $("v-" + currentView).querySelectorAll(".cam, .cam-cancel")) c.hidden = false;
  // on Link, the camera takes the steps' place (the multisig panel keeps its own)
  if ($("link-ms").hidden && $("link-paste").hidden) $("link-intro").hidden = on;
  $("sign-show").hidden = on;
  if (!on) {
    button($("link-scan"), "Scan QR", false);
    button($("ms-scan"), "Scan a key or descriptor", false);
    button($("sign-scan"), $("sign-scan").dataset.label || "Scan signed QR", false);
  }
}
for (const b of document.querySelectorAll(".cam-cancel")) b.onclick = () => stopScan();
listen("preview", ({ payload: p }) => {
  const canvas = $("v-" + currentView).querySelector(".cam:not([hidden]) canvas");
  if (!canvas) return;
  canvas.width = p.width;
  canvas.height = p.height;
  const ctx = canvas.getContext("2d");
  const grey = atob(p.grey);
  const img = ctx.createImageData(p.width, p.height);
  for (let i = 0; i < grey.length; i++) {
    const v = grey.charCodeAt(i);
    img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v;
    img.data[4 * i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  for (const code of p.codes) {
    ctx.strokeStyle = code.read ? "#15803D" : "#0A7ED0";
    ctx.beginPath();
    code.corners.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.stroke();
  }
});

// Labels and frozen coins (fork): kept with the settings, so they're
// locked with the password too. Shown wherever a tx, address or coin is.
let notes = { labels: {}, frozen: [] };
const labelOf = (kind, id) => notes.labels[`${kind}:${id}`] || "";
const isFrozen = (outpoint) => notes.frozen.includes(outpoint);
async function loadNotes() {
  try {
    notes = await invoke("notes");
  } catch (_) {
    return;
  }
  if (current) renderOverview(current);
}
// Edit a label in place: `text` is the element showing it. Enter or leaving
// the field saves, Escape keeps the old one. Empty removes it.
function editLabel(text, kind, id, done) {
  const input = document.createElement("input");
  input.className = "label-edit";
  input.maxLength = 200;
  input.value = labelOf(kind, id);
  input.placeholder = kind === "tx" ? "Label, like “rent” or “from Alice”" : "Label, like “from the exchange”";
  input.onclick = (e) => e.stopPropagation();
  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    if (save && input.value.trim() !== labelOf(kind, id)) {
      try {
        await call("set_label", { kind, id, text: input.value });
        notes.labels[`${kind}:${id}`] = input.value.trim();
        if (!input.value.trim()) delete notes.labels[`${kind}:${id}`];
      } catch (_) {}
    }
    done();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  };
  input.onblur = () => finish(true);
  text.replaceWith(input);
  input.focus();
}
function labelButton(onclick) {
  const b = document.createElement("button");
  b.className = "label-btn";
  b.type = "button";
  b.title = "Label";
  b.setAttribute("aria-label", "Label");
  b.innerHTML = `<svg><use href="#i-tag"/></svg>`;
  b.onclick = (e) => {
    e.stopPropagation();
    onclick();
  };
  return b;
}

function renderOverview(o) {
  current = o;
  // "2 of 3" (+ " multisig" where there's room), or the single key's fingerprint
  $("fp").textContent = o.multisig ? o.kind.replace(" multisig", "") : fingerprint(o.fingerprints[0]);
  $("fp-more").textContent = o.multisig ? " multisig" : "";
  $("fp-pill").classList.toggle("mono", !o.multisig);
  $("fp-pill").title = o.multisig ? o.kind : "Your signer's fingerprint";
  $("fp-pill").querySelector("use").setAttribute("href", o.multisig ? "#i-users" : "#i-fingerprint");
  $("w-show").hidden = !o.multisig;
  $("net").hidden = o.network === "bitcoin";
  $("net").textContent = o.network.charAt(0).toUpperCase() + o.network.slice(1); // "Signet"
  $("bal").textContent = btc(o.confirmed_sat);
  $("bal-btc").textContent = inBtc(o.confirmed_sat);
  $("bal-pending").hidden = !o.pending_sat;
  // unconfirmed, either way: incoming, or the change of our own send
  $("bal-pending").textContent = `${btc(o.pending_sat)} unconfirmed`;
  // A broadcast that reported an error can still have reached the network
  // (fork): once the wallet sees the transaction, nothing is waiting.
  if (waiting && o.txs.some((t) => t.txid === waiting)) waiting = null;
  $("w-waiting").hidden = !waiting;
  $("txs").replaceChildren(
    ...o.txs.map((t) => {
      const incoming = t.net_sat >= 0;
      const li = document.createElement("li");
      li.innerHTML = `<span class="ic"><svg><use href="#i-out"/></svg></span>
        <span class="what"><span></span><small></small></span><span class="right"><span class="amt"></span></span>`;
      if (t.can_bump) {
        const b = document.createElement("button");
        b.className = "bump";
        b.innerHTML = `<svg><use href="#i-zap"/></svg>Speed up`;
        b.onclick = (e) => {
          e.stopPropagation();
          openBump(t);
        };
        li.querySelector(".right").append(b);
      }
      if (incoming) {
        li.querySelector(".ic").classList.add("in");
        li.querySelector("use").setAttribute("href", "#i-in");
        li.querySelector(".amt").classList.add("in");
      }
      const kindText = (incoming ? "Received" : "Sent") + (t.confirmed ? "" : " · pending");
      const label = labelOf("tx", t.txid);
      // a label takes the first line; what it was moves to the second
      li.querySelector(".what span").textContent = label || kindText;
      li.querySelector(".what small").textContent = [
        label ? kindText : "",
        shortId(t.txid),
        when(t.time),
        !incoming && t.fee_rate ? `${t.fee_rate.toFixed(1)} sat/vB` : "",
      ].filter(Boolean).join(" · ");
      li.querySelector(".amt").textContent = (incoming ? "+" : "−") + btc(t.net_sat);
      li.querySelector(".what").after(
        labelButton(() => editLabel(li.querySelector(".what span"), "tx", t.txid, () => renderOverview(current))),
      );
      const url = explorerUrl(t.txid);
      li.classList.add("tx-link");
      if (url) {
        li.title = "View on mempool.space (in your browser, not over Tor)";
        li.onclick = () => window.__TAURI__.opener.openUrl(url).catch(error);
      } else {
        // links off (over Tor): the tap copies its mempool.space onion link,
        // for Tor Browser, or the bare ID where there's none
        const onion = onionUrl(t.txid);
        li.title = onion ? "Copy a link for Tor Browser (mempool.space's onion site)" : "Copy the transaction ID";
        li.onclick = async () => {
          const ok = await copyText(onion || t.txid);
          li.querySelector(".what small").textContent = !ok ? "Couldn't copy" : onion ? "Tor Browser link copied" : "Transaction ID copied";
          setTimeout(() => renderOverview(current), 1200);
        };
      }
      return li;
    }),
  );
  renderEmpty();
}

// What the Activity list says while it has nothing to list: still looking,
// nothing there, or the server out of reach.
let syncState = "idle"; // "syncing" | "ok" | "failed" | "idle"
const EMPTY = {
  syncing: {
    icon: "i-sync", spin: true,
    title: "Looking for transactions",
    text: "This can take a minute the first time.",
  },
  ok: {
    icon: "i-in",
    title: "No transactions yet",
    text: "Bitcoin you receive to this wallet shows up here.",
    actions: [["receive", "secondary", "i-in", "Receive"]],
  },
  failed: {
    icon: "i-cloud-off", tone: "warn",
    title: "Can't reach the server",
    text: "Your wallet is fine. Check your connection, or pick another server in Settings.",
    actions: [["retry", "secondary", "i-sync", "Try again"], ["settings", "link", null, "Settings"]],
  },
};
// On the peer-to-peer network: progress while syncing, and no mempool, so a
// payment shows once it's in a block.
let progress = null;
let syncStarted = 0;
// Time left from how fast the sync has gone so far; none until there's
// enough to go on.
function timeLeft() {
  const spent = (Date.now() - syncStarted) / 1000;
  if (!progress || progress.percent === null || progress.overall < 2 || spent < 20) return "";
  const s = (spent * (100 - progress.overall)) / progress.overall;
  if (s < 60) return "Less than a minute left";
  if (s < 3600) return `About ${Math.round(s / 60)} min left`;
  return `About ${Math.round(s / 360) / 10} h left`;
}
const STEP_NAME = {
  connecting: (p) => `Finding peers: ${p.peers} of ${p.peers_needed}`,
  headers: () => "Getting block headers",
  filters: () => "Getting block filters",
  checking: (p) => (p.first ? "Checking past blocks" : "Checking new blocks"),
};
const STEP_NO = { connecting: 1, headers: 2, filters: 3, checking: 4 };
// On the network: the step with its bar and percent, which step of how
// many, and the time left for the whole sync once there's enough to go on.
// Before anything can be measured the bar sweeps instead.
function syncCard() {
  const p = progress || { step: "connecting", percent: 0, height: 0, first: false, steps: 4, overall: 0, peers: 0, peers_needed: 2 };
  const measured = p.step !== "connecting" && p.percent !== null;
  const pct = p.percent === null ? `block ${p.height.toLocaleString("en-US")}` : measured ? `${p.percent}%` : "";
  const once = p.first && p.step === "checking" ? " · only needed once" : "";
  return `<span class="sync">
    <span class="sync-row"><b>${STEP_NAME[p.step](p)}</b><span>${pct}</span></span>
    <span class="sync-bar${measured ? "" : " busy"}"><i style="width:${measured ? Math.max(p.percent, 2) : 100}%"></i></span>
    <span class="sync-row sync-note"><span>Step ${STEP_NO[p.step]} of ${p.steps}${once}</span><span>${timeLeft()}</span></span>
  </span>`;
}
const NETWORK = {
  syncing: () => ({
    text: "",
    html: syncCard(),
    actions: progress?.step === "checking" && progress.first ? [["skip", "link", null, "Skip: this wallet is new"]] : undefined,
  }),
  ok: () => ({ text: "Bitcoin you receive shows up here once it's in a block." }),
  failed: () => ({ title: "Can't reach the Bitcoin network", text: "Your wallet is fine. Check your connection, or pick another option in Settings." }),
};
function renderEmpty() {
  const el = $("txs-empty");
  el.hidden = (current?.txs.length ?? 0) > 0;
  if (el.hidden) return;
  const base = EMPTY[syncState] || EMPTY.ok;
  const st = onNetwork() ? { ...base, ...(NETWORK[syncState] || NETWORK.ok)() } : base;
  el.innerHTML = `<span class="empty-badge${st.spin ? " spin" : ""}${st.tone ? " " + st.tone : ""}"><svg><use href="#${st.icon}"/></svg></span>
    <b>${st.title}</b>${st.text ? `<span>${st.text}</span>` : ""}${st.html || ""}
    ${st.actions ? `<span class="empty-actions">${st.actions
      .map(([act, cls, icon, label]) => `<button class="${cls}" data-act="${act}">${icon ? `<svg><use href="#${icon}"/></svg>` : ""}${label}</button>`)
      .join("")}</span>` : ""}`;
  for (const b of el.querySelectorAll("button"))
    b.onclick = () => ({ receive: () => $("w-receive").click(), retry: sync, settings: () => $("w-settings").click(), skip: skipScan })[b.dataset.act]();
}

function linked(o) {
  syncState = "syncing";
  renderOverview(o);
  loadNotes();
  show("wallet");
  sync();
}

// ---- first use: welcome, how many signers, link, backup (multisig), password, check on Goldfish
const STEPS = ["welcome", "type", "link", "backup", "password", "done"];
// one signer has nothing to back up here: its seed is the backup
const flow = () => STEPS.filter((s) => s !== "backup" || wzMultisig);
let wzStep = "welcome";
let wzMultisig = false;
function step(name) {
  wzStep = name;
  clearInterval(showTimer);
  if (scanning) stopScan();
  error("");
  for (const s of STEPS) $("wz-" + s).hidden = s !== name;
  const steps = flow();
  const i = steps.indexOf(name);
  // a dot for each step after the welcome
  $("wz-dots").hidden = i === 0;
  $("wz-dots").replaceChildren(...steps.slice(1).map((_, j) => Object.assign(document.createElement("i"), { className: j < i ? "on" : "" })));
  $("wz-back").hidden = i === 0;
  $("wz-next").hidden = !["welcome", "backup", "password", "done"].includes(name);
  button($("wz-next"), { welcome: "Get started", backup: "I saved it", password: "Set password", done: "Open wallet" }[name] || "", false);
  $("wz-skip").hidden = name !== "password";
  if (name === "password") {
    $("wz-pw").value = $("wz-pw-again").value = "";
    $("wz-pw").focus();
  }
  $("link-scan").hidden = $("link-alt").hidden = true;
  if (name === "link") linkPanel(wzMultisig ? "ms" : null);
  if (name === "backup") showBackup();
  if (name === "done") showDone();
  window.scrollTo(0, 0);
}
$("wz-back").onclick = () => {
  if (wzStep === "link" && !$("link-paste").hidden) return linkPanel(null);
  // the password step is passed over once there is one
  const steps = flow();
  step(steps[steps.indexOf(wzStep === "done" && hasPassword ? "password" : wzStep) - 1]);
};
$("wz-next").onclick = async () => {
  if (wzStep === "welcome") step("type");
  else if (wzStep === "backup") step(hasPassword ? "done" : "password");
  else if (wzStep === "password") savePassword();
  else if (wzStep === "done") openWallet();
};
$("wz-skip").onclick = () => step("done");
$("wz-password").onsubmit = (ev) => {
  ev.preventDefault();
  savePassword();
};
async function savePassword() {
  if (!$("wz-pw").value) return error("Enter a password, or skip this step.");
  if ($("wz-pw").value !== $("wz-pw-again").value) return error("The two passwords don't match.");
  button($("wz-next"), "Locking…", true);
  try {
    await call("set_password", { password: $("wz-pw").value });
  } catch (_) {
    return button($("wz-next"), "Set password", false); // shown in the error line
  }
  hasPassword = true;
  step("done");
}
for (const b of document.querySelectorAll("[data-type]"))
  b.onclick = () => {
    wzMultisig = b.dataset.type === "ms";
    step("link");
  };
// Private is the default: with no server picked yet (Settings has the
// others), the wallet opens on the peer-to-peer network through Tor.
async function openWallet() {
  renderConn();
  linked(current);
}
// Multisig: the descriptor as text, to keep with the seed backups
async function showBackup() {
  $("backup-text").textContent = "";
  $("backup-copy").dataset.text = "";
  $("backup-copy").disabled = true; // until the descriptor is here: never a "Copied" with nothing copied
  const w = await call("wallet_descriptor");
  if (wzStep !== "backup") return;
  $("backup-text").textContent = w.descriptor;
  $("backup-copy").dataset.text = w.descriptor;
  $("backup-copy").disabled = false;
}
// The last step: for one signer, the first address to check on Goldfish;
// for multisig, the wallet for each Goldfish to scan.
async function showDone() {
  const ms = !!current?.multisig;
  $("done-title").textContent = ms ? "Connect your signers" : "Make sure it's yours";
  $("done-hint").innerHTML = ms
    ? "Scan this with each Goldfish, then tap <b>Use wallet</b> if the details match."
    : "On Goldfish, tap <b>Scan QR</b> and scan this. It should say <b>Address verified</b>.";
  $("done-addr").hidden = ms;
  $("done-kv").hidden = !ms;
  $("done-qr").innerHTML = "";
  $("done-part").hidden = true;
  if (ms) {
    const w = await call("wallet_descriptor");
    if (wzStep === "done" && currentView === "link") showDescriptor(w, "done-qr", "done-part", "done-kv");
    return;
  }
  const r = await call("receive_address");
  if (wzStep === "done") renderAddress(r, "done-qr", "done-addr");
}

$("link-scan").onclick = async () => {
  await startScan("key");
  button($("link-scan"), "Looking for the QR…", true);
};
// One of: the intro (steps), the paste panel, the multisig panel.
function linkPanel(name) {
  $("link-intro").hidden = !!name;
  $("link-paste").hidden = name !== "paste";
  $("link-ms").hidden = name !== "ms";
  $("link-scan").hidden = !!name;
  $("link-alt").hidden = !!name;
}
$("link-paste-toggle").onclick = () => linkPanel("paste");
// linked: render it, then on to the backup (multisig) or password step
function linkedFirst(o) {
  renderOverview(o);
  loadNotes();
  wzMultisig = !!o.multisig; // a descriptor pasted as one signer's key is multisig too
  step(wzMultisig ? "backup" : hasPassword ? "done" : "password");
}
$("link-import").onclick = async () => linkedFirst(await call("import_key", { text: $("link-text").value }));
listen("key", (e) => {
  scanning = false;
  camera(false);
  invoke("scan_stop");
  button($("link-scan"), "Scan QR", false);
  linkedFirst(e.payload);
});

// ---- multisig: link from a descriptor or the cosigners' keys
$("ms-keys").oninput = () => ($("ms-threshold-field").hidden = $("ms-keys").value.includes("multi("));
$("ms-scan").onclick = async () => {
  await startScan("text");
  button($("ms-scan"), "Looking for the QR…", true);
};
listen("text", (e) => {
  scanning = false;
  camera(false);
  invoke("scan_stop");
  button($("ms-scan"), "Scan a key or descriptor", false);
  const text = e.payload.trim();
  $("ms-keys").value = text.includes("multi(") ? text : ($("ms-keys").value.trim() + "\n" + text).trim();
  $("ms-keys").oninput();
});
$("ms-link").onclick = async () =>
  linkedFirst(await call("link_multisig", { threshold: Number($("ms-threshold").value), keys: $("ms-keys").value }));

// ---- show the multisig wallet to Goldfish
$("w-show").onclick = async () => {
  const w = await call("wallet_descriptor");
  show("show");
  showDescriptor(w, "sh-qr", "sh-part", "sh-kv");
};
function showDescriptor(w, qr, part, kv) {
  const rows = [
    ["Wallet", w.kind],
    ...w.fingerprints.map((fp, i) => [i ? "" : "Cosigners", fingerprint(fp)]),
    ["First address", groups(w.first_address)],
  ];
  $(kv).replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = k;
      dd.textContent = v;
      dd.className = "mono";
      if (!k) dt.className = "cont"; // another cosigner: same row group
      if (k === "Cosigners" || (!k && v)) {
        // each cosigner's key fingerprint, with the fingerprint icon Goldfish shows beside its own
        dd.classList.add("cosigner");
        dd.insertAdjacentHTML("afterbegin", '<svg><use href="#i-fingerprint"/></svg>');
      }
      return [dt, dd];
    }),
  );
  $(part).hidden = !!w.qr;
  if (w.qr) {
    $(qr).innerHTML = w.qr; // SVG made by the qrcode crate from our own descriptor
    return;
  }
  const tick = async () => {
    const f = await invoke("next_wallet_frame");
    $(qr).innerHTML = f.svg;
    $(part).textContent = `Animated · ${partOf(f)}`;
  };
  tick();
  clearInterval(showTimer);
  showTimer = setInterval(tick, 250);
}

// signatures so far: how many are still needed, one row per cosigner,
// and the scan button counts along ("Scan signature 2 of 2")
function renderSigs(sigs) {
  const el = $("sign-sigs");
  el.hidden = !current?.multisig;
  if (el.hidden) return;
  const left = sigs.needed - sigs.have;
  const head = document.createElement("span");
  head.className = "sig-head";
  head.innerHTML = `<b></b><span></span>`;
  head.querySelector("b").textContent = `${left} more signature${left === 1 ? "" : "s"} needed`;
  head.querySelector("span").textContent = `${sigs.have} of ${sigs.needed}`;
  const bar = document.createElement("span");
  bar.className = "sig-bar";
  for (let i = 0; i < sigs.needed; i++) bar.append(Object.assign(document.createElement("i"), { className: i < sigs.have ? "on" : "" }));
  el.replaceChildren(
    head,
    bar,
    ...current.fingerprints.map((fp) => {
      const on = sigs.signers.includes(fp);
      const row = document.createElement("span");
      row.className = "signer" + (on ? " on" : "");
      row.innerHTML = `<span class="fp"><svg><use href="#i-fingerprint"/></svg><span></span></span><span class="state"></span>`;
      row.querySelector(".fp span").textContent = fingerprint(fp);
      row.querySelector(".state").innerHTML = on ? `<svg><use href="#i-check"/></svg>Signed` : "Waiting";
      return row;
    }),
  );
  const label = `Scan signature ${sigs.have + 1} of ${sigs.needed}`;
  $("sign-scan").dataset.label = label;
  button($("sign-scan"), label, false);
}

// ---- wallet
listen("sync-progress", ({ payload }) => {
  progress = payload;
  if (syncState !== "syncing") return;
  if (progress.step !== "connecting") button($("w-sync"), `Refreshing ${progress.overall}%`, true);
  renderEmpty();
});
let inflight = null;
let syncRun = 0; // a newer sync supersedes (and stops) an older one
async function sync() {
  const run = ++syncRun;
  button($("w-sync"), "Refreshing…", true);
  progress = null;
  syncStarted = Date.now();
  syncState = "syncing";
  renderEmpty();
  try {
    const o = await (inflight = call("sync"));
    if (run !== syncRun) return;
    syncState = "ok";
    renderOverview(o);
    // payments just found may move Receive on, or allow more new addresses
    if (currentView === "receive") call("receive_address").then(showReceive, () => {});
  } catch (e) {
    if (run !== syncRun || String(e) === "stopped") return error(""); // superseded or skipped: another sync follows
    syncState = "failed";
    // with nothing to list, the Activity card says it; otherwise the error line does
    if (!current?.txs.length) error("");
    renderEmpty();
  } finally {
    if (run === syncRun) button($("w-sync"), "Refresh", false);
  }
}
$("w-sync").onclick = sync;
// "This wallet is new": stop checking past blocks, then follow new ones only.
async function skipScan() {
  await call("skip_scan");
  await inflight?.catch(() => {});
  sync();
}
$("w-receive").onclick = async () => {
  showReceive(await call("receive_address"));
  show("receive");
};
// a fresh address for each payer, so two payments can't be linked by it
$("r-new").onclick = async () => {
  button($("r-new"), "Making one…", true);
  try {
    showReceive(await call("new_receive_address"));
  } catch (_) {
    $("r-new").disabled = false;
  } finally {
    $("r-new").querySelector("span").textContent = "New address";
  }
};
// Addresses (fork): every receive address handed out, the ones holding
// coins first with their full address and balance. Tap one to copy it.
function addressRow(a) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="idx"></span><span class="what"><b class="name"></b><span class="full"></span><small class="state"></small></span><span class="amt"></span>`;
  li.querySelector(".idx").textContent = `#${a.index}`;
  const name = li.querySelector(".name");
  name.textContent = labelOf("addr", a.address);
  name.hidden = !name.textContent;
  li.querySelector(".full").textContent = a.address.match(/.{1,4}/g).join(" ");
  const frozen = a.frozen ? " · frozen" : "";
  const state = (a.change ? "Change · " : "") + (a.balance_sat ? "Holds coins" : a.used ? "Used, now empty" : "Not used yet") + frozen;
  if (a.change) li.querySelector(".idx").classList.add("change");
  li.querySelector(".state").textContent = state;
  const amt = li.querySelector(".amt");
  if (a.balance_sat) {
    amt.textContent = btc(a.balance_sat);
    const s = document.createElement("small");
    s.textContent = inBtc(a.balance_sat);
    amt.append(s);
  }
  li.querySelector(".what").after(
    labelButton(() => {
      name.hidden = false;
      editLabel(name, "addr", a.address, () => openAddresses().catch(() => {}));
    }),
  );
  li.onclick = async () => {
    li.querySelector(".state").textContent = (await copyText(a.address)) ? "Copied" : "Couldn't copy";
    setTimeout(() => (li.querySelector(".state").textContent = state), 900);
  };
  return li;
}
async function openAddresses() {
  const [rows, coins_] = await Promise.all([call("receive_list"), call("list_coins")]);
  // an address with a frozen coin says so
  for (const a of rows) a.frozen = coins_.some((c) => c.address === a.address && isFrozen(c.outpoint));
  // Holding coins: receive and change alike. Then the empty receive
  // addresses, then change addresses already spent from.
  const coins = rows.filter((a) => a.balance_sat).sort((x, y) => y.balance_sat - x.balance_sat);
  const rest = rows.filter((a) => !a.balance_sat && !a.change);
  const spent = rows.filter((a) => !a.balance_sat && a.change);
  const total = coins.reduce((s, a) => s + a.balance_sat, 0);
  const handed = rows.filter((a) => !a.change).length;
  show("addresses");
  $("ad-sum").textContent = coins.length
    ? `${btc(total)} on ${coins.length} address${coins.length > 1 ? "es" : ""}.`
    : "No address holds coins right now.";
  $("ad-why").textContent =
    `Dove lists the ${handed} receive address${handed === 1 ? "" : "es"} it has handed out, and the change addresses its sends used. ` +
    "The rest come from the same key but aren't shown until they're needed: a new one appears when you tap New address on Receive.";
  $("ad-coins").replaceChildren(...coins.map(addressRow));
  $("ad-rest").replaceChildren(...rest.map(addressRow));
  $("ad-spent").replaceChildren(...spent.map(addressRow));
  $("ad-coins").hidden = $("ad-coins-h").hidden = !coins.length;
  $("ad-rest").hidden = $("ad-rest-h").hidden = !rest.length;
  $("ad-spent").hidden = $("ad-spent-h").hidden = !spent.length;
}
$("r-all").onclick = () => openAddresses().catch(error);
$("w-addrs").onclick = () => openAddresses().catch(error);
function showReceive(r) {
  $("r-label").textContent = `Address #${r.index}`;
  renderAddress(r, "r-qr", "r-addr");
  $("r-copy").dataset.text = r.address;
  $("r-new").disabled = !r.more;
  $("r-full").hidden = r.more;
}
function renderAddress(r, qr, addr) {
  $(qr).innerHTML = r.qr; // SVG made by the qrcode crate from our own address
  // groups of four, every other one lighter, to compare against Goldfish's screen
  $(addr).replaceChildren(
    ...r.address.match(/.{1,4}/g).map((g, i) => {
      const span = document.createElement("span");
      span.textContent = g;
      if (i % 2) span.className = "alt";
      return span;
    }),
  );
}
$("w-send").onclick = () => {
  show("send");
  sendAll(false);
  resetCoins();
  loadRates("s-rates", "s-fee");
};
$("conn").onclick = () => $("w-settings").click();
$("w-settings").onclick = () => {
  show("settings");
  $("set-url").value = modeOf(server) === "own" ? server.url : "";
  $("set-proxy").value = modeOf(server) === "own" ? server.proxy : "";
  pickSetServer(modeOf(server));
  $("set-ok").hidden = true;
  $("set-explorer").checked = explorerOn();
  $("set-explorer-url").value = explorerBase();
  $("set-explorer-warn").hidden = !explorerLeaks();
  $("set-backup").hidden = !current?.multisig;
  passwordSection();
};
window.__TAURI__.app.getVersion().then((v) => { $("set-version").textContent = `Dove ${v}`; }, () => {});

// ---- fee suggestions: chips that fill the fee field
let ratesAsked = 0; // the newest request; an older answer belongs to a form that's gone
async function loadRates(chips, input) {
  const ask = ++ratesAsked;
  $(chips).hidden = true;
  $(input).dataset.edited = "";
  let rates;
  try {
    rates = await invoke("fee_rates");
  } catch (_) {
    return; // no estimates: the field keeps what it has
  }
  if (ask !== ratesAsked) return;
  for (const b of $(chips).querySelectorAll("button")) {
    const r = rates[b.dataset.rate];
    b.querySelector("span").textContent = `${r} sat/vB`;
    b.onclick = () => pick(chips, input, b, r);
    b.setAttribute("aria-pressed", "false");
  }
  $(chips).hidden = false;
  const normal = $(chips).querySelector('[data-rate="normal"]');
  if (input === "s-fee" && !$(input).dataset.edited) pick(chips, input, normal, rates.normal); // a rate typed while waiting stays
  return rates;
}
function pick(chips, input, button, rate) {
  $(input).value = rate;
  for (const b of $(chips).querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === button));
}
for (const id of ["s-fee", "b-fee"]) {
  $(id).oninput = () => {
    $(id).dataset.edited = "1";
    for (const b of $(id === "s-fee" ? "s-rates" : "b-rates").querySelectorAll("button")) b.setAttribute("aria-pressed", "false");
  };
}

// ---- speed up (RBF)
let bumping = null;
async function openBump(t) {
  bumping = t;
  show("bump");
  $("b-txid").textContent = shortId(t.txid);
  $("b-now").textContent = t.fee_rate ? `${t.fee_rate.toFixed(1)} sat/vB` : "unknown";
  $("b-fee").value = t.fee_rate ? Math.ceil(t.fee_rate + 1) : "";
  const rates = await loadRates("b-rates", "b-fee");
  if (rates && !$("b-fee").dataset.edited && t.fee_rate && rates.fast > t.fee_rate) pick("b-rates", "b-fee", $("b-rates").querySelector('[data-rate="fast"]'), rates.fast);
}
$("b-form").onsubmit = async (ev) => {
  ev.preventDefault();
  showReview(await call("create_bump", { txid: bumping.txid, satPerVb: Number($("b-fee").value) }));
};

// ---- settings
let setServer = "public";
function pickSetServer(kind) {
  setServer = kind;
  for (const r of document.querySelectorAll("[name=set-mode]")) r.checked = r.value === kind;
  $("set-own").hidden = kind !== "own";
  // picking Private turns transaction links off on Save: say so first
  $("set-tor-note").hidden = !(kind === "private" && explorerOn() && !explorerBase() && modeOf(server) !== "private");
}
for (const r of document.querySelectorAll("[name=set-mode]"))
  r.onchange = () => {
    pickSetServer(r.value);
    if (setServer === "own") $("set-url").focus();
  };
$("set-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const next =
    setServer === "private" ? PRIVATE : setServer === "own" ? { url: $("set-url").value.trim(), proxy: $("set-proxy").value.trim() } : PUBLIC;
  if (setServer === "own" && !next.url) return error("Enter your server's address, or pick another option.");
  button($("set-save"), setServer === "private" ? "Starting Tor…" : "Checking the server…", true);
  try {
    const r = await call("set_server", next);
    server = next;
    renderConn();
    // over Tor now: transaction links go off (the note said so)
    if (usesTor() && explorerLeaks() && setServer === "private") setExplorer(false);
    $("set-tor-note").hidden = true;
    $("set-explorer-warn").hidden = !explorerLeaks();
    $("set-ok").textContent = r
      ? `Connected and saved. Fees now ${r.fast} / ${r.normal} / ${r.slow} sat/vB.`
      : "Saved. Dove now finds your payments on the Bitcoin network.";
    $("set-ok").hidden = false;
    sync();
  } catch (_) {
    // shown in the error line
  } finally {
    button($("set-save"), "Save", false);
  }
};
$("set-forget").onclick = async () => {
  if ($("set-forget").dataset.sure !== "1") {
    $("set-forget").dataset.sure = "1";
    $("set-forget").textContent = "Tap again to forget";
    return;
  }
  await call("forget_wallet");
  $("set-forget").dataset.sure = "";
  $("set-forget").textContent = "Forget this wallet";
  current = null;
  for (const id of ["link-text", "ms-keys"]) $(id).value = "";
  wzMultisig = false;
  show("link");
  step("welcome");
};
for (const b of document.querySelectorAll(".back")) b.onclick = () => show("wallet");

// ---- update Goldfish: check, update mode, install. Nothing goes to GitHub
// until Check for update.
const UP_STEPS = ["check", "found", "connect", "done"];
let upStep = "check";
function upGo(name) {
  upStep = name;
  clearInterval(fwTimer);
  for (const s of UP_STEPS) $("up-" + s).hidden = s !== name;
  $("up-btn").hidden = false;
  if (name === "check") button($("up-btn"), "Check for update", false);
  if (name === "found") button($("up-btn"), "Continue", false);
  if (name === "done") button($("up-btn"), "Done", false);
  if (name === "connect") {
    const poll = async () => {
      const drive = await invoke("firmware_drive");
      if (fwBusy || upStep !== "connect") return;
      $("up-status").textContent = drive ? "Found Goldfish in update mode." : "Looking for Goldfish…";
      $("up-status").classList.toggle("found", !!drive);
      button($("up-btn"), `Install ${fwRelease.tag}`, !drive);
    };
    poll();
    fwTimer = setInterval(poll, 1000);
  }
}
$("set-update").onclick = () => {
  show("update");
  upGo("check");
};
$("up-tag").onclick = () => window.__TAURI__.opener.openUrl(fwRelease.url).catch(error);
$("up-btn").onclick = async () => {
  if (upStep === "check") {
    button($("up-btn"), "Downloading…", true);
    try {
      fwRelease = await invoke("firmware_check");
    } catch (e) {
      // the network errors friendly() knows would point at the wallet's server
      const offline = friendly(e)[0].startsWith("Can't reach");
      error(offline ? "Can't reach GitHub. Check your internet connection, or the proxy in Settings." : e);
      button($("up-btn"), "Check for update", false);
      return;
    }
    $("up-title").textContent = `Goldfish ${fwRelease.tag}`;
    $("up-tag").textContent = fwRelease.tag;
    $("up-sha").textContent = fwRelease.sha256;
    upGo("found");
  } else if (upStep === "found") {
    upGo("connect");
  } else if (upStep === "connect") {
    clearInterval(fwTimer);
    fwBusy = true;
    button($("up-btn"), "Installing…", true);
    $("up-status").textContent = "Keep Goldfish plugged in.";
    try {
      await call("firmware_install");
    } catch (_) {
      upGo("connect");
      return;
    } finally {
      fwBusy = false;
    }
    $("up-done-text").textContent = `Goldfish restarts by itself. Its home screen should now show ${fwRelease.tag} in the corner.`;
    upGo("done");
  } else {
    show("wallet");
  }
};

// ---- send
// "All" (fork): every coin, less the fee, no change. The amount comes from
// the review, which shows what's left after the fee.
function sendAll(on) {
  const amount = $("s-amount");
  $("s-all").setAttribute("aria-pressed", on);
  amount.disabled = on;
  amount.required = !on;
  amount.value = "";
  amount.placeholder = on ? "Everything, less the fee" : "sats";
}
$("s-all").onclick = () => sendAll($("s-all").getAttribute("aria-pressed") !== "true");

// Coin control (fork): pick which coins pay. None picked means Dove picks
// them as before; with All, everything in the picked coins is sent.
let coinList = [];
const pickedCoins = () => [...document.querySelectorAll("#s-coins input:checked")].map((c) => c.value);
function coinSummary() {
  const picked = pickedCoins();
  const sum = coinList.filter((c) => picked.includes(c.outpoint)).reduce((s, c) => s + c.value_sat, 0);
  const frozen = notes.frozen.length;
  $("s-coins-sum").textContent = picked.length
    ? `Coins: ${picked.length} of ${coinList.length} picked · ${btc(sum)}`
    : `Coins: picked automatically${frozen ? ` · ${frozen} frozen left out` : ""}`;
}
function resetCoins() {
  coinList = [];
  $("s-coins").replaceChildren();
  $("s-coins").hidden = true;
  $("s-coins-btn").textContent = "Choose coins";
  coinSummary();
}
$("s-coins-btn").onclick = async () => {
  if (!$("s-coins").hidden) return resetCoins(); // back to automatic
  try {
    coinList = await call("list_coins");
  } catch (_) {
    return;
  }
  if (!coinList.length) return error("There are no coins to choose from yet.");
  $("s-coins").replaceChildren(
    ...coinList.map((c) => {
      const li = document.createElement("li");
      li.innerHTML = `<input type="checkbox"><span class="what"><span></span><small></small></span><span class="amt"></span>`;
      const box = li.querySelector("input");
      box.value = c.outpoint;
      box.onchange = coinSummary;
      li.onclick = (e) => {
        if (e.target !== box) {
          box.checked = !box.checked;
          coinSummary();
        }
      };
      const head = li.querySelector(".what span");
      const label = labelOf("addr", c.address);
      head.textContent = (c.change ? "Change" : `Address #${c.index}`) + (label ? ` · ${label}` : "");
      // Freeze (fork): Send leaves a frozen coin alone unless it's ticked here.
      const freeze = document.createElement("button");
      freeze.type = "button";
      freeze.className = "freeze";
      const paint = () => {
        const on = isFrozen(c.outpoint);
        freeze.setAttribute("aria-pressed", on);
        freeze.innerHTML = `<svg><use href="#i-snow"/></svg><span>${on ? "Frozen" : "Freeze"}</span>`;
        freeze.title = on
          ? "Frozen: Send won't spend it unless you tick it here. Tap to unfreeze."
          : "Freeze: Send won't spend it unless you tick it here.";
        li.classList.toggle("frozen", on);
      };
      paint();
      freeze.onclick = async (e) => {
        e.stopPropagation();
        const on = !isFrozen(c.outpoint);
        try {
          await call("set_frozen", { outpoint: c.outpoint, frozen: on });
        } catch (_) {
          return;
        }
        notes.frozen = on ? [...notes.frozen, c.outpoint] : notes.frozen.filter((o) => o !== c.outpoint);
        paint();
        coinSummary();
      };
      li.querySelector(".amt").after(freeze);
      if (!c.confirmed) {
        const t = document.createElement("span");
        t.className = "tag";
        t.textContent = "Unconfirmed";
        head.append(t);
      }
      li.querySelector(".what small").textContent = c.address.slice(0, 10) + "…" + c.address.slice(-8);
      li.title = `${c.address}\n${c.outpoint}`;
      li.querySelector(".amt").textContent = btc(c.value_sat);
      return li;
    }),
  );
  $("s-coins").hidden = false;
  $("s-coins-btn").textContent = "Pick automatically";
  coinSummary();
};
$("s-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const all = $("s-all").getAttribute("aria-pressed") === "true";
  showReview(
    await call("create_send", {
      to: $("s-to").value.trim(),
      amountSat: all ? null : Number($("s-amount").value),
      satPerVb: Number($("s-fee").value),
      coins: pickedCoins().length ? pickedCoins() : null,
    }),
  );
};

function showReview(r) {
  const paying = r.recipients.reduce((s, x) => s + x.sat, 0);
  show("sign");
  $("rv-amount").textContent = btc(paying);
  $("rv-btc").textContent = inBtc(paying);
  const rows = [
    ...r.recipients.map((x) => [r.recipients.length > 1 ? btc(x.sat) : "To", groups(x.address), x.yours, x.reused]),
    ["Fee", btc(r.fee_sat)],
    ["Change", r.change_sat ? btc(r.change_sat) : "None"],
  ];
  $("review").replaceChildren(
    ...rows.flatMap(([k, v, yours, reused]) => {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = k;
      dd.textContent = v;
      if (v.length > 20) dd.className = "mono";
      if (yours) {
        // a send to one of this wallet's own addresses
        const tag = document.createElement("span");
        tag.className = "yours";
        tag.textContent = "This wallet";
        dd.append(tag);
      }
      if (reused) {
        // paid before: allowed, but say what it costs
        const tag = document.createElement("span");
        tag.className = "reused";
        tag.textContent = "Used before";
        tag.title = "Paying it again links these payments together.";
        dd.append(tag);
      }
      return [dt, dd];
    }),
  );
  $("sign-progress").hidden = true;
  $("sign-paste").hidden = true;
  menu(false);
  signTxid = r.txid;
  button($("sign-scan"), "Scan signed QR", false);
  $("sign-who").textContent = "Scan with Goldfish";
  $("sign-fish").hidden = false;
  $("sign-cap").classList.add("gf-cap");
  waiting = null; // a new transaction replaces one signed but not broadcast
  $("sign-scan").dataset.label = "Scan signed QR";
  renderSigs({ have: 0, needed: current?.threshold ?? 1, signers: [] });
  startFrames();
}

function startFrames() {
  stopFrames();
  const tick = async () => {
    try {
      const f = await invoke("next_frame");
      $("sign-qr").innerHTML = f.svg;
      $("sign-part").textContent = partOf(f);
    } catch (_) {
      stopFrames();
    }
  };
  tick();
  frameTimer = setInterval(tick, 250);
}
function stopFrames() {
  clearInterval(frameTimer);
  frameTimer = null;
}

// A problem with what the camera sees goes right under the camera, and goes
// away once a good QR is being read; anything else uses the error line.
function camMsg(text) {
  for (const m of document.querySelectorAll(".cam-msg")) m.hidden = true;
  const m = $("v-" + currentView).querySelector(".cam-msg");
  if (!m || !text) return;
  m.textContent = friendly(text)[0];
  m.hidden = false;
}
function onScan(ev) {
  if (ev.error) scanning ? camMsg(ev.error) : error(ev.error);
  else if (ev.percent) camMsg("");
  if (ev.percent) {
    $("sign-progress").hidden = false;
    $("sign-progress").value = ev.percent;
  }
  if (ev.sigs && !ev.signed_txid) {
    // a cosigner signed, more are needed: the QR now carries their signature
    scanning = false;
    camera(false);
    invoke("scan_stop");
    renderSigs(ev.sigs);
    $("sign-progress").hidden = true;
    $("sign-who").textContent = "Show to the next signer";
    $("sign-fish").hidden = true; // the next signer may not be a Goldfish
    $("sign-cap").classList.remove("gf-cap");
    return;
  }
  if (ev.signed_txid) {
    waiting = ev.signed_txid;
    openReady();
  }
}
$("sign-scan").onclick = async () => {
  await startScan("psbt");
  button($("sign-scan"), "Reading the QR…", true);
};
$("sign-use").onclick = async () => {
  for (const line of $("sign-text").value.split(/\s+/).filter(Boolean)) onScan(await call("scan_text", { text: line }));
};
listen("scan", (e) => onScan(e.payload));

// Another signer (Sparrow with a Trezor or Ledger, a Coldcard's SD card), from
// the ⋮ menu: the PSBT with the signatures so far as text or a .psbt file, and
// the signed one back as a file or pasted
let signTxid = "";
function menu(open) {
  $("sign-menu").hidden = !open;
  $("sign-more").setAttribute("aria-expanded", open);
}
$("sign-more").onclick = (e) => {
  e.stopPropagation();
  menu($("sign-menu").hidden);
};
document.addEventListener("click", (e) => {
  if (!$("sign-menu").hidden && !$("sign-menu").contains(e.target)) menu(false);
});
const psbtFilter = [{ name: "PSBT", extensions: ["psbt", "txn", "txt"] }];
$("sign-copy").onclick = async () => {
  const label = $("sign-copy").querySelector("span");
  try {
    label.textContent = (await copyText(await call("psbt_text"))) ? "Copied" : "Couldn't copy";
    await new Promise((r) => setTimeout(r, 700));
  } catch (_) {
    // shown in the error line
  } finally {
    menu(false);
    label.textContent = "Copy transaction";
  }
};
$("sign-save").onclick = async () => {
  menu(false);
  try {
    const path = await window.__TAURI__.dialog.save({ defaultPath: `dove-${signTxid.slice(0, 8)}.psbt`, filters: psbtFilter });
    if (path) await call("save_psbt", { path });
  } catch (e) {
    error(e);
  }
};
$("sign-open").onclick = async () => {
  menu(false);
  try {
    const path = await window.__TAURI__.dialog.open({ filters: psbtFilter });
    if (path) onScan(await call("open_psbt", { path }));
  } catch (e) {
    error(e);
  }
};
$("sign-paste-item").onclick = () => {
  menu(false);
  $("sign-paste").hidden = !$("sign-paste").hidden;
  if (!$("sign-paste").hidden) $("sign-text").focus();
};

// mempool.space for a transaction (fork). Opened in the browser, not over
// Tor, so the page says so.
// Transaction links (fork): off by default while Dove finds payments over
// Tor, since mempool.space would see this computer's IP ask for them.
const usesTor = () => modeOf(server) === "private" || server.proxy.trim() === "tor";
// An explorer of your own (a node's mempool, say), instead of mempool.space.
const explorerBase = () => localStorage.getItem("dove.explorerBase") || "";
const NET_PATH = { bitcoin: "", signet: "signet/", testnet: "testnet/", testnet4: "testnet4/" };
// mempool.space's own onion service (as in the mempool/mempool repository),
// to paste into Tor Browser: the transaction without this computer's IP
const MEMPOOL_ONION = "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion";
function onionUrl(txid) {
  const path = NET_PATH[current?.network];
  return path === undefined ? null : `${MEMPOOL_ONION}/${path}tx/${txid}`;
}
const explorerOn = () => {
  const v = localStorage.getItem("dove.explorer");
  return v === null ? !usesTor() : v === "on";
};
// the browser goes around Tor only to mempool.space: your own explorer is yours
const explorerLeaks = () => explorerOn() && usesTor() && !explorerBase();
function setExplorer(on) {
  localStorage.setItem("dove.explorer", on ? "on" : "off");
  $("set-explorer").checked = on;
  $("set-explorer-warn").hidden = !explorerLeaks();
  if (current) renderOverview(current);
}
$("set-explorer-url").onchange = () => {
  const raw = $("set-explorer-url").value.trim().replace(/\/+$/, "");
  if (raw && !/^https?:\/\/[^\s/]+/i.test(raw)) {
    error("Enter the explorer's address with http:// or https://, like http://umbrel.local:3006");
    return;
  }
  error("");
  if (raw) localStorage.setItem("dove.explorerBase", raw);
  else localStorage.removeItem("dove.explorerBase");
  $("set-explorer-url").value = raw;
  // naming your own explorer means you want the links
  setExplorer(raw ? true : explorerOn());
};
$("set-explorer").onchange = () => setExplorer($("set-explorer").checked);
function explorerUrl(txid) {
  if (!explorerOn()) return null;
  // your own explorer serves its one network at its root
  if (explorerBase()) return `${explorerBase()}/tx/${txid}`;
  const path = { bitcoin: "", signet: "signet/", testnet: "testnet/", testnet4: "testnet4/" }[current?.network];
  return path === undefined ? null : `https://mempool.space/${path}tx/${txid}`;
}
$("sent-onion").onclick = async () => {
  const label = $("sent-onion").querySelector("span");
  label.textContent = (await copyText(onionUrl($("sent-copy").dataset.text))) ? "Copied: paste it into Tor Browser" : "Couldn't copy";
  setTimeout(() => (label.textContent = "Copy Tor Browser link"), 2400);
};
$("sent-explorer").onclick = () => {
  const url = explorerUrl($("sent-copy").dataset.text);
  if (url) window.__TAURI__.opener.openUrl(url).catch(error);
};

// ---- broadcast
function openReady() {
  show("ready");
  $("ready-txid").textContent = shortId(waiting);
  $("ready-txid").title = waiting;
  $("ready-server").hidden = true;
}
$("w-waiting").onclick = openReady;
// viaServer: after Tor or its peers failed, through the wallet's server after all
async function broadcast(viaServer) {
  const buttons = [$("ready-send"), $("ready-server")];
  buttons.forEach((b) => (b.disabled = true));
  const status = $("ready-sending");
  status.hidden = false;
  let tor = false;
  try {
    if (!viaServer) {
      status.textContent = "Connecting to Tor…";
      tor = await call("tor_ready");
    }
    status.textContent = tor ? "Sending over Tor. This can take a minute or two." : "Sending…";
    const txid = await call("broadcast_signed", { viaServer });
    waiting = null;
    show("sent");
    $("sent-txid").textContent = groups(txid);
    $("sent-copy").dataset.text = txid;
    // Upstream leaves out an explorer link: opening it from this computer
    // right after the broadcast ties its IP to the transaction, which is
    // what sending over Tor avoids. The fork offers mempool.space with that
    // said under the button; the choice is the user's.
    $("sent-explorer").hidden = !explorerUrl(txid);
    // only mempool.space is reached around Tor; your own explorer isn't
    $("sent-explorer-hint").hidden = !explorerUrl(txid) || !!explorerBase();
    $("sent-explorer").querySelector("span").textContent = explorerBase() ? "View in your explorer" : "View on mempool.space";
    $("sent-onion").hidden = !onionUrl(txid) || !!explorerBase();
    sync();
  } catch (_) {
    // shown in the error line; Tor may be blocked here, so offer the server,
    // if there is one: Private has none, its broadcast goes over Tor too
    if (!viaServer && modeOf(server) !== "private") $("ready-server").hidden = false;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    status.hidden = true;
  }
}
$("ready-send").onclick = () => broadcast(false);
$("ready-server").onclick = () => broadcast(true);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // WebKitGTK may refuse the async clipboard; the old way still works there
    const t = document.createElement("textarea");
    t.value = text;
    t.style.position = "fixed";
    t.style.opacity = "0";
    document.body.append(t);
    t.select();
    const ok = document.execCommand("copy");
    t.remove();
    return ok;
  }
}

// Copy buttons: the text is in data-text; the label says it worked.
for (const b of document.querySelectorAll("button.copy")) {
  b.onclick = async () => {
    const label = b.querySelector("span");
    const was = label.dataset.was || (label.dataset.was = label.textContent);
    label.textContent = (await copyText(b.dataset.text)) ? "Copied" : "Couldn't copy: select the text instead";
    setTimeout(() => (label.textContent = was), 1600);
  };
}

// ---- password: locks the saved wallet and server on this computer
function passwordSection() {
  $("pw-hint").textContent = hasPassword
    ? "Dove asks for it when it opens. Forgot it? Link the wallet again from your signer."
    : "Lock this wallet and the server on this computer. Dove asks for it when it opens.";
  $("pw-new-label").textContent = hasPassword ? "New password" : "Password";
  button($("pw-save"), hasPassword ? "Change password" : "Set password", false);
  $("pw-remove").hidden = !hasPassword;
  $("pw-remove").dataset.sure = "";
  $("pw-remove").textContent = "Remove password";
  $("pw-new").value = $("pw-again").value = "";
  $("pw-ok").hidden = true;
}
$("pw-form").onsubmit = async (ev) => {
  ev.preventDefault();
  $("pw-ok").hidden = true;
  if (!$("pw-new").value) return error("Enter a password first.");
  if ($("pw-new").value !== $("pw-again").value) return error("The two passwords don't match.");
  button($("pw-save"), "Locking…", true);
  try {
    await call("set_password", { password: $("pw-new").value });
    hasPassword = true;
    passwordSection();
    $("pw-ok").textContent = "Password set. Dove asks for it next time.";
    $("pw-ok").hidden = false;
  } catch (_) {
    button($("pw-save"), hasPassword ? "Change password" : "Set password", false);
  }
};
$("pw-remove").onclick = async () => {
  if ($("pw-remove").dataset.sure !== "1") {
    $("pw-remove").dataset.sure = "1";
    $("pw-remove").textContent = "Tap again to remove";
    return;
  }
  try {
    await call("set_password", { password: "" });
  } catch (_) {
    passwordSection(); // back to asking twice; the error says what failed
    return;
  }
  hasPassword = false;
  passwordSection();
  $("pw-ok").textContent = "Password removed.";
  $("pw-ok").hidden = false;
};

function started(s) {
  server = s.server;
  renderConn();
  hasPassword = s.has_password;
  if (s.locked) {
    show("unlock");
    $("unlock-pw").focus();
  } else if (s.wallet) linked(s.wallet);
  else {
    show("link");
    step("welcome");
  }
}
$("unlock-form").onsubmit = async (ev) => {
  ev.preventDefault();
  button($("unlock-go"), "Unlocking…", true);
  try {
    started(await call("unlock", { password: $("unlock-pw").value }));
    $("unlock-pw").value = "";
  } catch (_) {
    $("unlock-pw").select();
  } finally {
    button($("unlock-go"), "Unlock", false);
  }
};
$("unlock-reset").onclick = async () => {
  if ($("unlock-reset").dataset.sure !== "1") {
    $("unlock-reset").dataset.sure = "1";
    $("unlock-reset").textContent = "Start over";
    $("unlock-reset").classList.add("danger");
    $("unlock-reset-hint").hidden = false;
    return;
  }
  try {
    await call("start_over");
  } catch (_) {
    $("unlock-reset").dataset.sure = "";
    $("unlock-reset").textContent = "Forgot password?";
    $("unlock-reset").classList.remove("danger");
    $("unlock-reset-hint").hidden = true;
    return;
  }
  hasPassword = false;
  show("link");
  step("welcome");
};

// ---- multisig backup: the descriptor as a .txt, or the sheet to print (it opens in the browser)
for (const b of document.querySelectorAll("button[data-backup]")) {
  b.onclick = async () => {
    const sheet = b.dataset.backup === "sheet";
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; // local day
    try {
      const path = await window.__TAURI__.dialog.save(
        sheet
          ? { defaultPath: `wallet-backup-${date}.html`, filters: [{ name: "Web page", extensions: ["html"] }] }
          : { defaultPath: "wallet-descriptor.txt", filters: [{ name: "Text", extensions: ["txt"] }] },
      );
      if (!path) return;
      await call(sheet ? "save_backup_sheet" : "save_descriptor", sheet ? { path, date } : { path });
      const label = b.querySelector("span");
      const was = label.dataset.was || (label.dataset.was = label.textContent);
      label.textContent = sheet ? "Saved: print it from your browser" : "Saved";
      setTimeout(() => (label.textContent = was), 2400);
    } catch (e) {
      error(e); // the dialog's own errors; call() has shown its already
    }
  };
}

// ---- history as CSV (fork): for a spreadsheet or taxes. UTC times, sats.
$("w-csv").onclick = async () => {
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  try {
    const path = await window.__TAURI__.dialog.save({
      defaultPath: `dove-history-${date}.csv`,
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (!path) return;
    await call("save_history_csv", { path });
    const label = $("w-csv").querySelector("span");
    label.textContent = "Saved";
    setTimeout(() => (label.textContent = "CSV"), 2000);
  } catch (e) {
    error(e);
  }
};

// ---- screensaver (fork): a minute untouched on the wallet and the dove
// walks about, pecks and now and then says something. It covers the
// balance. Any key or tap closes it, and that tap presses nothing.
const SAVER_IDLE_MS = 60_000;
const SAVER_SAYS = [
  "Coo.",
  "Don't trust. Verify.",
  "Watch-only. I just watch.",
  "No seeds here. Well, bird seeds.",
  "Tick tock, next block.",
  "I carry messages, not keys.",
  "Any crumbs in the mempool?",
  "Stay humble. Peck sats.",
  "Goldfish signs. I deliver.",
  "Coo coo. Low fees today?",
];
let saverIdle = Date.now();
let saverRun = 0;
const saverCalm = matchMedia("(prefers-reduced-motion: reduce)");
function saverOpen() {
  const run = ++saverRun;
  const saver = $("saver");
  const bird = saver.querySelector(".saver-bird");
  const say = saver.querySelector(".saver-say");
  saver.hidden = false;
  let x = Math.max(0, (innerWidth - 96) / 2);
  let target = x;
  let pause = 1500; // ms left standing
  let pecks = 0;
  let last = performance.now();
  let stepAt = 0;
  let nextSay = last + 4000;
  let sayUntil = 0;
  let said = -1;
  const frame = (now) => {
    if (run !== saverRun) return;
    const dt = Math.min(100, now - last);
    last = now;
    const lo = 40, hi = Math.max(lo, innerWidth - 136);
    if (pause > 0) {
      pause -= dt;
      bird.classList.toggle("peck", pecks > 0 && Math.floor(pause / 260) % 2 === 0);
      if (pause <= 0) {
        pecks = 0;
        bird.classList.remove("peck");
        if (!saverCalm.matches) target = lo + Math.random() * (hi - lo);
      }
    } else if (Math.abs(target - x) > 1) {
      const dir = Math.sign(target - x);
      bird.classList.toggle("right", dir > 0);
      x += dir * Math.min(Math.abs(target - x), (dt / 1000) * 46);
      if (now - stepAt > 200) {
        stepAt = now;
        bird.classList.toggle("step");
      }
    } else {
      // stop: stand, or peck at the ground a few times
      pecks = Math.random() < 0.6 ? 1 + Math.floor(Math.random() * 3) : 0;
      pause = pecks ? pecks * 520 : 1200 + Math.random() * 2500;
      bird.classList.remove("step");
    }
    x = Math.min(Math.max(x, 0), Math.max(0, innerWidth - 96));
    const hop = bird.classList.contains("step") && pause <= 0 ? -2 : 0;
    bird.style.transform = `translate(${x}px, ${hop}px)`;
    if (now > nextSay) {
      let i;
      do i = Math.floor(Math.random() * SAVER_SAYS.length);
      while (i === said && SAVER_SAYS.length > 1);
      said = i;
      say.textContent = SAVER_SAYS[i];
      say.hidden = false;
      sayUntil = now + 3200;
      nextSay = now + 12_000 + Math.random() * 10_000;
    }
    if (sayUntil && now > sayUntil) {
      say.hidden = true;
      sayUntil = 0;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
function saverClose() {
  saverRun++;
  $("saver").hidden = true;
  $("saver").querySelector(".saver-say").hidden = true;
}
// The wake-up tap or key is eaten, so it can't press what's under it: the
// pointerdown closes the saver, and its pointerup and click follow it.
let saverClosedAt = 0;
for (const ev of ["pointerdown", "pointerup", "click", "keydown", "keyup", "wheel", "touchstart", "touchend"]) {
  addEventListener(
    ev,
    (e) => {
      saverIdle = Date.now();
      const open = !$("saver").hidden;
      if (!open && Date.now() - saverClosedAt > 700) return;
      e.preventDefault();
      e.stopPropagation();
      if (open) {
        saverClose();
        saverClosedAt = Date.now();
      }
    },
    { capture: true, passive: false },
  );
}
addEventListener("pointermove", (e) => {
  // a mouse moved a little closes it on a desktop; no tap needed
  if (!$("saver").hidden && e.pointerType === "mouse" && Math.abs(e.movementX) + Math.abs(e.movementY) > 6) {
    saverClose();
    saverClosedAt = Date.now();
  }
  saverIdle = Date.now();
}, { capture: true });
addEventListener("scroll", () => (saverIdle = Date.now()), { capture: true });
setInterval(() => {
  if (!$("saver").hidden || document.hidden) return;
  if (currentView === "wallet" && !scanning && Date.now() - saverIdle >= SAVER_IDLE_MS) saverOpen();
}, 2000);

// ---- start: reopen the saved wallet, if any
invoke("startup")
  .then(started)
  .catch((e) => {
    show("link");
    step("welcome");
    error(e);
  });
