import { useState, useEffect, useRef } from "react";
import { foods, categories } from "./foods";
import { onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut } from "firebase/auth";
import { doc, getDoc, setDoc, deleteDoc } from "firebase/firestore";
import { auth, googleProvider, db } from "./firebase";

const MEALS = ["Breakfast", "Lunch", "Snack", "Dinner"];
const EMPTY_DRAFT = { name: "", serving: "1 katori", kcal: "", protein: "", carbs: "", fat: "" };
const today = () => new Date().toDateString();
const r1 = (x) => Math.round(x * 10) / 10;
const keyOf = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function totalsOf(items, target) {
  return {
    protein: r1(items.reduce((t, i) => t + i.protein * i.qty, 0)),
    kcal: Math.round(items.reduce((t, i) => t + i.kcal * i.qty, 0)),
    target,
  };
}

// A day counts as a hit when protein reaches 90% of that day's target.
function calcStreak(history, liveProtein, liveTarget) {
  const hit = (d, i) => {
    if (i === 0) return liveTarget > 0 && liveProtein >= 0.9 * liveTarget;
    const e = history[keyOf(d)];
    return !!e && e.target > 0 && e.protein >= 0.9 * e.target;
  };
  const d = new Date();
  let i = 0;
  let streak = 0;
  if (!hit(d, 0)) {
    d.setDate(d.getDate() - 1);
    i = 1;
  }
  while (i < 400 && hit(d, i)) {
    streak++;
    d.setDate(d.getDate() - 1);
    i++;
  }
  return streak;
}

function load(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

function calcTargets(weight, goal) {
  const base = weight * 31;
  const adj = goal === "lose" ? -400 : goal === "build" ? 300 : 0;
  const perKg = goal === "build" ? 1.8 : goal === "lose" ? 1.5 : 1.2;
  return {
    kcal: Math.round((base + adj) / 50) * 50,
    protein: Math.round(weight * perKg),
  };
}

function greetingFor(hour) {
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function dailyMessage(protein, target, hasLog) {
  if (!hasLog) return `Aim for ${target} g of protein today. Log your first meal to begin.`;
  const p = protein / (target || 1);
  if (p >= 1) return "Protein target done. Great job today.";
  if (p >= 0.7) return "Almost there. A katori of dahi or a handful of roasted chana can close the gap.";
  if (p >= 0.3) return "Good progress. Keep a protein source in every meal.";
  return "Just getting started. Dal, paneer or soya at your next meal will help.";
}

const BACKUP_KEYS = [
  "thali-profile", "thali-log", "thali-history", "thali-custom",
  "thali-theme", "thali-welcomed", "thali-hide-install",
];
const num = Number.isFinite;

function collectBackup() {
  const data = {};
  for (const key of BACKUP_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) data[key] = JSON.parse(raw);
    } catch {
      /* skip unreadable entry */
    }
  }
  return { app: "thali", version: 1, exportedAt: new Date().toISOString(), data };
}

function validBackup(b) {
  if (!b || b.app !== "thali" || !b.data || typeof b.data !== "object") return false;
  const d = b.data;
  const okItem = (i) => i && typeof i.name === "string" && num(i.kcal) && num(i.protein);
  if ("thali-profile" in d) {
    const p = d["thali-profile"];
    if (!p || typeof p !== "object" || !num(p.protein) || !num(p.kcal) || !num(p.weight)) return false;
  }
  if ("thali-custom" in d && !(Array.isArray(d["thali-custom"]) && d["thali-custom"].every(okItem))) return false;
  if ("thali-log" in d && d["thali-log"] !== null) {
    const l = d["thali-log"];
    if (!Array.isArray(l.items) || !l.items.every((i) => okItem(i) && num(i.qty))) return false;
  }
  if ("thali-history" in d) {
    const h = d["thali-history"];
    if (!h || typeof h !== "object" || Array.isArray(h)) return false;
    if (!Object.values(h).every((e) => e && num(e.protein) && num(e.target))) return false;
  }
  return true;
}

function applyBackup(b) {
  for (const key of BACKUP_KEYS) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }
  for (const [key, value] of Object.entries(b.data)) {
    if (BACKUP_KEYS.includes(key)) save(key, value);
  }
}

const SYNC_TEXT = {
  off: "",
  syncing: "Syncing...",
  saved: "Saved to your account.",
  offline: "Offline. Your changes will sync when you are back online.",
  error: "Could not sync. Tap Sync now to try again.",
  choose: "Waiting for your choice.",
};

