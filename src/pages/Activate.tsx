import { useEffect, useState } from "react";
import { invoke } from "../transport";
import { APP_VERSION, platformLabel } from "../api";

type Lic = { activated: boolean; code: string; expires_at?: number; expired?: boolean };

const fmtDay = (ms: number) =>
  new Date(ms).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });

/** 离线激活页：未激活时全屏挡住，输入 8 位激活码后放行。 */
export default function Activate({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [hint, setHint] = useState("");

  // 之前激活过但已到期：给「已过期」而不是「未激活」的说明
  useEffect(() => {
    let alive = true;
    invoke<Lic>("license_status")
      .then((s) => {
        if (!alive) return;
        if (s?.expired && s.expires_at) {
          setHint(`上次激活已于 ${fmtDay(s.expires_at)} 到期，请输入新的激活码`);
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const submit = async () => {
    const v = code.trim();
    if (!v) { setErr("请输入激活码"); return; }
    setBusy(true);
    setErr("");
    try {
      const res = await invoke<Lic>("license_activate", { code: v });
      if (res?.activated) onDone();
      else setErr("激活失败，请重试");
    } catch (e) {
      setErr(typeof e === "string" ? e : (e as Error)?.message || "激活失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-canvas px-7">
      <div className="w-full max-w-[360px] flex flex-col items-center">
        <div className="w-16 h-16 rounded-(--r-lg) brand-grad glow-neon flex items-center justify-center mb-5">
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="10" width="16" height="10" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
        </div>

        <div className="text-[20px] font-bold text-on leading-tight">黄果短剧 · 激活</div>
        <p className="text-[12px] text-mut mt-2 text-center leading-relaxed">
          首次使用请输入激活码<br />（8 位字母或数字，区分大小写无所谓）
        </p>
        {hint && <div className="mt-3 text-[12px] text-mut text-center leading-relaxed">{hint}</div>}

        <input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12))}
          onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
          placeholder="XXXXXXXX"
          autoFocus
          spellCheck={false}
          autoComplete="off"
          className="mt-6 w-full h-13 rounded-(--r-ctl) bg-s2 text-on text-center text-[20px] font-bold tracking-[0.28em] outline-none focus:bg-s3 placeholder:text-dim/60"
          style={{ height: 52 }}
        />

        {err && <div className="mt-3 text-[12px] text-danger text-center">{err}</div>}

        <button
          onClick={() => void submit()}
          disabled={busy}
          className="mt-5 w-full h-11 rounded-(--r-ctl) brand-grad text-[14px] font-bold pressable disabled:opacity-60 flex items-center justify-center">
          {busy ? <span className="w-4 h-4 spinner" /> : "激活"}
        </button>

        <div className="mt-5 text-[10.5px] text-dim text-center leading-relaxed">
          月卡 / 年卡从首次激活起算，到期后请输入新的激活码<br />永久卡无到期时间
        </div>

        <div className="mt-4 text-[10.5px] text-dim text-center">
          黄果短剧 {APP_VERSION} · {platformLabel === "web" ? "Web" : platformLabel === "android" ? "Android" : platformLabel === "ios" ? "iOS" : platformLabel === "macos" ? "macOS" : platformLabel === "linux" ? "Linux" : "Windows"}
        </div>
      </div>
    </div>
  );
}
