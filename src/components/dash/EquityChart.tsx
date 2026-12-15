"use client";
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export default function EquityChart({ data, base }: { data: { at: string; equity: number }[]; base: number }) {
  if (data.length < 2) return <p className="muted text-sm">Not enough snapshots yet. The curve appears after a few ticks.</p>;
  return (
    <div style={{ width: "100%", height: 260 }}>
      <ResponsiveContainer>
        <AreaChart data={data}>
          <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#3ddc84" stopOpacity={0.4} /><stop offset="100%" stopColor="#3ddc84" stopOpacity={0} /></linearGradient></defs>
          <CartesianGrid stroke="rgba(255,255,255,0.06)" />
          <XAxis dataKey="at" tickFormatter={(v) => new Date(v).toLocaleDateString("en-US", { month: "short", day: "numeric" })} stroke="#8b98a5" fontSize={11} />
          <YAxis domain={["auto", "auto"]} stroke="#8b98a5" fontSize={11} tickFormatter={(v) => "$" + Math.round(v / 1000) + "k"} width={48} />
          <Tooltip contentStyle={{ background: "#0f141a", border: "1px solid #2a3440" }} labelFormatter={(v) => new Date(v as string).toLocaleString()} formatter={(v) => ["$" + Number(v).toLocaleString(), "Equity"]} />
          <ReferenceLine y={base} stroke="#8b98a5" strokeDasharray="4 4" />
          <Area type="monotone" dataKey="equity" stroke="#3ddc84" fill="url(#g)" isAnimationActive />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