const hasData = (d) =>
  Object.keys(d.history || {}).length > 0 ||
  (d.custom || []).length > 0 ||
  ((d.log && d.log.items) || []).length > 0;

function summarize(d) {
  const days = Object.keys(d.history || {}).length;
  const n = (d.custom || []).length;
  return `${days} ${days === 1 ? "day" : "days"} of history, ${n} custom ${n === 1 ? "food" : "foods"}`;
}

function mergeData(local, cloud, cloudNewer) {
  const history = { ...(cloud.history || {}) };
  for (const [k, v] of Object.entries(local.history || {})) {
    if (!history[k] || v.protein >= history[k].protein) history[k] = v;
  }
  const have = new Set((local.custom || []).map((f) => f.name.toLowerCase()));
  const custom = [
    ...(local.custom || []),
    ...(cloud.custom || []).filter((f) => !have.has(f.name.toLowerCase())),
  ];
  const profile = cloudNewer && cloud.profile ? cloud.profile : local.profile || cloud.profile;
  const cl = cloud.log && cloud.log.day === today() ? cloud.log.items : null;
  const ll = local.log && local.log.day === today() ? local.log.items : null;
  const items = cloudNewer ? cl || ll || [] : ll || cl || [];
  return { profile, history, custom, log: { day: today(), items } };
}

async function pushCloud(uid, data) {
  const now = Date.now();
  await setDoc(doc(db, "users", uid), { payload: JSON.stringify(data), updatedAt: now });
  save("thali-sync-at", now);
}

const GOALS = [
  ["lose", "Lose fat", "A small calorie deficit with high protein"],
  ["maintain", "Stay healthy", "Balanced calories and steady protein"],
  ["build", "Build muscle", "Extra calories and the most protein"],
];

function Welcome({ initial, onDone, onSignIn }) {
  const [step, setStep] = useState(0);
  const [name, setName] = useState(initial.name || "");
  const [weight, setWeight] = useState(initial.weight || 60);
  const [goal, setGoal] = useState(initial.goal || "maintain");
  const w = Number(weight);
  const validWeight = w >= 25 && w <= 200;
  const t = calcTargets(validWeight ? w : 60, goal);

  function finish(skip) {
    onDone({
      ...initial,
      name: skip ? initial.name || "" : name.trim(),
      weight: skip || !validWeight ? initial.weight || 60 : w,
      goal: skip ? initial.goal || "maintain" : goal,
      ...(skip ? { kcal: initial.kcal, protein: initial.protein } : t),
    });
  }

  return (
    <main className="welcome">
      <div className="w-body" key={step}>
        {step === 0 && (
          <>
            <h1 className="w-title">Protein, the home-cooked way.</h1>
            <p className="w-text">
              Thali tracks calories and protein for the food you actually eat:
              roti, dal, sabzi, paneer. No powders or supplements needed.
            </p>
            <ul className="w-list">
              <li>150+ Indian vegetarian foods</li>
              <li>Targets made for your body</li>
              <li>Free, private and works offline</li>
            </ul>
            {onSignIn && (
              <button className="w-link signin-link" onClick={onSignIn}>
                Already use Thali? Sign in with Google
              </button>
            )}
          </>
        )}
        {step === 1 && (
          <>
            <h1 className="w-title">Let's set you up</h1>
            <label className="w-label">
              What should we call you? (optional)
              <input className="search" type="text" maxLength={20} value={name}
                onChange={(e) => setName(e.target.value)} placeholder="Your name" />
            </label>
            <label className="w-label">
              Body weight (kg)
              <input className="search" type="number" min="25" max="200" value={weight}
                onChange={(e) => setWeight(e.target.value)} />
            </label>
            {!validWeight && <p className="w-warn">Enter a weight between 25 and 200 kg.</p>}
            <div className="w-label">Your goal</div>
            {GOALS.map(([id, title, text]) => (
              <button key={id} className={"goal-card" + (goal === id ? " on" : "")}
                aria-pressed={goal === id} onClick={() => setGoal(id)}>
                <b>{title}</b>
                <small>{text}</small>
              </button>
            ))}
          </>
        )}
        {step === 2 && (
          <>
            <h1 className="w-title">{name.trim() ? `All set, ${name.trim()}` : "All set"}</h1>
            <p className="w-text">Here are your daily targets.</p>
            <div className="w-big">
              <div className="tile"><b>{t.protein} g</b>protein</div>
              <div className="tile"><b>{t.kcal}</b>kcal</div>
            </div>
            <p className="note">
              These are general estimates, not medical advice. You can change them
              any time under Your targets.
            </p>
          </>
        )}
      </div>
      <div className="w-foot">
        <div className="dots" aria-hidden="true">
          {[0, 1, 2].map((i) => <span key={i} className={i === step ? "on" : ""} />)}
        </div>
        <div>
          {step < 2 && <button className="w-link" onClick={() => finish(true)}>Skip</button>}
          {step > 0 && <button className="w-link" onClick={() => setStep(step - 1)}>Back</button>}
          <button className="w-next" disabled={step === 1 && !validWeight}
            onClick={() => (step < 2 ? setStep(step + 1) : finish(false))}>
            {step < 2 ? "Next" : "Start tracking"}
          </button>
        </div>
      </div>
    </main>
  );
}

function Splash({ onDone }) {
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const t1 = setTimeout(() => setLeaving(true), 2000);
    const t2 = setTimeout(() => onDone(false), 2500);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [onDone]);

  function skip() {
    setLeaving(true);
    setTimeout(() => onDone(false), 350);
  }

  return (
    <div
      className={"splash" + (leaving ? " leave" : "")}
      onClick={skip}
      role="button"
      tabIndex={0}
      aria-label="Skip intro"
    >
      <svg className="splash-ring" width="120" height="120" viewBox="0 0 132 132">
        <circle cx="66" cy="66" r="56" className="splash-track" />
        <circle cx="66" cy="66" r="56" className="splash-arc" />
      </svg>
      <h1 className="splash-name">Thali</h1>
      <p className="splash-tag">Protein and calories for home-cooked veg food.</p>
    </div>
  );
}

function ThemeIcon({ sun }) {
  return (
    <svg
      className={"theme-icon" + (sun ? " is-sun" : "")}
      width="22"
      height="22"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <mask id="thali-moon-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect x="0" y="0" width="24" height="24" fill="#fff" />
        <circle className="moon-cut" cx="17" cy="7" r="7.5" fill="#000" />
      </mask>
      <g mask="url(#thali-moon-mask)">
        <circle className="sun-core" cx="12" cy="12" r="9" fill="currentColor" />
      </g>
      <g className="sun-rays" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => (
          <line key={deg} x1="12" y1="1.5" x2="12" y2="4" transform={`rotate(${deg} 12 12)`} />
        ))}
      </g>
    </svg>
  );
}

export default function App() {
  const [profile, setProfile] = useState(() =>
    load("thali-profile", { name: "", weight: 60, goal: "maintain", ...calcTargets(60, "maintain") })
  );
  const [log, setLog] = useState(() => {
    const s = load("thali-log", null);
    return s && s.day === today() ? s.items : [];
  });
  const [meal, setMeal] = useState("Breakfast");
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState("All");
  const [limit, setLimit] = useState(12);
  const [theme, setTheme] = useState(() => load("thali-theme", "auto"));
  const [custom, setCustom] = useState(() => load("thali-custom", []));
  const [history, setHistory] = useState(() => {
    const h = { ...load("thali-history", {}) };
    // Keep yesterday's log from before history existed.
    const s = load("thali-log", null);
    if (s && s.day && s.day !== today() && Array.isArray(s.items) && s.items.length) {
      const d = new Date(s.day);
      if (!isNaN(d) && !h[keyOf(d)]) {
        h[keyOf(d)] = totalsOf(s.items, load("thali-profile", {}).protein || 72);
      }
    }
    return h;
  });
  const [adding, setAdding] = useState(false);
  const [backupMsg, setBackupMsg] = useState("");
  const [lastBackup, setLastBackup] = useState(() => load("thali-last-backup", null));
  const fileRef = useRef(null);
  const [user, setUser] = useState(null);
  const [sync, setSync] = useState("off");
  const [syncReady, setSyncReady] = useState(false);
  const [conflict, setConflict] = useState(null);
  const [authMsg, setAuthMsg] = useState("");
  const [retry, setRetry] = useState(0);
  const latest = useRef({});
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [formError, setFormError] = useState("");
  const [ready, setReady] = useState(false);
  const [welcomed, setWelcomed] = useState(() => load("thali-welcomed", false));
  const [showSplash, setShowSplash] = useState(
    () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );

  useEffect(() => {
    if (showSplash || !welcomed) return;
    const id = setTimeout(() => setReady(true), 350);
    return () => clearTimeout(id);
  }, [showSplash, welcomed]);
  const [installEvt, setInstallEvt] = useState(null);
  const [installed, setInstalled] = useState(
    () =>
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true
  );
  const [hideInstall, setHideInstall] = useState(() => load("thali-hide-install", false));
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);

  useEffect(() => save("thali-profile", profile), [profile]);
  useEffect(() => save("thali-log", { day: today(), items: log }), [log]);
  useEffect(() => save("thali-custom", custom), [custom]);

  useEffect(() => {
    setHistory((prev) => {
      const k = keyOf(new Date());
      if (log.length === 0 && !prev[k]) return prev;
      const next = { ...prev, [k]: totalsOf(log, profile.protein) };
      const keys = Object.keys(next).sort();
      while (keys.length > 120) delete next[keys.shift()];
      return next;
    });
  }, [log, profile.protein]);
  useEffect(() => save("thali-history", history), [history]);

  useEffect(() => {
    const onPrompt = (e) => {
      e.preventDefault();
      setInstallEvt(e);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallEvt(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  useEffect(() => {
    save("thali-theme", theme);
    const root = document.documentElement;
    if (theme === "auto") root.removeAttribute("data-theme");
    else root.dataset.theme = theme;
    const dark =
      theme === "dark" ||
      (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#141a16" : "#2f7d4f");
  }, [theme]);

  const isDark =
    theme === "dark" ||
    (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    latest.current = { profile, history, custom, log: { day: today(), items: log } };
  });

  function applyData(d) {
    const p = d.profile;
    if (p && num(p.protein) && num(p.kcal) && num(p.weight)) setProfile(p);
    setHistory(d.history || {});
    setCustom(d.custom || []);
    setLog(d.log && d.log.day === today() ? d.log.items : []);
    setWelcomed(true);
    save("thali-welcomed", true);
  }

  useEffect(() => {
    return onAuthStateChanged(auth, async (u) => {
      setUser(u);
      if (!u) {
        setSyncReady(false);
        setSync("off");
        return;
      }
      setSync("syncing");
      try {
        const snap = await getDoc(doc(db, "users", u.uid));
        const local = latest.current;
        if (snap.exists()) {
          const { payload, updatedAt } = snap.data();
          const cloud = JSON.parse(payload);
          const cloudNewer = updatedAt > load("thali-sync-at", 0);
          if (!hasData(local)) {
            applyData(cloud);
          } else if (load("thali-sync-uid", null) === u.uid) {
            applyData(mergeData(local, cloud, cloudNewer));
          } else {
            setConflict({ cloud, cloudNewer, phone: summarize(local), account: summarize(cloud) });
            setSync("choose");
            return;
          }
        }
        save("thali-sync-uid", u.uid);
        setSyncReady(true);
      } catch {
        setSync(navigator.onLine ? "error" : "offline");
      }
    });
  }, [retry]);

  useEffect(() => {
    const on = () => setRetry((r) => r + 1);
    const off = () => setSync("offline");
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  useEffect(() => {
    if (!user || !syncReady) return;
    setSync(navigator.onLine ? "syncing" : "offline");
    const id = setTimeout(async () => {
      try {
        await pushCloud(user.uid, latest.current);
        setSync("saved");
      } catch {
        setSync(navigator.onLine ? "error" : "offline");
      }
    }, 1500);
    return () => clearTimeout(id);
  }, [user, syncReady, profile, history, custom, log]);

  function resolveConflict(mode) {
    if (!conflict || !user) return;
    if (mode === "cloud") applyData(conflict.cloud);
    if (mode === "merge") applyData(mergeData(latest.current, conflict.cloud, conflict.cloudNewer));
    save("thali-sync-uid", user.uid);
    setConflict(null);
    setSyncReady(true);
  }

  async function signIn() {
    setAuthMsg("");
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      const code = e && e.code;
      if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
        try {
          await signInWithRedirect(auth, googleProvider);
        } catch {
          setAuthMsg("Could not sign in. Please try again.");
        }
      } else if (code !== "auth/popup-closed-by-user" && code !== "auth/cancelled-popup-request") {
        setAuthMsg("Could not sign in. Please try again.");
      }
    }
  }

  async function doSignOut() {
    await signOut(auth);
    setAuthMsg("Signed out. Your data stays on this phone.");
  }

  async function deleteCloud() {
    if (!user) return;
    if (!window.confirm("Delete your data from your account? Your data on this phone stays.")) return;
    try {
      setSyncReady(false);
      await deleteDoc(doc(db, "users", user.uid));
      save("thali-sync-uid", null);
      await signOut(auth);
      setAuthMsg("Your account data was deleted and you are signed out.");
    } catch {
      setAuthMsg("Could not delete your account data. Please try again.");
    }
  }

  async function downloadBackup() {
    const payload = JSON.stringify(collectBackup(), null, 2);
    const name = `thali-backup-${keyOf(new Date())}.json`;
    try {
      const file = new File([payload], name, { type: "application/json" });
      const touch = window.matchMedia("(pointer: coarse)").matches;
      if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: "Thali backup" });
      } else {
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      const now = Date.now();
      save("thali-last-backup", now);
      setLastBackup(now);
      setBackupMsg("Backup ready. Keep the file somewhere safe, like Google Drive or a chat with yourself.");
    } catch (err) {
      if (err && err.name === "AbortError") return;
      setBackupMsg("Could not create the backup. Please try again.");
    }
  }

  async function restoreBackup(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const b = JSON.parse(await file.text());
      if (!validBackup(b)) {
        setBackupMsg("That file isn't a valid Thali backup.");
        return;
      }
      const when = b.exportedAt
        ? new Date(b.exportedAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })
        : "an unknown date";
      if (!window.confirm(`Replace everything on this device with the backup from ${when}? This can't be undone.`)) return;
      applyBackup(b);
      window.location.reload();
    } catch {
      setBackupMsg("Could not read that file. Please choose a Thali backup (.json).");
    }
  }

  const allFoods = [...custom, ...foods];
  const setD = (key) => (e) => setDraft({ ...draft, [key]: e.target.value });

  function saveCustom() {
    const name = draft.name.trim();
    const kcal = Number(draft.kcal);
    const protein = Number(draft.protein);
    if (!name) return setFormError("Give your food a name.");
    if (allFoods.some((f) => f.name.toLowerCase() === name.toLowerCase()))
      return setFormError("A food with this name already exists. Try a different name.");
    if (draft.kcal === "" || !(kcal >= 0)) return setFormError("Enter the calories (kcal) for one serving.");
    if (draft.protein === "" || !(protein >= 0)) return setFormError("Enter the protein in grams for one serving.");
    if (kcal > 3000 || protein > 200) return setFormError("Those numbers look too high for one serving. Please check them.");
    const food = {
      name,
      serving: draft.serving.trim() || "1 serving",
      kcal,
      protein,
      carbs: Number(draft.carbs) || 0,
      fat: Number(draft.fat) || 0,
      category: "My foods",
      custom: true,
    };
    setCustom((prev) => [food, ...prev]);
    setDraft(EMPTY_DRAFT);
    setFormError("");
    setAdding(false);
    setCat("My foods");
    setQuery("");
    setLimit(12);
  }

  function deleteCustom(name) {
    if (!window.confirm(`Delete "${name}" from My foods?`)) return;
    setCustom((prev) => prev.filter((f) => f.name !== name));
    if (custom.length <= 1 && cat === "My foods") setCat("All");
  }

  async function installApp() {
    if (!installEvt) return;
    installEvt.prompt();
    await installEvt.userChoice;
    setInstallEvt(null);
  }

  function hideBanner() {
    setHideInstall(true);
    save("thali-hide-install", true);
  }

  function changeBody(patch) {
    const next = { ...profile, ...patch };
    setProfile({ ...next, ...calcTargets(next.weight || 60, next.goal) });
  }

  function addFood(food) {
    setLog((prev) => {
      const hit = prev.find((i) => i.name === food.name && i.meal === meal);
      if (hit) {
        return prev.map((i) => (i === hit ? { ...i, qty: i.qty + 1 } : i));
      }
      return [...prev, { ...food, qty: 1, meal }];
    });
  }

  function changeQty(item, delta) {
    setLog((prev) =>
      prev
        .map((i) => (i === item ? { ...i, qty: r1(i.qty + delta) } : i))
        .filter((i) => i.qty > 0)
    );
  }

  const sum = (key) => log.reduce((t, i) => t + i[key] * i.qty, 0);
  const protein = sum("protein");
  const kcal = sum("kcal");
  const left = profile.protein - protein;
  const R = 56;
  const C = 2 * Math.PI * R;
  const pct = Math.min(1, protein / (profile.protein || 1));

  const cats = custom.length
    ? [categories[0], "My foods", ...categories.slice(1)]
    : categories;
  const matches = allFoods.filter(
    (f) =>
      (cat === "All" || f.category === cat) &&
      f.name.toLowerCase().includes(query.trim().toLowerCase())
  );
  const results = matches.slice(0, limit);
  const best = [...allFoods]
    .filter((f) => f.protein >= 5)
    .sort((a, b) => b.protein / b.kcal - a.protein / a.kcal)
    .slice(0, 5);

  const week = [6, 5, 4, 3, 2, 1, 0].map((ago) => {
    const d = new Date();
    d.setDate(d.getDate() - ago);
    const e = history[keyOf(d)];
    return {
      key: keyOf(d),
      label: d.toLocaleDateString("en-IN", { weekday: "short" }).slice(0, 3),
      today: ago === 0,
      protein: ago === 0 ? protein : e ? e.protein : 0,
      target: ago === 0 ? profile.protein : e ? e.target : profile.protein,
    };
  });
  const logged = week.filter((w) => w.protein > 0);
  const hits = logged.filter((w) => w.target > 0 && w.protein >= 0.9 * w.target).length;
  const avg = logged.length
    ? Math.round(logged.reduce((t, w) => t + w.protein, 0) / logged.length)
    : 0;
  const scaleMax = Math.max(profile.protein, ...week.map((w) => w.protein), 1) * 1.3;
  const streak = calcStreak(history, protein, profile.protein);

  if (showSplash) return <Splash onDone={setShowSplash} />;

  if (!welcomed)
    return (
      <Welcome
        initial={profile}
        onSignIn={signIn}
        onDone={(p) => {
          setProfile(p);
          setWelcomed(true);
          save("thali-welcomed", true);
        }}
      />
    );

  return (
    <main className="app">
      <div className="head">
        <h1>Thali</h1>
        <button
          className="theme-btn"
          onClick={() => setTheme(isDark ? "light" : "dark")}
          aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
        >
          <ThemeIcon sun={isDark} />
        </button>
      </div>
      <div className="hello">
        <p className="date">
          {new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}
        </p>
        <h2 className="greet">
          {greetingFor(new Date().getHours())}
          {profile.name ? `, ${profile.name}` : ""}
        </h2>
        <p className="tip">{dailyMessage(protein, profile.protein, log.length > 0)}</p>
      </div>

      {!installed && !hideInstall && (installEvt || isIOS) && (
        <section className="card install">
          <div>
            <b>Install Thali</b>
            <p className="hint">
              {installEvt
                ? "Add it to your home screen. It opens full screen and works offline."
                : "In Safari, tap the Share icon, then Add to Home Screen."}
            </p>
          </div>
          <div className="install-actions">
            {installEvt && (
              <button className="install-btn" onClick={installApp}>
                Install app
              </button>
            )}
            <button className="x" onClick={hideBanner} aria-label="Dismiss">×</button>
          </div>
        </section>
      )}

      <section className="card today">
        <div className="ring">
          <svg width="132" height="132" viewBox="0 0 132 132">
            <circle cx="66" cy="66" r={R} className="ring-bg" />
            <circle
              cx="66" cy="66" r={R}
              className="ring-fill"
              strokeDasharray={C}
              strokeDashoffset={C * (1 - (ready ? pct : 0))}
            />
          </svg>
          <div className="ring-text">
            <b>{Math.round(protein)}</b>
            <span>of {profile.protein} g protein</span>
          </div>
        </div>
        <div>
          <b>{Math.round(kcal)}</b> / {profile.kcal} kcal
          <p className="hint">
            {log.length === 0
              ? "Nothing logged yet. Add your first food below."
              : left <= 0
              ? "Protein target reached. Nice work."
              : `${Math.round(left)} g protein to go.`}
          </p>
        </div>
      </section>

      {log.length > 0 && left > 0 && (
        <section className="card">
          <h2>Most protein for the calories</h2>
          <div className="chips">
            {best.map((f) => (
              <button key={f.name} className="chip" onClick={() => addFood(f)}>
                {f.name} · {f.protein} g
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="card">
        <h2>Today's meals</h2>
        {log.length === 0 && <p className="hint">Your meals will show up here.</p>}
        {MEALS.map((m) => {
          const items = log.filter((i) => i.meal === m);
          if (items.length === 0) return null;
          const mp = items.reduce((t, i) => t + i.protein * i.qty, 0);
          return (
            <div key={m}>
              <h3>{m} · {Math.round(mp)} g protein</h3>
              {items.map((i) => (
                <div className="food" key={i.name + i.meal}>
                  <div>
                    {i.name}
                    <small>
                      {i.qty} × {i.serving} · {Math.round(i.kcal * i.qty)} kcal
                    </small>
                  </div>
                  <span className="stepper">
                    <button onClick={() => changeQty(i, -0.5)} aria-label={"Less " + i.name}>−</button>
                    <span className="protein">{r1(i.protein * i.qty)} g</span>
                    <button onClick={() => changeQty(i, 0.5)} aria-label={"More " + i.name}>+</button>
                  </span>
                </div>
              ))}
            </div>
          );
        })}
      </section>

      <section className="card">
        <h2>Your week</h2>
        <p className="hint">
          {logged.length === 0
            ? "Log your meals and your week will build up here."
            : `Average ${avg} g protein on the days you logged. On target ${hits} of ${logged.length} days.`}
        </p>
        {streak > 0 && <span className="streak">{streak}-day streak</span>}
        <div
          className="chart"
          role="img"
          aria-label={`Protein for the last 7 days. Average ${avg} grams. On target ${hits} of ${logged.length} logged days.`}
        >
          <div className="tline" style={{ bottom: `${(profile.protein / scaleMax) * 100}%` }}>
            <span>target</span>
          </div>
          {week.map((w) => (
            <div className="col" key={w.key} aria-hidden="true">
              <span className="wv">{w.protein > 0 ? Math.round(w.protein) : ""}</span>
              <div
                className={
                  "wbar" +
                  (w.target > 0 && w.protein >= 0.9 * w.target ? " hit" : "") +
                  (w.today ? " today" : "")
                }
                style={{ height: `${(w.protein / scaleMax) * 100}%` }}
              />
            </div>
          ))}
        </div>
        <div className="labels" aria-hidden="true">
          {week.map((w) => (
            <span key={w.key} className={"wl" + (w.today ? " today" : "")}>{w.label}</span>
          ))}
        </div>
        <p className="note">A day counts when you reach 90% of your protein target.</p>
      </section>

      <section className="card">
        <h2>Add food</h2>
        <h3>Add to</h3>
        <div className="chips">
          {MEALS.map((m) => (
            <button
              key={m}
              className={"chip" + (m === meal ? " on" : "")}
              aria-pressed={m === meal}
              onClick={() => setMeal(m)}
            >
              {m}
            </button>
          ))}
        </div>
        <h3>Browse</h3>
        <div className="cats">
          {cats.map((c) => (
            <button
              key={c}
              className={"chip" + (c === cat ? " on" : "")}
              aria-pressed={c === cat}
              onClick={() => { setCat(c); setLimit(12); }}
            >
              {c}
            </button>
          ))}
        </div>
        <input
          className="search"
          type="search"
          placeholder="Search dal, paneer, roti..."
          value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(12); }}
        />
        <button className="own-btn" onClick={() => { setAdding(!adding); setFormError(""); }}>
          {adding ? "Cancel" : "+ Add your own food"}
        </button>
        {adding && (
          <div className="grid own-form">
            <label className="wide">
              Food name
              <input type="text" maxLength={40} placeholder="e.g. Mom's dal" value={draft.name} onChange={setD("name")} />
            </label>
            <label className="wide">
              One serving is
              <input type="text" maxLength={30} placeholder="e.g. 1 katori" value={draft.serving} onChange={setD("serving")} />
            </label>
            <label>
              Calories (kcal)
              <input type="number" min="0" inputMode="decimal" value={draft.kcal} onChange={setD("kcal")} />
            </label>
            <label>
              Protein (g)
              <input type="number" min="0" inputMode="decimal" value={draft.protein} onChange={setD("protein")} />
            </label>
            <label>
              Carbs (g, optional)
              <input type="number" min="0" inputMode="decimal" value={draft.carbs} onChange={setD("carbs")} />
            </label>
            <label>
              Fat (g, optional)
              <input type="number" min="0" inputMode="decimal" value={draft.fat} onChange={setD("fat")} />
            </label>
            {formError && <p className="w-warn wide">{formError}</p>}
            <p className="note wide">
              Tip: check the packet label, or pick the closest food in the list and adjust it.
            </p>
            <button className="w-next wide" onClick={saveCustom}>Save food</button>
          </div>
        )}
        {matches.length === 0 && (
          <p>
            {cat === "My foods"
              ? "You haven't added any foods yet."
              : 'No match. Try "dal" or "paneer".'}
          </p>
        )}
        {results.map((f) => (
          <div className="food" key={f.name}>
            <div>
              {f.name}
              <small>{f.serving} · {f.kcal} kcal</small>
            </div>
            <span>
              <span className="protein">{f.protein} g</span>
              <button className="add" onClick={() => addFood(f)}>Add to {meal}</button>
              {f.custom && (
                <button className="x" onClick={() => deleteCustom(f.name)} aria-label={"Delete " + f.name}>
                  ×
                </button>
              )}
            </span>
          </div>
        ))}
        {matches.length > limit && (
          <button className="more" onClick={() => setLimit(limit + 12)}>
            Show more ({matches.length - limit} left)
          </button>
        )}
      </section>

      <section className="card">
        <h2>Your targets</h2>
        <div className="grid">
          <label className="wide">
            Your name
            <input
              type="text"
              maxLength={20}
              value={profile.name || ""}
              onChange={(e) => setProfile({ ...profile, name: e.target.value })}
            />
          </label>
          <label>
            Body weight (kg)
            <input
              type="number" min="25" max="200"
              value={profile.weight}
              onChange={(e) => changeBody({ weight: Number(e.target.value) })}
            />
          </label>
          <label>
            Goal
            <select value={profile.goal} onChange={(e) => changeBody({ goal: e.target.value })}>
              <option value="lose">Lose fat</option>
              <option value="maintain">Maintain</option>
              <option value="build">Build muscle</option>
            </select>
          </label>
          <label>
            Calories per day
            <input
              type="number"
              value={profile.kcal}
              onChange={(e) => setProfile({ ...profile, kcal: Number(e.target.value) })}
            />
          </label>
          <label>
            Protein (g) per day
            <input
              type="number"
              value={profile.protein}
              onChange={(e) => setProfile({ ...profile, protein: Number(e.target.value) })}
            />
          </label>
        </div>
        <p className="note">
          Values are typical home-cooked estimates and vary with oil and recipe.
          This is a general guide, not medical advice.
        </p>
      </section>

      <section className="card">
        <h2>Your data</h2>
        <h3>Account</h3>
        {user ? (
          <div className="account">
            <div className="acct-row">
              {user.photoURL && (
                <img className="avatar" src={user.photoURL} alt="" referrerPolicy="no-referrer" />
              )}
              <div>
                <b>{user.displayName || "Signed in"}</b>
                <small>{user.email}</small>
              </div>
            </div>
            <p className="hint" aria-live="polite">{SYNC_TEXT[sync]}</p>
            <div className="data-actions">
              <button className="ghost-btn" onClick={() => setRetry((r) => r + 1)}>Sync now</button>
              <button className="ghost-btn" onClick={doSignOut}>Sign out</button>
            </div>
            <p className="note">
              Your food log, targets and custom foods are stored in your account only so they
              can sync across your devices.{" "}
              <button className="linkish" onClick={deleteCloud}>Delete my account data</button>
            </p>
          </div>
        ) : (
          <div className="account">
            <p className="hint">
              Sign in to keep your data safe and use Thali on more than one device. It is optional.
            </p>
            <button className="google-btn" onClick={signIn}>
              <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z" />
                <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
                <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238C29.211 35.091 26.715 36 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" />
                <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-.792 2.237-2.231 4.166-4.087 5.571l6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" />
              </svg>
              Continue with Google
            </button>
          </div>
        )}
        {authMsg && <p className="w-warn" role="alert">{authMsg}</p>}
        <h3>Backup file</h3>
        <p className="hint">Save a copy of your data as a file, with or without an account.</p>
        <div className="data-actions">
          <button className="w-next" onClick={downloadBackup}>Save backup</button>
          <button className="ghost-btn" onClick={() => fileRef.current && fileRef.current.click()}>
            Restore backup
          </button>
          <input ref={fileRef} hidden type="file" accept=".json,application/json" onChange={restoreBackup} />
        </div>
        <p className="note" aria-live="polite">
          {backupMsg ||
            (lastBackup
              ? `Last backup: ${new Date(lastBackup).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`
              : "No backup yet.")}
        </p>
      </section>

      {conflict && (
        <div className="sheet" role="dialog" aria-modal="true" aria-label="Choose which data to keep">
          <div className="sheet-card">
            <h2>Data found in your account</h2>
            <p className="hint">This phone and your account both have data. What would you like to keep?</p>
            <p className="note">This phone: {conflict.phone}.<br />Your account: {conflict.account}.</p>
            <button className="w-next" onClick={() => resolveConflict("merge")}>Merge both (recommended)</button>
            <button className="ghost-btn" onClick={() => resolveConflict("cloud")}>Use my account's data</button>
            <button className="ghost-btn" onClick={() => resolveConflict("phone")}>Keep this phone's data</button>
          </div>
        </div>
      )}
    </main>
  );
}
